/* eslint-disable anti-slop/no-runtime-typeof -- This decoder validates untrusted JSON at the signed hub and storage boundaries. */
import type { JsonValue } from "../../shared/api/client";
export type JsonRecord = { [key: string]: JsonValue };
export type LiveWireEvent = { type: string; project?: string; id?: string | number; state?: string };
export type LiveEntry = { id: string; type: "image" | "model" | "film" | "sound"; title: string; at: number; name: string; mime: string; size: number; sha256: string; poster: string | null;
  /** The library's fields; an older hub sends none of them. */
  role?: "version" | "part"; madeAt?: number; changed?: string; format?: "tall" | "wide" | null; afterApproval?: boolean };
export type LiveVersion = { version: number; madeAt: number; changed: string; entries: LiveEntry[] };
export type LiveMark = "waits" | "approved" | "old";
export type PutAwayReason = "approved" | "chat" | "put_away" | "newer_round" | "card_done";
export type LivePutAway = { by: string; at: number; reason: PutAwayReason; detail: string };
export type LiveChatAnswer = { text: string; at: number; by: string };
/** #19542: a note's place is a share of the picture (0 to 1); an arrow's end too; a film's note also names the moment. */
export type LiveAnswerNote = { entry: string; picture: number; words: string; x: number; y: number; toX?: number; toY?: number; t?: number };
/** The person's composed answer, kept on the item and read back in /live/item after a reload. */
export type StoredLiveAnswer = { text: string; choice: { picture: number; pick: "this" | "not" } | null; all: "all_good" | "none" | null; ask: string | null; notes: LiveAnswerNote[]; by: string; at: number };
/** An open question with named choices, put to a person, on the card this item names. */
export type LiveAsk = { id: number; to: string; text: string; choices: string[] };
/** The newest build that has this thing, and the version in it. */
export type InApp = { build: string; since: number; version: number };
export type LiveItem = {
  id: string; project: string; title: string; by: string; machine: string; place: string;
  kind: "model" | "job" | "media" | "page"; state: "running" | "done" | "stopped";
  step: string; stepNumber: number; stepTotal: number; progress: number | null;
  startedAt: number; updatedAt: number; endedAt: number | null; costText: string; leftText: string;
  note: string; problem: { title: string; lines: string[] } | null; offers: string[]; savedIn: string;
  url: string; log: string[]; entries: LiveEntry[]; rev: number; seen?: boolean;
  /** When the last news came, if the hub calls the item quiet. It is still running. */
  quietSince?: number | null;
  versions?: LiveVersion[]; parts?: LiveEntry[]; group?: string; mark?: LiveMark | null; markAt?: number; current?: string | null; inApp?: InApp | null;
  putAway?: LivePutAway | null; chatAnswer?: LiveChatAnswer | null; waitReason?: string; newSinceApproval?: number; newSincePutAway?: number;
  answer?: StoredLiveAnswer | null; ask?: LiveAsk | null;
};
export const record = (v: JsonValue): JsonRecord => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
const str = (v: JsonValue | undefined) => typeof v === "string" ? v : "";
const num = (v: JsonValue | undefined) => typeof v === "number" && Number.isFinite(v) ? v : 0;
const strings = (v: JsonValue | undefined) => Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : [];
function readableName(name: string) {
  const words = name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim() || name.trim() || "Media";
  return words.charAt(0).toUpperCase() + words.slice(1);
}
export function parseEntry(value: JsonValue): LiveEntry | null {
  const v = record(value);
  if (!str(v.id) || !["image", "model", "film", "sound"].includes(str(v.type))) return null;
  // SAFETY: entry type is checked against the four supported wire values above.
  const entry: LiveEntry = { id: str(v.id), type: v.type as LiveEntry["type"], title: str(v.title).trim() || readableName(str(v.name)), at: num(v.at), name: str(v.name), mime: str(v.mime), size: num(v.size), sha256: str(v.sha256), poster: str(v.poster) || null };
  if (v.role === "part" || v.role === "version") entry.role = v.role;
  if (num(v.madeAt) > 0) entry.madeAt = num(v.madeAt);
  if (str(v.changed)) entry.changed = str(v.changed);
  if (v.format === "tall" || v.format === "wide") entry.format = v.format;
  if (v.afterApproval === true) entry.afterApproval = true;
  return entry;
}
const entriesOf = (v: JsonValue | undefined) => Array.isArray(v) ? v.flatMap(e => parseEntry(e) ?? []) : [];
export const markOf = (v: JsonValue | undefined): LiveMark | null => v === "waits" || v === "approved" || v === "old" ? v : null;
export function putAwayReasonOf(v: JsonValue | undefined): PutAwayReason | null {
  return v === "approved" || v === "chat" || v === "put_away" || v === "newer_round" || v === "card_done" ? v : null;
}
export function parsePutAway(value: JsonValue | undefined): LivePutAway | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const v = record(value);
  const reason = putAwayReasonOf(v.reason);
  if (!reason) return null;
  return { by: str(v.by), at: num(v.at), reason, detail: str(v.detail) };
}
export function parseChatAnswer(value: JsonValue | undefined): LiveChatAnswer | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const v = record(value);
  if (!str(v.text)) return null;
  return { text: str(v.text), at: num(v.at), by: str(v.by) };
}
function parseAnswer(value: JsonValue | undefined): StoredLiveAnswer | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const v = record(value);
  if (!str(v.text)) return null;
  const choiceRow = record(v.choice ?? null);
  const notes = Array.isArray(v.notes) ? v.notes.flatMap(note => {
    const n = record(note);
    // SAFETY: isFinite narrows the untyped JSON shares before num() clamps them into the note.
    if (!str(n.entry) || !str(n.words) || !Number.isFinite(n.x as number) || !Number.isFinite(n.y as number)) return [];
    const parsed: LiveAnswerNote = { entry: str(n.entry), picture: num(n.picture), words: str(n.words), x: num(n.x), y: num(n.y) };
    if (typeof n.toX === "number") parsed.toX = num(n.toX);
    if (typeof n.toY === "number") parsed.toY = num(n.toY);
    if (typeof n.t === "number") parsed.t = num(n.t);
    return [parsed];
  }) : [];
  return { text: str(v.text), choice: num(choiceRow.picture) > 0 && (choiceRow.pick === "this" || choiceRow.pick === "not") ? { picture: num(choiceRow.picture), pick: choiceRow.pick } : null,
    all: v.all === "all_good" || v.all === "none" ? v.all : null, ask: str(v.ask) || null, notes, by: str(v.by), at: num(v.at) };
}
function parseAsk(value: JsonValue | undefined): LiveAsk | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const v = record(value);
  if (typeof v.id !== "number" || !Array.isArray(v.choices)) return null;
  return { id: num(v.id), to: str(v.to), text: str(v.text), choices: v.choices.filter((c): c is string => typeof c === "string").slice(0, 4) };
}
/** Null only when the hub says null: not in the app. An answer without the field says nothing about the app. */
export function parseInApp(value: JsonValue | undefined): InApp | null | undefined {
  if (value === null) return null;
  const v = record(value ?? null);
  return str(v.build) ? { build: str(v.build), since: num(v.since), version: num(v.version) } : undefined;
}
/** The lists name each file once, with the number of its version. Only the thing itself lists versions and parts. */
function fromNumbers(v: JsonRecord) {
  const versions = new Map<number, LiveVersion>(), entries = Array.isArray(v.entries) ? v.entries : [], parts: LiveEntry[] = [];
  const posters = new Set(entries.map(value => str(record(value).poster)));
  for (const value of entries) {
    const entry = parseEntry(value), version = num(record(value).version);
    if (!entry || posters.has(entry.id)) continue;
    if (!version) { if (entry.role === "part") parts.push(entry); continue; }
    const madeAt = entry.madeAt ?? entry.at, held = versions.get(version);
    versions.set(version, held ? { version, madeAt: Math.min(held.madeAt, madeAt), changed: entry.changed || held.changed, entries: [...held.entries, entry] } : { version, madeAt, changed: entry.changed ?? "", entries: [entry] });
  }
  return { versions: [...versions.values()].sort((a, b) => a.version - b.version), parts };
}
/** Undefined when the hub has no library, so an older hub's items keep their form. */
function libraryFields(v: JsonRecord): Pick<LiveItem, "versions" | "parts" | "group" | "mark" | "markAt" | "current" | "inApp" | "putAway" | "chatAnswer" | "answer" | "ask" | "waitReason" | "newSinceApproval" | "newSincePutAway"> {
  if (v.mark === undefined && !Array.isArray(v.versions)) return {};
  const known: Pick<LiveItem, "group" | "mark" | "markAt" | "current" | "inApp" | "putAway" | "chatAnswer" | "answer" | "ask" | "waitReason" | "newSinceApproval" | "newSincePutAway"> = {
    mark: markOf(v.mark), markAt: num(v.markAt), current: str(v.current) || null, inApp: parseInApp(v.inApp),
  };
  if (str(v.group)) known.group = str(v.group);
  const putAway = parsePutAway(v.putAway);
  if (putAway !== undefined) known.putAway = putAway;
  const chatAnswer = parseChatAnswer(v.chatAnswer);
  if (chatAnswer !== undefined) known.chatAnswer = chatAnswer;
  const answer = parseAnswer(v.answer);
  if (answer !== undefined) known.answer = answer;
  const ask = parseAsk(v.ask);
  if (ask !== undefined) known.ask = ask;
  if (v.waitReason !== undefined) known.waitReason = str(v.waitReason);
  if (typeof v.newSinceApproval === "number") known.newSinceApproval = num(v.newSinceApproval);
  if (typeof v.newSincePutAway === "number") known.newSincePutAway = num(v.newSincePutAway);
  if (!Array.isArray(v.versions)) return { ...fromNumbers(v), ...known };
  const versions = v.versions.map(value => { const row = record(value); return { version: num(row.version), madeAt: num(row.madeAt), changed: str(row.changed), entries: entriesOf(row.entries) }; });
  return { versions, parts: entriesOf(v.parts), ...known };
}
export function parseItems(values: JsonValue | undefined): LiveItem[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const v = record(value);
    if (!str(v.id) || !str(v.project) || !["model", "job", "media", "page"].includes(str(v.kind)) || !["running", "done", "stopped"].includes(str(v.state))) return [];
    const p = record(v.problem ?? null);
    const entries = entriesOf(v.entries);
    const posters = new Set(entries.map(e => e.poster).filter(Boolean));
    const last = entries.filter(e => !posters.has(e.id)).slice(-1)[0];
    const title = str(v.title).trim() || last?.title || "Without a name";
    // SAFETY: kind and state have been checked against the supported wire values.
    return [{ id: str(v.id), project: str(v.project), title, by: str(v.by), machine: str(v.machine), place: str(v.place), kind: v.kind as LiveItem["kind"], state: v.state as LiveItem["state"],
      step: str(v.step), stepNumber: num(v.stepNumber), stepTotal: num(v.stepTotal), progress: typeof v.progress === "number" ? Math.max(0, Math.min(1, v.progress)) : null,
      startedAt: num(v.startedAt), updatedAt: num(v.updatedAt), endedAt: num(v.endedAt) || null, costText: str(v.costText), leftText: str(v.leftText), note: str(v.note),
      problem: str(p.title) ? { title: str(p.title), lines: strings(p.lines).slice(0, 5) } : null, offers: strings(v.offers).slice(0, 2), savedIn: str(v.savedIn), url: str(v.url), log: strings(v.log).slice(-500),
      entries, rev: num(v.rev), seen: v.seen === true, quietSince: v.state === "running" && num(v.quietSince) || null, ...libraryFields(v) }];
  });
}
export function posterOf(item: LiveItem, entry?: LiveEntry) {
  return entry?.type === "image" ? entry : item.entries.find(e => e.id === entry?.poster && e.type === "image");
}
/** What stands for the thing, newest last. What it was made from does so only while there is nothing else. */
export function displayEntries(item: LiveItem) {
  const posters = new Set(item.entries.map(e => e.poster).filter(Boolean)), own = item.entries.filter(e => !posters.has(e.id)), made = own.filter(e => e.role !== "part");
  return made.length ? made : own;
}
/** All versions, newest first. An older hub knows none, so there each file is one, by its arrival. */
export function versionsOf(item: LiveItem): LiveVersion[] {
  const posters = new Set(item.entries.map(e => e.poster).filter(Boolean));
  const versions = item.versions?.map(v => ({ ...v, entries: v.entries.filter(e => !posters.has(e.id)) })).filter(v => v.entries.length)
    ?? displayEntries(item).map((entry, index) => ({ version: index + 1, madeAt: entry.at, changed: "", entries: [entry] }));
  return versions.slice().reverse();
}
/** What the person chose, else the newest. */
export const currentVersion = (item: LiveItem, versions = versionsOf(item)) => versions.find(v => v.entries.some(e => e.id === item.current)) ?? versions[0];
export const timeOf = (at: number) => new Date(at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
export function putAwayReasonText(reason: PutAwayReason, at?: number | null): string {
  if (reason === "approved") return at ? `You said yes at ${timeOf(at)}` : "You said yes";
  if (reason === "chat") return at ? `You answered in the chat, ${timeOf(at)}` : "You answered in the chat";
  if (reason === "newer_round") return "A newer round replaced it";
  if (reason === "card_done") return "Its card is finished";
  return at ? `Put away, ${dayTime(at)}` : "Put away";
}
export function tidyReasonText(reason: PutAwayReason, at?: number | null): string {
  if (reason === "approved") return at ? `you said yes at ${timeOf(at)}` : "you said yes";
  if (reason === "chat") return at ? `you answered in the chat, ${timeOf(at)}` : "you answered in the chat";
  if (reason === "newer_round") return "a newer round replaced it";
  if (reason === "card_done") return "its card is finished";
  return "put away";
}
/** "today 3:30 PM", "yesterday 11:58 PM", "Dec 12, 3:30 PM". */
export function dayTime(at: number, now = Date.now()) {
  const day = new Date(at), today = new Date(now), yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (day.toDateString() === today.toDateString()) return `today ${timeOf(at)}`;
  if (day.toDateString() === yesterday.toDateString()) return `yesterday ${timeOf(at)}`;
  return `${day.toLocaleDateString("en-US", { month: "short", day: "numeric", ...day.getFullYear() !== today.getFullYear() && { year: "numeric" } })}, ${timeOf(at)}`;
}
type Quietable = { state: LiveItem["state"]; quietSince?: number | null };
export const isActive = (item: Quietable) => item.state === "running" && !item.quietSince;
/** "No news since 2:00 PM", with the day once it is another one. */
export function quietText(item: Quietable, now = Date.now()) {
  if (item.state !== "running" || !item.quietSince) return "";
  const at = new Date(item.quietSince), today = at.toDateString() === new Date(now).toDateString();
  return `No news since ${at.toLocaleString([], today ? { hour: "numeric", minute: "2-digit" } : { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;
}
/** A seat goes by its name. Any other session of the project is its orchestrator. */
export function makerOf(by: string) {
  const name = by.split(":")[0];
  return !by.includes(":") || /^(claude|codex|kimi|glm|deepseek|opencode|openrouter|qwen|dsh|gemini)(-[\w.]+)?$/.test(name) ? name : "orchestrator";
}
export function duration(item: LiveItem) {
  const minutes = Math.max(0, Math.round(((item.endedAt || item.updatedAt) - item.startedAt) / 60000));
  if (minutes < 1) return "under a minute";
  return minutes < 60 ? `${minutes} ${minutes === 1 ? "minute" : "minutes"}` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** What the chat shows above the message box. A closed card stays closed, and never makes room for an older one. */
export function chatItem(items: LiveItem[], dismissed: string[]) {
  const open = (i?: LiveItem) => i && !dismissed.includes(i.id) && (i.state === "running" || !i.seen) ? i : undefined;
  return items.find(i => isActive(i) && open(i)) ?? open(items[0]) ?? items.find(i => i.state === "running" && open(i));
}
export type LiveSigns = Record<string, "running" | "done" | "stopped">;
export function parseSigns(value: JsonValue) {
  const rows = Array.isArray(value) ? value : record(value).items;
  const signs: LiveSigns = {};
  if (Array.isArray(rows)) for (const value of rows) {
    const row = record(value);
    if (typeof row.project === "string" && (row.state === "running" || row.state === "done" || row.state === "stopped")) {
      if (!signs[row.project] || row.state === "running") signs[row.project] = row.state;
    }
  }
  return signs;
}
export const textOf = (value: JsonValue | undefined) => str(value);
export const numberOf = (value: JsonValue | undefined) => num(value);
export const stringsOf = (value: JsonValue | undefined) => strings(value);
export function parsePiece(value: JsonValue) {
  const p = record(value);
  if (typeof p.data !== "string" || typeof p.offset !== "number" || typeof p.size !== "number" || typeof p.sha256 !== "string") throw new Error("This file is not available.");
  return { data: p.data, offset: p.offset, size: p.size, sha256: p.sha256 };
}
