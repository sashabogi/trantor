/* eslint-disable anti-slop/no-runtime-typeof -- This decoder validates untrusted JSON at the signed hub and storage boundaries. */
import type { JsonValue } from "../../shared/api/client";
export type JsonRecord = { [key: string]: JsonValue };
export type LiveWireEvent = { type: string; project?: string; id?: string | number; state?: string };
export type LiveEntry = { id: string; type: "image" | "model" | "film" | "sound"; title: string; at: number; name: string; mime: string; size: number; sha256: string; poster: string | null };
export type LiveItem = {
  id: string; project: string; title: string; by: string; machine: string; place: string;
  kind: "model" | "job" | "media" | "page"; state: "running" | "done" | "stopped";
  step: string; stepNumber: number; stepTotal: number; progress: number | null;
  startedAt: number; updatedAt: number; endedAt: number | null; costText: string; leftText: string;
  note: string; problem: { title: string; lines: string[] } | null; offers: string[]; savedIn: string;
  url: string; log: string[]; entries: LiveEntry[]; rev: number; seen?: boolean;
  /** When the last news came, if the hub calls the item quiet. It is still running. */
  quietSince?: number | null;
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
  return { id: str(v.id), type: v.type as LiveEntry["type"], title: str(v.title).trim() || readableName(str(v.name)), at: num(v.at), name: str(v.name), mime: str(v.mime), size: num(v.size), sha256: str(v.sha256), poster: str(v.poster) || null };
}
export function parseItems(values: JsonValue | undefined): LiveItem[] {
  if (!Array.isArray(values)) return [];
  return values.flatMap(value => {
    const v = record(value);
    if (!str(v.id) || !str(v.project) || !["model", "job", "media", "page"].includes(str(v.kind)) || !["running", "done", "stopped"].includes(str(v.state))) return [];
    const p = record(v.problem ?? null);
    const entries = Array.isArray(v.entries) ? v.entries.flatMap(e => parseEntry(e) ?? []).slice(-60) : [];
    const posters = new Set(entries.map(e => e.poster).filter(Boolean));
    const last = entries.filter(e => !posters.has(e.id)).slice(-1)[0];
    const title = str(v.title).trim() || last?.title || "Without a name";
    // SAFETY: kind and state have been checked against the supported wire values.
    return [{ id: str(v.id), project: str(v.project), title, by: str(v.by), machine: str(v.machine), place: str(v.place), kind: v.kind as LiveItem["kind"], state: v.state as LiveItem["state"],
      step: str(v.step), stepNumber: num(v.stepNumber), stepTotal: num(v.stepTotal), progress: typeof v.progress === "number" ? Math.max(0, Math.min(1, v.progress)) : null,
      startedAt: num(v.startedAt), updatedAt: num(v.updatedAt), endedAt: num(v.endedAt) || null, costText: str(v.costText), leftText: str(v.leftText), note: str(v.note),
      problem: str(p.title) ? { title: str(p.title), lines: strings(p.lines).slice(0, 5) } : null, offers: strings(v.offers).slice(0, 2), savedIn: str(v.savedIn), url: str(v.url), log: strings(v.log).slice(-500),
      entries, rev: num(v.rev), seen: v.seen === true, quietSince: v.state === "running" && num(v.quietSince) || null }];
  });
}
export function posterOf(item: LiveItem, entry?: LiveEntry) {
  return entry?.type === "image" ? entry : item.entries.find(e => e.id === entry?.poster && e.type === "image");
}
export function displayEntries(item: LiveItem) {
  const posters = new Set(item.entries.map(e => e.poster).filter(Boolean));
  return item.entries.filter(e => !posters.has(e.id));
}
export const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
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
