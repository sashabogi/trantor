// #16431: helper and cross-session envelopes arrive as user-turn text — often several tags in one
// block after "Another Claude session sent a message:" and before the standard boilerplate paragraph.
// Only a block made entirely of recognised envelopes and that boilerplate becomes rows, so prose the
// operator typed around a tag is never swallowed.

export type AgentEnvelopeItem = {
  who: string;
  summary: string;
  body: string;
  icon: "seat" | "brand" | "harness";
  sender?: string;
  at?: string;
};

const BLOCK_RE = /<(teammate-message|agent-message|cross-session-message|task-notification)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
const HARNESS_LEAD_RE = /^Another Claude session sent a message:?$/i;
const BOILERPLATE_LINE_RE = /^This came from another Claude session, not typed by your user\./i;

const decode = (text: string) => text.replace(/&(?:lt|gt|quot|apos|amp);/g, entity => ({
  "&lt;": "<", "&gt;": ">", "&quot;": '"', "&apos;": "'", "&amp;": "&",
})[entity] ?? entity);

function attributes(text = "") {
  const attrs: Record<string, string> = {};
  for (const match of text.matchAll(/([:\w-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g)) {
    attrs[match[1].toLowerCase()] = decode(match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attrs;
}

const plainInline = (text: string) => decode(text.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
const plainLines = (text: string) => decode(text.replace(/<[^>]+>/g, "\n")).split("\n").map(line => line.replace(/\s+/g, " ").trim()).filter(Boolean);
const firstLine = (text: string) => plainLines(text)[0] ?? "";

function nestedText(body: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, "i").exec(body);
  return match ? plainInline(match[1]) : "";
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const isJsonObject = (v: JsonValue | undefined): v is { [key: string]: JsonValue } => v instanceof Object && !Array.isArray(v);
const isJsonString = (v: JsonValue | undefined): v is string => String(v) === v;

type IdlePayload = { result: string; from?: string };

function idlePayload(text: string): IdlePayload | null {
  const source = text.trim();
  if (!source.startsWith("{")) return null;
  try {
    // SAFETY: JSON.parse yields a JsonValue by construction; every field read below is checked.
    const value = JSON.parse(source) as JsonValue;
    if (!isJsonObject(value) || value.type !== "idle_notification" || !isJsonString(value.result) || !value.result.trim()) return null;
    const result: IdlePayload = { result: value.result.trim() };
    if (isJsonString(value.from) && value.from.trim()) result.from = value.from.trim();
    return result;
  } catch {
    return null;
  }
}

function messageBody(body: string): string {
  return decode(body).replace(/\s*This came from another Claude session, not typed by your user[\s\S]*$/i, "").trim();
}

function taskItem(rawBody: string): AgentEnvelopeItem {
  const status = nestedText(rawBody, "status");
  const summary = nestedText(rawBody, "summary");
  const lines = plainLines(rawBody);
  const summaryLine = [status ? status[0].toUpperCase() + status.slice(1) : "", summary].filter(Boolean).join(" · ") || lines[0] || "Task update";
  return { who: "Background task", summary: summaryLine, body: lines.join("\n\n") || summaryLine, icon: "brand", sender: "claude" };
}

function crossItem(attrs: Record<string, string>, body: string): AgentEnvelopeItem {
  const from = attrs.from ?? "";
  const fromName = attrs["from-name"] ?? "";
  const identity = fromName || from;
  const clean = messageBody(body);
  if (from === "trantor:wake") {
    return { who: "Trantor wake", summary: "New message on the bus", body: clean || "New message on the bus", icon: "harness" };
  }
  const duty = /trantor-duty|duty seat/i.test(identity);
  const seat = duty || (from.includes(":") && !/sub-?agent/i.test(identity));
  return {
    who: duty ? "Duty seat" : identity ? `Session ${identity}` : "Session message",
    summary: firstLine(clean) || (duty ? "Duty nudge" : "Session message"),
    body: clean || firstLine(body),
    icon: seat ? "seat" : "brand",
    sender: identity || undefined,
  };
}

function envelopeItem(tag: string, attrs: Record<string, string>, rawBody: string): AgentEnvelopeItem {
  if (tag === "task-notification") return taskItem(rawBody);
  if (tag === "cross-session-message") return crossItem(attrs, rawBody);
  const idle = idlePayload(rawBody);
  const clean = idle ? idle.result : messageBody(rawBody);
  const at = attrs.at;
  if (tag === "teammate-message") {
    const id = (attrs.teammate_id ?? "").trim();
    const who = id ? (/^helper\b/i.test(id) ? id : `Helper ${id}`) : idle?.from ? `Helper ${idle.from}` : "Helper";
    const item: AgentEnvelopeItem = { who, summary: firstLine(clean) || "Helper update", body: clean || firstLine(rawBody), icon: "brand", sender: "claude" };
    if (at) item.at = at;
    return item;
  }
  const identity = (attrs.from || attrs["from-name"] || "").trim() || idle?.from || "";
  const item: AgentEnvelopeItem = {
    who: identity ? `Session ${identity}` : "Session message",
    summary: firstLine(clean) || "Session message",
    body: clean || firstLine(rawBody),
    icon: identity.includes(":") ? "seat" : "brand",
    sender: identity || undefined,
  };
  if (at) item.at = at;
  return item;
}

const boilerplateGap = (gap: string) => gap.split("\n").every(line => {
  const trimmed = line.trim();
  return !trimmed || HARNESS_LEAD_RE.test(trimmed) || BOILERPLATE_LINE_RE.test(trimmed);
});

export function parseAgentEnvelopes(text: string): AgentEnvelopeItem[] | null {
  const source = text.trim();
  const idle = idlePayload(source);
  if (idle) {
    const from = idle.from;
    return [{
      who: from ? (/^helper\b/i.test(from) ? from : `Helper ${from}`) : "Helper",
      summary: firstLine(idle.result),
      body: idle.result,
      icon: "brand",
      sender: "claude",
    }];
  }

  const items: AgentEnvelopeItem[] = [];
  let lastEnd = 0;
  let matched = false;
  for (const match of source.matchAll(BLOCK_RE)) {
    const index = match.index ?? 0;
    if (!boilerplateGap(source.slice(lastEnd, index))) return null;
    items.push(envelopeItem(match[1].toLowerCase(), attributes(match[2]), match[3]));
    lastEnd = index + match[0].length;
    matched = true;
  }
  if (!matched || !boilerplateGap(source.slice(lastEnd))) return null;
  return items;
}
