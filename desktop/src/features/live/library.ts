/* eslint-disable anti-slop/no-runtime-typeof -- This decoder validates untrusted JSON at the signed hub boundary. */
import type { JsonValue } from "../../shared/api/client";
import { dayTime, markOf, numberOf, parseEntry, parseInApp, record, textOf, type InApp, type LiveEntry, type LiveItem, type LiveMark } from "./model";

/** One thing in the library: what it is now, without its history. */
export type LibraryItem = {
  id: string; title: string; by: string; kind: LiveItem["kind"]; state: LiveItem["state"]; group: string;
  mark: LiveMark | null; updatedAt: number; versions: number; files: number; current: LiveEntry | null; poster: LiveEntry | null;
  /** Undefined when the hub says nothing about the app. */
  inApp?: InApp | null;
};
export type LibraryCounts = { groups: { name: string; count: number }[]; marks: Record<LiveMark, number> };
export type LibraryPage = { items: LibraryItem[]; page: number; pages: number; total: number; counts: LibraryCounts };
export type LibraryFilter = { q: string; group: string; mark: LiveMark | ""; app: "" | "in" | "out" };
export const NO_FILTER: LibraryFilter = { q: "", group: "", mark: "", app: "" };
const OTHER = "Other";

const ORDER = ["Films", "Pictures", "Voices", "Sounds", "Music", "Characters", "Models", "Screens", "Pages"];
const place = (name: string) => name === OTHER ? ORDER.length + 1 : ORDER.includes(name) ? ORDER.indexOf(name) : ORDER.length;
const byGroup = (a: { name: string }, b: { name: string }) => place(a.name) - place(b.name) || a.name.localeCompare(b.name);

function parseItem(value: JsonValue): LibraryItem | null {
  const v = record(value), kind = textOf(v.kind), state = textOf(v.state);
  if (!textOf(v.id) || (kind !== "model" && kind !== "job" && kind !== "media" && kind !== "page") || (state !== "running" && state !== "done" && state !== "stopped")) return null;
  const current = parseEntry(v.current ?? null);
  return { id: textOf(v.id), title: textOf(v.title).trim() || current?.title || "Without a name", by: textOf(v.by), kind, state, group: textOf(v.group) || OTHER,
    mark: markOf(v.mark), updatedAt: numberOf(v.updatedAt), versions: numberOf(v.versions), files: numberOf(v.files), current, poster: parseEntry(v.poster ?? null), inApp: parseInApp(v.inApp) };
}
/** Null for an answer that is no library. */
export function parseLibrary(value: JsonValue): LibraryPage | null {
  const v = record(value), counts = record(v.counts ?? null), marks = record(counts.marks ?? null);
  if (!Array.isArray(v.items) || typeof v.total !== "number") return null;
  const groups = Object.entries(record(counts.groups ?? null)).map(([name, count]) => ({ name, count: numberOf(count) })).filter(g => g.count > 0);
  return { items: v.items.flatMap(item => parseItem(item) ?? []), page: Math.max(1, numberOf(v.page)), pages: Math.max(1, numberOf(v.pages)), total: v.total,
    counts: { groups: groups.sort(byGroup), marks: { waits: numberOf(marks.waits), approved: numberOf(marks.approved), old: numberOf(marks.old) } } };
}

export const filtered = (f: LibraryFilter) => !!(f.group || f.mark || f.app || f.q.trim());
/** Page one again, before what was loaded below it. A thing that changed is on page one now. */
export function mergeFirst<T extends { id: string }>(first: T[], held: T[]) {
  const fresh = new Set(first.map(i => i.id));
  return [...first, ...held.filter(i => !fresh.has(i.id))];
}

const SINGLE = new Map([["Films", "Film"], ["Pictures", "Picture"], ["Voices", "Voice"], ["Sounds", "Sound"], ["Characters", "Character"], ["Models", "Model"], ["Screens", "Screen"], ["Pages", "Page"], [OTHER, "Job"]]);
export const oneOf = (group: string) => SINGLE.get(group) ?? group;
export const countOf = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
export const versionsText = (item: Pick<LibraryItem, "versions">) => item.versions ? countOf(item.versions, "version") : "No files yet";
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const whenText = (at: number) => capital(dayTime(at));
export const inAppText = (inApp: InApp | null, short = false) => inApp ? `${short ? "In" : "In the app"} since build ${inApp.build}` : short ? "Not in the app" : "Not in the app yet";
/** For a thing that waits: does the app have this version or an older one. */
export const appState = (inApp: InApp | null, version: number) => !inApp ? "Not in the app yet." : inApp.version === version ? `The app has this version, since build ${inApp.build}.` : `The app ${inApp.version < version ? "still has" : "has"} version ${inApp.version}, since build ${inApp.build}.`;
export const hears = (entry: LiveEntry | null | undefined) => entry?.type === "sound";
