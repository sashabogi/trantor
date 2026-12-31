/* eslint-disable anti-slop/no-runtime-typeof -- This decoder validates untrusted JSON at the signed hub boundary. */
import type { JsonValue } from "../../shared/api/client";
import { dayTime, displayEntries, markOf, numberOf, parseChatAnswer, parseEntry, parseInApp, parsePutAway, posterOf, putAwayReasonOf, record, textOf, type InApp, type LiveChatAnswer, type LiveEntry, type LiveItem, type LiveMark, type LivePutAway, type PutAwayReason } from "./model";

/** One thing in the library: what it is now, without its history. */
export type LibraryItem = {
  id: string; title: string; by: string; kind: LiveItem["kind"]; state: LiveItem["state"]; group: string;
  mark: LiveMark | null; markAt?: number; updatedAt: number; versions: number; files: number; current: LiveEntry | null; poster: LiveEntry | null;
  /** Undefined when the hub says nothing about the app. */
  inApp?: InApp | null;
  putAway?: LivePutAway | null; chatAnswer?: LiveChatAnswer | null; waitReason?: string; newSinceApproval?: number; newSincePutAway?: number;
};
export type LibraryCounts = { groups: { name: string; count: number }[]; marks: Record<LiveMark, number>; putAway?: number };
export type TidyItem = {
  project: string; id: string; title: string; by: string; kind: LiveItem["kind"];
  updatedAt: number; endedAt: number | null; mark: LiveMark | null; markAt: number | null;
  reason: PutAwayReason; reasonAt: number | null; detail: string; files: number;
  current: LiveEntry | null; poster: LiveEntry | null;
};
export type TidyPreview = { items: TidyItem[]; total: number; projects: number };
export type LibraryPage = { items: LibraryItem[]; page: number; pages: number; total: number; counts: LibraryCounts };
export type LibraryFilter = { q: string; group: string; mark: LiveMark | ""; app: "" | "in" | "out"; all?: boolean };
export const NO_FILTER: LibraryFilter = { q: "", group: "", mark: "", app: "", all: false };
const OTHER = "Other";

const ORDER = ["Films", "Pictures", "Voices", "Sounds", "Music", "Characters", "Models", "Screens", "Pages"];
const place = (name: string) => name === OTHER ? ORDER.length + 1 : ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length;
const byGroup = (a: { name: string }, b: { name: string }) => place(a.name) - place(b.name) || a.name.localeCompare(b.name);

function parseItem(value: JsonValue): LibraryItem | null {
  const v = record(value), kind = textOf(v.kind), state = textOf(v.state);
  if (!textOf(v.id) || (kind !== "model" && kind !== "job" && kind !== "media" && kind !== "page") || (state !== "running" && state !== "done" && state !== "stopped")) return null;
  const current = parseEntry(v.current ?? null);
  const item: LibraryItem = { id: textOf(v.id), title: textOf(v.title).trim() || current?.title || "Without a name", by: textOf(v.by), kind, state, group: textOf(v.group) || OTHER,
    mark: markOf(v.mark), updatedAt: numberOf(v.updatedAt), versions: numberOf(v.versions), files: numberOf(v.files), current, poster: parseEntry(v.poster ?? null), inApp: parseInApp(v.inApp) };
  if (typeof v.markAt === "number") item.markAt = numberOf(v.markAt);
  const putAway = parsePutAway(v.putAway);
  if (putAway !== undefined) item.putAway = putAway;
  const chatAnswer = parseChatAnswer(v.chatAnswer);
  if (chatAnswer !== undefined) item.chatAnswer = chatAnswer;
  if (v.waitReason !== undefined) item.waitReason = textOf(v.waitReason);
  if (typeof v.newSinceApproval === "number") item.newSinceApproval = numberOf(v.newSinceApproval);
  if (typeof v.newSincePutAway === "number") item.newSincePutAway = numberOf(v.newSincePutAway);
  return item;
}
/** Null for an answer that is no library. */
export function parseLibrary(value: JsonValue): LibraryPage | null {
  const v = record(value), counts = record(v.counts ?? null), marks = record(counts.marks ?? null);
  if (!Array.isArray(v.items) || typeof v.total !== "number") return null;
  const groups = Object.entries(record(counts.groups ?? null)).map(([name, count]) => ({ name, count: numberOf(count) })).filter(g => g.count > 0);
  const parsedCounts: LibraryCounts = { groups: groups.sort(byGroup), marks: { waits: numberOf(marks.waits), approved: numberOf(marks.approved), old: numberOf(marks.old) } };
  if (typeof counts.putAway === "number") parsedCounts.putAway = numberOf(counts.putAway);
  return { items: v.items.flatMap(item => parseItem(item) ?? []), page: Math.max(1, numberOf(v.page)), pages: Math.max(1, numberOf(v.pages)), total: v.total, counts: parsedCounts };
}
export function parseTidyPreview(value: JsonValue): TidyPreview | null {
  const v = record(value);
  if (!Array.isArray(v.items) || typeof v.total !== "number") return null;
  const items: TidyItem[] = [];
  for (const raw of v.items) {
    const r = record(raw);
    const kind = textOf(r.kind), reason = putAwayReasonOf(r.reason);
    if (!textOf(r.id) || !textOf(r.project) || !reason) continue;
    if (kind !== "model" && kind !== "job" && kind !== "media" && kind !== "page") continue;
    items.push({
      project: textOf(r.project), id: textOf(r.id), title: textOf(r.title) || "Without a name", by: textOf(r.by), kind,
      updatedAt: numberOf(r.updatedAt), endedAt: numberOf(r.endedAt) || null, mark: markOf(r.mark),
      markAt: numberOf(r.markAt) || null, reason, reasonAt: numberOf(r.reasonAt) || null, detail: textOf(r.detail),
      files: numberOf(r.files), current: parseEntry(r.current ?? null), poster: parseEntry(r.poster ?? null),
    });
  }
  return { items, total: v.total, projects: typeof v.projects === "number" ? v.projects : new Set(items.map(i => i.project)).size };
}

export const filtered = (f: LibraryFilter) => !!(f.group || f.mark || f.app || f.q.trim() || f.all);
/** Page one again, before what was loaded below it. A thing that changed is on page one now. */
export function mergeFirst<T extends { id: string }>(first: T[], held: T[]) {
  const fresh = new Set(first.map(i => i.id));
  return [...first, ...held.filter(i => !fresh.has(i.id))];
}

const SINGLE = new Map([["Films", "Film"], ["Pictures", "Picture"], ["Voices", "Voice"], ["Sounds", "Sound"], ["Characters", "Character"], ["Models", "Model"], ["Screens", "Screen"], ["Pages", "Page"], [OTHER, "Job"]]);
export const oneOf = (group: string) => SINGLE.get(group) ?? group;
export const countOf = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const PART_WORD = { image: "picture", film: "film", sound: "sound", model: "model" } as const satisfies Record<LiveEntry["type"], string>;
const GROUP_WORD = new Map([["Pictures", "picture"], ["Films", "film"], ["Sounds", "sound"], ["Voices", "sound"], ["Models", "model"]]);
export function versionsText(item: Pick<LibraryItem, "versions" | "files" | "group" | "current">, known?: LiveItem) {
  if (item.versions) return countOf(item.versions, "version");
  const parts = known ? displayEntries(known) : [], count = parts.length || item.files;
  if (!count) return "No files yet";
  const types = new Set(parts.map(e => e.type));
  const one = types.size === 1 ? PART_WORD[parts[0].type] : types.size > 1 ? "file" : item.current ? PART_WORD[item.current.type] : GROUP_WORD.get(item.group) ?? "file";
  return countOf(count, one);
}
/** The entry and poster standing for a library item: its current version, else its newest part. */
export function previewOf(item: Pick<LibraryItem, "current" | "poster">, known?: LiveItem) {
  const shown = known ? displayEntries(known) : [];
  const entry = item.current ?? shown.slice(-1)[0] ?? null;
  const poster = item.poster
    ?? (known && entry ? posterOf(known, entry) ?? null : null)
    ?? (!item.current && entry && entry.type !== "image" && entry.type !== "film" && entry.type !== "sound"
      ? [...shown].reverse().find(e => e.type === "image") ?? null
      : null);
  return { entry, poster };
}
const MARK_RANK = { approved: 0, waits: 1, old: 3 } as const satisfies Record<LiveMark, number>;
const markRank = (mark: LiveMark | null) => mark ? MARK_RANK[mark] : 2;
/** Approved and waiting things come before newer unmarked ones; old ones come last. */
export function groupOrder<T extends Pick<LibraryItem, "mark" | "updatedAt">>(items: T[]): T[] {
  return [...items].sort((a, b) => markRank(a.mark) - markRank(b.mark) || b.updatedAt - a.updatedAt);
}
const SIDE_ROOM = 5, SIDE_TIGHT = 3, WIDE_FEW = 6;
/** More than two per group; when only one or two groups are large, side panels show five. */
export const groupLimit = (groups: { count: number }[], wide: boolean) =>
  wide ? WIDE_FEW : groups.filter(g => g.count > SIDE_TIGHT).length <= 2 ? SIDE_ROOM : SIDE_TIGHT;
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const whenText = (at: number) => capital(dayTime(at));
export const inAppText = (inApp: InApp | null, short = false) => inApp ? `${short ? "In" : "In the app"} since build ${inApp.build}` : short ? "Not in the app" : "Not in the app yet";
/** For a thing that waits: does the app have this version or an older one. */
export const appState = (inApp: InApp | null, version: number) => !inApp ? "Not in the app yet." : inApp.version === version ? `The app has this version, since build ${inApp.build}.` : `The app ${inApp.version < version ? "still has" : "has"} version ${inApp.version}, since build ${inApp.build}.`;
export const hears = (entry: LiveEntry | null | undefined) => entry?.type === "sound";
