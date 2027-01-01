// #19542 — the composed answer of the new Live detail view: per-picture choice and words, notes with
// their places as shares of the picture, an answer for all, and the named choice of the open ask.
// Pure logic; the components render it and the hub stores what is sent.
/* eslint-disable anti-slop/no-runtime-typeof -- This decoder validates the draft JSON at the localStorage boundary. */
import type { LiveEntry, LiveItem, StoredLiveAnswer } from "./model";

export type DraftNote = { x: number; y: number; toX?: number; toY?: number; t?: number; words: string };
export type DraftPick = "this" | "not" | null;
export type DraftAll = "all_good" | "none" | null;
export type PerPicture = { pick: DraftPick; words: string; notes: DraftNote[] };
export type LiveDraft = {
  v: 1;
  per: Record<string, PerPicture>;
  all: { pick: DraftAll; words: string };
  ask: string | null;
};
export const emptyDraft = (): LiveDraft => ({ v: 1, per: {}, all: { pick: null, words: "" }, ask: null });
// The hub keeps at most this much (hub/live.mjs liveAnswerInput): a note 500 characters, 50 notes, 4000 in all.
export const ANSWER_LIMITS = { note: 500, notes: 50, text: 4000 } as const;
/** Why a draft cannot go out yet, or null when it fits the hub's limits. */
export function answerLimit(draft: LiveDraft, text: string): string | null {
  let notes = 0;
  for (const per of Object.values(draft.per)) {
    notes += per.notes.length;
    if (per.notes.some(note => note.words.length > ANSWER_LIMITS.note)) return `A note is longer than ${ANSWER_LIMITS.note} characters. Shorten it before sending.`;
  }
  if (notes >= ANSWER_LIMITS.notes) return `At most ${ANSWER_LIMITS.notes} notes fit. Remove one to add or send another.`;
  if (text.length > ANSWER_LIMITS.text) return `The answer is longer than ${ANSWER_LIMITS.text} characters. Shorten it before sending.`;
  return null;
}
export const perOf = (draft: LiveDraft, entryId: string): PerPicture => draft.per[entryId] ?? { pick: null, words: "", notes: [] };
const changed = (draft: LiveDraft, entryId: string, patch: Partial<PerPicture>): LiveDraft => {
  const before = perOf(draft, entryId);
  const after = { ...before, ...patch };
  const per = { ...draft.per };
  if (!after.pick && !after.words.trim() && !after.notes.length) delete per[entryId];
  else per[entryId] = after;
  return { ...draft, per };
};
export const setPick = (draft: LiveDraft, entryId: string, pick: DraftPick) => changed(draft, entryId, { pick: draft.per[entryId]?.pick === pick ? null : pick });
export const setWords = (draft: LiveDraft, entryId: string, words: string) => changed(draft, entryId, { words });
export const addNote = (draft: LiveDraft, entryId: string, note: DraftNote) => changed(draft, entryId, { notes: [...perOf(draft, entryId).notes, note] });
export const setNote = (draft: LiveDraft, entryId: string, index: number, note: DraftNote) => {
  const notes = perOf(draft, entryId).notes.slice();
  notes[index] = note;
  return changed(draft, entryId, { notes });
};
export const dropNote = (draft: LiveDraft, entryId: string, index: number) => changed(draft, entryId, { notes: perOf(draft, entryId).notes.filter((_, i) => i !== index) });
export const setAll = (draft: LiveDraft, pick: DraftAll) => ({ ...draft, all: { ...draft.all, pick: draft.all.pick === pick ? null : pick } });
export const setAllWords = (draft: LiveDraft, words: string) => ({ ...draft, all: { ...draft.all, words } });
export const setAsk = (draft: LiveDraft, ask: string) => ({ ...draft, ask: draft.ask === ask ? null : ask });

/** Notes survive switching pictures and leaving the item: kept per item in localStorage. */
const keyOf = (project: string, id: string) => `trantor.live.answer.v1.${project}.${id}`;
export function loadDraft(project: string, id: string): LiveDraft {
  try {
    const raw = globalThis.localStorage?.getItem(keyOf(project, id));
    if (!raw) return emptyDraft();
    // SAFETY: the value is validated field by field on the next line before any use.
    const value = JSON.parse(raw) as LiveDraft;
    if (value?.v !== 1 || typeof value.per !== "object" || !value.per || typeof value.all !== "object" || !value.all) return emptyDraft();
    return { v: 1, per: value.per, all: { pick: value.all.pick ?? null, words: value.all.words ?? "" }, ask: value.ask ?? null };
  } catch {
    return emptyDraft();
  }
}
export function saveDraft(project: string, id: string, draft: LiveDraft) {
  try {
    const quiet = !draft.all.pick && !draft.all.words.trim() && !draft.ask && !Object.keys(draft.per).length;
    if (quiet) globalThis.localStorage?.removeItem(keyOf(project, id));
    else globalThis.localStorage?.setItem(keyOf(project, id), JSON.stringify(draft));
  } catch { /* Storage may be full or blocked; the draft just does not persist. */ }
}

/** "upper left", "middle right": thirds, named so a maker finds the spot. */
export function placeWords(x: number, y: number): string {
  const across = x < 1 / 3 ? "left" : x < 2 / 3 ? "center" : "right";
  const down = y < 1 / 3 ? "upper" : y < 2 / 3 ? "middle" : "lower";
  return across === "center" && down === "middle" ? "center" : `${down} ${across === "center" ? "center" : across}`;
}
const pct = (share: number) => `${Math.round(share * 100)} %`;
/** "upper left, 23 % / 41 %": the place in words and shares, the way the card's ruling names it. */
export function notePlace(note: DraftNote): string {
  const spot = `${placeWords(note.x, note.y)}, ${pct(note.x)} / ${pct(note.y)}`;
  return note.toX !== undefined && note.toY !== undefined ? `${spot}, arrow to ${pct(note.toX)} / ${pct(note.toY)}` : spot;
}
const mmss = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, "0")}`;

export type Composed = { text: string; summary: string; approval: boolean; notes: { entry: string; picture: number; note: DraftNote }[]; picture: { entry: string; picture: number; title: string; pick: "this" | "not" } | null; all: DraftAll; ask: string | null };
/** The message text: item title, picture number and title, the choice, each note with its place, the words. */
export function compose(item: LiveItem, ordered: LiveEntry[], draft: LiveDraft, filmDuration: (entry: LiveEntry) => number | undefined): Composed {
  const lines: string[] = [`About ${item.title}.`];
  let picture: Composed["picture"] = null, approval = false, noteCount = 0;
  const notes: Composed["notes"] = [];
  for (const [index, entry] of ordered.entries()) {
    const per = perOf(draft, entry.id);
    const number = index + 1;
    if (per.pick) {
      picture = { entry: entry.id, picture: number, title: entry.title, pick: per.pick };
      approval = approval || per.pick === "this";
      lines.push(`Picture ${number}, "${entry.title}": ${per.pick === "this" ? "this one" : "not this"}.`);
    }
    if (per.words.trim()) lines.push(`About picture ${number}, "${entry.title}": ${per.words.trim()}`);
    for (const note of per.notes) {
      noteCount++;
      const film = entry.type === "film" ? filmDuration(entry) : undefined;
      notes.push({ entry: entry.id, picture: number, note });
      lines.push(`Note ${noteCount} on picture ${number}${film !== undefined ? ` at ${mmss((note.t ?? 0) * film)}` : ""}: ${notePlace(note)}. ${note.words.trim() || "See the picture."}`);
    }
  }
  const all = draft.all.pick;
  if (all) {
    approval = approval || all === "all_good";
    lines.push(all === "all_good" ? `All ${ordered.length} pictures: all good.` : `All ${ordered.length} pictures: none of these.`);
  }
  if (draft.all.words.trim()) lines.push(`For all: ${draft.all.words.trim()}`);
  if (draft.ask) lines.push(`Choice: ${draft.ask}.`);
  const parts: string[] = [];
  if (picture) parts.push(`picture ${picture.picture} ${picture.pick === "this" ? "chosen" : "refused"}`);
  if (all) parts.push(all === "all_good" ? "all good" : "none of these");
  if (draft.ask) parts.push(`choice ${draft.ask}`);
  if (noteCount) parts.push(`${noteCount} ${noteCount === 1 ? "note" : "notes"}`);
  if (!parts.length && (draft.all.words.trim() || perWordsAny(draft))) parts.push("with your words");
  const summary = parts.length ? parts.join(", ") : "";
  return { text: lines.join("\n"), summary, approval, notes, picture, all, ask: draft.ask };
}
const perWordsAny = (draft: LiveDraft) => Object.values(draft.per).some(per => per.words.trim());

/** The stored answer the hub keeps, and the "What you sent" list reads back after a reload. */
export function storedOf(item: LiveItem, ordered: LiveEntry[], draft: LiveDraft, filmDuration: (entry: LiveEntry) => number | undefined): StoredLiveAnswer {
  const composed = compose(item, ordered, draft, filmDuration);
  return { text: composed.text, choice: composed.picture ? { picture: composed.picture.picture, pick: composed.picture.pick } : null,
    all: composed.all, ask: composed.ask,
    notes: composed.notes.map(({ entry, picture, note }) => {
      const kept: StoredLiveAnswer["notes"][number] = { entry, picture, words: note.words, x: note.x, y: note.y };
      if (note.toX !== undefined) kept.toX = note.toX;
      if (note.toY !== undefined) kept.toY = note.toY;
      if (note.t !== undefined) kept.t = note.t;
      return kept;
    }),
    by: "", at: Date.now() };
}
/** A draft back from what was stored, so the unsent state and the sent one read the same. */
export function draftOfStored(stored: StoredLiveAnswer, ordered: LiveEntry[]): LiveDraft {
  let draft = emptyDraft();
  if (stored.choice) {
    const entry = ordered[stored.choice.picture - 1];
    if (entry) draft = setPick(draft, entry.id, stored.choice.pick);
  }
  for (const note of stored.notes) {
    const kept: DraftNote = { x: note.x, y: note.y, words: note.words };
    if (note.toX !== undefined) kept.toX = note.toX;
    if (note.toY !== undefined) kept.toY = note.toY;
    if (note.t !== undefined) kept.t = note.t;
    draft = addNote(draft, note.entry, kept);
  }
  if (stored.all) draft = setAll(draft, stored.all);
  if (stored.ask) draft = setAsk(draft, stored.ask);
  return draft;
}
export const draftAny = (draft: LiveDraft) => Boolean(draft.ask) || Boolean(draft.all.pick) || Boolean(draft.all.words.trim()) ||
  Object.values(draft.per).some(per => Boolean(per.pick) || Boolean(per.words.trim()) || per.notes.length > 0);
