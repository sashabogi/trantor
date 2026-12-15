import { ChevronRight, Info } from "lucide-react";
import { useEffect, useState } from "react";
import { BrandMark } from "../../features/fleet/BrandMark";
import type { SystemMessageMode } from "../../features/chat/prefs";
import { Icon as UIIcon } from "../ui/Icon";
import { SeatAstronaut } from "../ui/SeatAstronaut";
import { seatLabel } from "../ui/identity";

export type SystemMessageData = {
  raw: string;
  tag: string;
  label: string;
  text: string;
  at?: string;
  sender?: string;
  icon: "seat" | "brand" | "harness";
};

type Envelope = { tag: string; attrs: Record<string, string>; body: string };

const decode = (text: string) => text.replace(/&(?:lt|gt|quot|apos|amp);/g, entity => ({
  "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&",
})[entity] ?? entity);
const plain = (text: string) => decode(text.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

function attributes(text = "") {
  const attrs: Record<string, string> = {};
  for (const match of text.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

function nested(body: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i").exec(body);
  return match ? plain(match[1]) : "";
}

function envelope(text: string): Envelope | null {
  const source = text.trim();
  const paired = /^<([a-z][\w:-]*)(?:\s+([^>]*))?>([\s\S]*)<\/\1>$/i.exec(source);
  if (paired) return { tag: paired[1].toLowerCase(), attrs: attributes(paired[2]), body: paired[3] };
  const empty = /^<([a-z][\w:-]*)(?:\s+([^>]*))?\/>$/i.exec(source);
  return empty ? { tag: empty[1].toLowerCase(), attrs: attributes(empty[2]), body: "" } : null;
}

function wrappedEvent(source: string): Envelope | null {
  const match = /<event(?:\s+[^>]*)?>[\s\S]*?<\/event>/i.exec(source);
  if (!match) return null;
  const rest = `${source.slice(0, match.index)}${source.slice(match.index + match[0].length)}`
    .replace(/<system\b[^>]*>[\s\S]*?<\/system>/gi, "")
    .replace(/<tools-used-before-summary\b[^>]*>[\s\S]*?<\/tools-used-before-summary>/gi, "")
    .trim();
  return rest ? null : envelope(match[0]);
}

function messageCount(body: string): number | undefined {
  const stated = /(?:has\s+)?(\d+)\s+(?:unread|new\s+bus\s+message)/i.exec(body);
  if (stated) return Number(stated[1]);
  if (!/unread/i.test(body)) return undefined;
  const ids = new Set([...body.matchAll(/#(\d+)/g)].map(match => match[1]));
  return ids.size || undefined;
}

function crossSession(raw: string, { attrs, body }: Envelope): SystemMessageData {
  const from = attrs.from ?? "";
  const fromName = attrs["from-name"] ?? "";
  const identity = fromName || from;
  const duty = /trantor-duty|duty seat/i.test(identity);
  const wake = from === "trantor:wake";
  const count = messageCount(body);
  const text = count !== undefined ? `${plural(count, "unread bus message")}` : plain(body) || "Cross-session message";
  const seat = !wake && (duty || (from.includes(":") && !/sub-?agent/i.test(identity)));
  return {
    raw, tag: "cross-session-message",
    label: duty ? "Duty seat" : wake ? "Trantor wake" : fromName || seatLabel(from),
    text,
    sender: identity || undefined,
    icon: wake ? "harness" : seat ? "seat" : "brand",
  };
}

function replEvent(raw: string, { attrs, body }: Envelope): SystemMessageData {
  const kind = attrs.kind ?? "event";
  if (kind === "repl-status") {
    const pending = Number(attrs.pending);
    return {
      raw, tag: "event", label: "Status", at: attrs.at, icon: "harness",
      text: Number.isInteger(pending) && pending >= 0
        ? pending === 0 ? "No evals still running" : `${plural(pending, "eval")} still running`
        : plain(body) || "REPL status update",
    };
  }
  if (kind === "repl-eval") {
    const error = nested(body, "error");
    const detail = error || nested(body, "result") || nested(body, "log") || plain(body);
    const outcome = error ? "failed" : attrs.status === "settled" ? "finished" : attrs.status || "updated";
    const name = attrs.eval ? `Eval #${attrs.eval}` : "REPL eval";
    return { raw, tag: "event", label: "REPL", at: attrs.at, icon: "harness", text: `${name} ${outcome}${detail ? ` · ${detail}` : ""}` };
  }
  return { raw, tag: "event", label: "System event", at: attrs.at, icon: "harness", text: `${kind.replace(/[-_]+/g, " ")} update` };
}

function describe(raw: string, parsed: Envelope): SystemMessageData {
  if (parsed.tag === "cross-session-message") return crossSession(raw, parsed);
  if (parsed.tag === "event") return replEvent(raw, parsed);
  if (parsed.tag === "trantor-inbox") {
    const count = Number(parsed.attrs.count);
    const superseded = /newer instance|supersession|newer session/i.test(parsed.body);
    return {
      raw, tag: parsed.tag, label: "Trantor inbox", icon: "harness",
      text: superseded ? "A newer session has taken over" : Number.isInteger(count) && count >= 0
        ? plural(count, "new bus message") : plain(parsed.body) || "Bus inbox update",
    };
  }
  if (parsed.tag === "task-notification") {
    const status = nested(parsed.body, "status");
    const summary = nested(parsed.body, "summary");
    return {
      raw, tag: parsed.tag, label: "Background task", icon: "brand", sender: "claude",
      text: [status ? status[0].toUpperCase() + status.slice(1) : "", summary].filter(Boolean).join(" · ") || "Background task update",
    };
  }
  if (parsed.tag === "system-reminder") {
    return { raw, tag: parsed.tag, label: "Harness reminder", icon: "harness", text: plain(parsed.body) || "Harness reminder" };
  }
  return { raw, tag: parsed.tag, label: "System", icon: "harness", text: "Unknown system message" };
}

export function parseSystemMessage(text: string): SystemMessageData | null {
  const raw = text.trim();
  if (!raw.startsWith("<")) return null;
  const parsed = envelope(raw) ?? wrappedEvent(raw);
  return parsed ? describe(raw, parsed) : null;
}

function SenderIcon({ message }: { message: SystemMessageData }) {
  if (message.icon === "seat") {
    return <SeatAstronaut vendor={message.sender ?? "agent"} name={message.label} state="ready" size={18} surface="var(--v2-bg)" />;
  }
  if (message.icon === "brand") {
    return <span className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"><BrandMark icon={message.sender ?? "agent"} mono="A" hue="var(--v2-raised)" fg="var(--v2-muted)" size={14} /></span>;
  }
  return <UIIcon icon={Info} size={14} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />;
}

function timestamp(message: SystemMessageData, ts: number | undefined) {
  const value = message.at ? Date.parse(message.at) : ts;
  if (value === undefined || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return { iso: date.toISOString(), text: new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date) };
}

export function SystemMessage({ message, ts, mode = "compact" }: { message: SystemMessageData; ts?: number; mode?: SystemMessageMode }) {
  const [open, setOpen] = useState(mode === "all");
  useEffect(() => setOpen(mode === "all"), [mode]);
  const time = timestamp(message, ts);
  return (
    <div data-system-message data-icon={message.icon} role="note" aria-label={`${message.label}: ${message.text}`} className="my-2 text-v2-small text-[var(--v2-muted)]">
      <div className="flex min-w-0 items-center gap-1.5">
        <SenderIcon message={message} />
        <span className="shrink-0 font-medium text-[var(--v2-text-2)]">{message.label}</span>
        <span aria-hidden className="shrink-0">·</span>
        <span className="min-w-0 flex-1 truncate" title={message.text}>{message.text}</span>
        {time && <time dateTime={time.iso} title={time.iso} className="v2-mono shrink-0 text-v2-micro text-[var(--v2-faint)]">{time.text}</time>}
        <button type="button" aria-label={open ? "Hide raw system message" : "Show raw system message"} aria-expanded={open}
          onClick={() => setOpen(value => !value)} className="v2-control inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-sm border-0 bg-transparent p-0 text-[var(--v2-muted)] hover:bg-[var(--v2-hover)]">
          <UIIcon icon={ChevronRight} size={12} aria-hidden style={{ transform: open ? "rotate(90deg)" : undefined }} />
        </button>
      </div>
      {open && <pre data-system-message-raw className="v2-mono m-0 ml-6 mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--v2-sunken)] px-2.5 py-2 text-v2-micro leading-normal text-[var(--v2-muted)]">{message.raw}</pre>}
    </div>
  );
}
