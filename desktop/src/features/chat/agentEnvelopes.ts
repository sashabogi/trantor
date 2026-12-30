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
  /** Only says that mail waits on the bus. The chat shows the message itself (#18959). */
  nudge?: boolean;
  /** Words of a helper or another session, under this name. */
  name?: string;
};

const BLOCK_RE = /<(teammate-message|agent-message|cross-session-message|task-notification)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
const HARNESS_LEAD_OPENING_RE = /^(?:Another Claude session sent a message\b|.*\bsent a message while you were working\b)/i;
const BOILERPLATE_OPENING_RE = /^(?:This came from another Claude session\b|That ["“]other Claude session["”] is an agent\b)/i;
const SYSTEM_REMINDER_TAG_RE = /<\/?system-reminder\b[^>]*>/gi;
const PREAMBLE_TAG_RE = /^<artifact-content-authored-by-others\s*\/?>$/i;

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

function stripPreamble(text: string): string {
  const lines = text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i].trim();
    if (!line || PREAMBLE_TAG_RE.test(line) || line.startsWith("This agent read Artifact content") || line.startsWith("[harness:")) i++;
    else break;
  }
  return lines.slice(i).join("\n").trim();
}

const plainSummary = (text: string) => (plainLines(text)[0] ?? "")
  .replace(/`([^`]*)`/g, "$1")
  .replace(/\*\*([^*]+)\*\*/g, "$1")
  .replace(/\*([^*]+)\*/g, "$1")
  .replace(/__([^_]+)__/g, "$1")
  .replace(/^#{1,6}\s+/, "")
  .trim();

function nestedRaw(body: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, "i").exec(body);
  return match ? match[1] : "";
}

function nestedText(body: string, tag: string): string {
  return plainInline(nestedRaw(body, tag));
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
  const paragraphs = decode(body).replace(/\r\n/g, "\n").split(/\n\s*\n/);
  while (paragraphs.length > 1 && BOILERPLATE_OPENING_RE.test(paragraphs[paragraphs.length - 1].trimStart())) {
    paragraphs.pop();
  }
  return stripPreamble(paragraphs.join("\n\n").trim());
}

function taskItem(rawBody: string): AgentEnvelopeItem {
  const status = nestedText(rawBody, "status");
  const summary = nestedText(rawBody, "summary");
  const body = messageBody(nestedRaw(rawBody, "result")) || messageBody(summary);
  const summaryLine = [status ? status[0].toUpperCase() + status.slice(1) : "", summary].filter(Boolean).join(" · ") || plainSummary(body) || "Task update";
  return { who: "Background task", summary: summaryLine, body: body || summaryLine, icon: "brand", sender: "claude" };
}

// Duty's own nudge, the wake service's, and the hooks' lists of what came: they carry no message of their own.
const NUDGE_RE = /^(?:Trantor delivery nudge\b|Duty delivery nudge\b|Your (?:Trantor )?bus inbox\b|You have \d+ unread (?:DIRECT )?(?:bus )?message)/i;
const isNudgeText = (text: string) => NUDGE_RE.test(text);

/** A text that is nothing but nudges, in any of the forms the hooks and the wake service have used. */
export function isBusNudge(text: string): boolean {
  let source = text.trim();
  const inbox = /^<trantor-inbox\b[^>]*>([\s\S]*)<\/trantor-inbox\s*>$/i.exec(source);
  // A session that lost its place is told so in the same envelope; that is no nudge.
  if (inbox) return !/newer instance|supersession|newer session/i.test(inbox[1]);
  const items = parseAgentEnvelopes(source);
  if (items) return items.every(item => item.nudge);
  const lines = source.replace(SYSTEM_REMINDER_TAG_RE, "").split("\n");
  while (lines.length && (!lines[0].trim() || HARNESS_LEAD_OPENING_RE.test(lines[0].trim()))) lines.shift();
  source = lines.join("\n").trim();
  return isNudgeText(source);
}

function crossItem(attrs: Record<string, string>, body: string): AgentEnvelopeItem {
  const from = attrs.from ?? "";
  const fromName = attrs["from-name"] ?? "";
  const identity = fromName || from;
  const clean = messageBody(body);
  if (from === "trantor:wake") {
    return { who: "Trantor wake", summary: "New message on the bus", body: clean || "New message on the bus", icon: "harness", nudge: true };
  }
  const duty = /trantor-duty|duty seat/i.test(identity);
  const seat = duty || (from.includes(":") && !/sub-?agent/i.test(identity));
  return {
    who: duty ? "Duty seat" : identity ? `Session ${identity}` : "Session message",
    summary: plainSummary(clean) || (duty ? "Duty nudge" : "Session message"),
    body: clean || plainSummary(rawFallback(body)),
    icon: seat ? "seat" : "brand",
    sender: identity || undefined,
    ...(duty || isNudgeText(clean) ? { nudge: true } : { name: identity || "another session" }),
  };
}

function envelopeItem(tag: string, attrs: Record<string, string>, rawBody: string): AgentEnvelopeItem {
  if (tag === "task-notification") return taskItem(rawBody);
  if (tag === "cross-session-message") return crossItem(attrs, rawBody);
  const idle = idlePayload(rawBody);
  const clean = messageBody(idle ? idle.result : rawBody);
  const at = attrs.at;
  if (tag === "teammate-message") {
    const id = (attrs.teammate_id ?? "").trim();
    const who = id ? (/^helper\b/i.test(id) ? id : `Helper ${id}`) : idle?.from ? `Helper ${idle.from}` : "Helper";
    const item: AgentEnvelopeItem = { who, summary: plainSummary(clean) || "Helper update", body: clean || plainSummary(rawFallback(rawBody)), icon: "brand", sender: "claude", name: id || idle?.from || "helper" };
    if (at) item.at = at;
    return item;
  }
  const identity = (attrs.from || attrs["from-name"] || "").trim() || idle?.from || "";
  const item: AgentEnvelopeItem = {
    who: identity ? `Session ${identity}` : "Session message",
    summary: plainSummary(clean) || "Session message",
    body: clean || plainSummary(rawFallback(rawBody)),
    icon: identity.includes(":") ? "seat" : "brand",
    sender: identity || undefined,
    name: identity || "another session",
  };
  if (isNudgeText(clean)) item.nudge = true;
  if (at) item.at = at;
  return item;
}

const rawFallback = (body: string) => plainInline(body);

const boilerplateGap = (gap: string) => gap.replace(SYSTEM_REMINDER_TAG_RE, "").split("\n").every(line => {
  const trimmed = line.trim();
  return !trimmed || HARNESS_LEAD_OPENING_RE.test(trimmed) || BOILERPLATE_OPENING_RE.test(trimmed);
});

export function parseAgentEnvelopes(text: string): AgentEnvelopeItem[] | null {
  const source = text.trim();
  const idle = idlePayload(source);
  if (idle) {
    const from = idle.from;
    const clean = messageBody(idle.result);
    return [{
      who: from ? (/^helper\b/i.test(from) ? from : `Helper ${from}`) : "Helper",
      summary: plainSummary(clean) || "Helper update",
      body: clean || plainSummary(idle.result),
      icon: "brand",
      sender: "claude",
      name: from ?? "helper",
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
