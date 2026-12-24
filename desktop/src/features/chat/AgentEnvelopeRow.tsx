import { ChevronRight, Info } from "lucide-react";
import { useEffect, useState } from "react";
import { BrandMark } from "../fleet/BrandMark";
import { Icon as UIIcon } from "../../v2/ui/Icon";
import { Markdown } from "../../v2/chat/Markdown";
import { SeatAstronaut } from "../../v2/ui/SeatAstronaut";
import type { AgentEnvelopeItem } from "./agentEnvelopes";
import type { SystemMessageMode } from "./prefs";

function SenderIcon({ item }: { item: AgentEnvelopeItem }) {
  if (item.icon === "seat") {
    return <SeatAstronaut vendor={item.sender ?? "agent"} name={item.who} state="ready" size={18} surface="var(--v2-bg)" />;
  }
  if (item.icon === "brand") {
    return <span className="inline-flex h-[18px] w-[18px] shrink-0 items-center justify-center"><BrandMark icon={item.sender ?? "agent"} mono="A" hue="var(--v2-raised)" fg="var(--v2-muted)" size={14} /></span>;
  }
  return <UIIcon icon={Info} size={14} aria-hidden className="shrink-0 text-[var(--v2-muted)]" />;
}

function timestamp(item: AgentEnvelopeItem, ts: number | undefined) {
  const value = item.at ? Date.parse(item.at) : ts;
  if (value === undefined || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return { iso: date.toISOString(), text: new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(date) };
}

export function AgentEnvelopeRow({ item, ts, mode = "compact" }: { item: AgentEnvelopeItem; ts?: number; mode?: SystemMessageMode }) {
  const [open, setOpen] = useState(mode === "all");
  useEffect(() => setOpen(mode === "all"), [mode]);
  const time = timestamp(item, ts);
  return (
    <div data-system-message data-icon={item.icon} role="note" aria-label={`${item.who}: ${item.summary}`} className="my-1 text-v2-small text-[var(--v2-muted)]">
      <button type="button" data-system-message-toggle aria-label={open ? "Hide message text" : "Show message text"} aria-expanded={open}
        onClick={() => setOpen(value => !value)}
        className="v2-control flex w-full min-w-0 items-center gap-1.5 border-0 bg-transparent p-0 text-left text-v2-small text-[var(--v2-muted)] hover:text-[var(--v2-text-2)]">
        <SenderIcon item={item} />
        <span className="shrink-0 font-medium text-[var(--v2-text-2)]">{item.who}</span>
        <span aria-hidden className="shrink-0">·</span>
        <span className="min-w-0 flex-1 truncate" title={item.summary}>{item.summary}</span>
        {time && <time dateTime={time.iso} title={time.iso} className="v2-mono shrink-0 text-v2-micro text-[var(--v2-faint)]">{time.text}</time>}
        <UIIcon icon={ChevronRight} size={12} aria-hidden className="shrink-0" style={{ transform: open ? "rotate(90deg)" : undefined }} />
      </button>
      {open && (
        <div data-system-message-body className="ml-6 mt-1 rounded-md bg-[var(--v2-sunken)] px-2.5 py-2 text-[var(--v2-text-2)]">
          <Markdown text={item.body} />
        </div>
      )}
    </div>
  );
}
