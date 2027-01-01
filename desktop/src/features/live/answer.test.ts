// #19542 — the composed answer: places in words, the message text, the draft that survives a reload.
import { afterEach, describe, expect, it, vi } from "vitest";
import { addNote, compose, draftAny, draftOfStored, emptyDraft, loadDraft, notePlace, placeWords, saveDraft, setAll, setAllWords, setAsk, setPick, setWords, storedOf } from "./answer";
import type { LiveItem } from "./model";

// SAFETY: the fixture literal spells out every required field of the LiveItem it stands for.
const item = { id: "job", project: "alpha", title: "Smile fold", by: "codex-40:alpha", machine: "", place: "", kind: "media", state: "done", step: "", stepNumber: 0, stepTotal: 0, progress: null, startedAt: 1, updatedAt: 2, endedAt: 2, costText: "", leftText: "", note: "", problem: null, offers: [], savedIn: "", url: "", log: [], entries: [], rev: 1 } as LiveItem;
// Newest first, the way the strip orders the shown version.
// SAFETY: the fixture literal spells out every entry field of the wire shape parseEntry validates.
const ordered = [
  { id: "e4", type: "image", title: "Fold C, full smile", at: 4, name: "c.png", mime: "image/png", size: 3, sha256: "c", poster: null, madeAt: 4, role: "version" },
  { id: "e3", type: "image", title: "Fold B", at: 3, name: "b.png", mime: "image/png", size: 3, sha256: "b", poster: null, madeAt: 3, role: "version" },
  { id: "e2", type: "image", title: "Fold A", at: 2, name: "a.png", mime: "image/png", size: 3, sha256: "a", poster: null, madeAt: 2, role: "version" },
  { id: "e1", type: "film", title: "The film", at: 1, name: "f.mp4", mime: "video/mp4", size: 3, sha256: "f", poster: null, madeAt: 1, role: "version" },
] as LiveItem["entries"];
const noFilm = () => undefined;

describe("places and lines", () => {
  it("names a spot in thirds and shares", () => {
    expect(placeWords(0.2, 0.1)).toBe("upper left");
    expect(placeWords(0.5, 0.5)).toBe("center");
    expect(placeWords(0.9, 0.8)).toBe("lower right");
    expect(notePlace({ x: 0.23, y: 0.41, words: "" })).toBe("middle left, 23 % / 41 %");
    expect(notePlace({ x: 0.23, y: 0.41, toX: 0.6, toY: 0.8, words: "" })).toBe("middle left, 23 % / 41 %, arrow to 60 % / 80 %");
    expect(notePlace({ x: 0.5, y: 0.4, t: 0.25, words: "" })).toBe("center, 50 % / 40 %");
  });
  it("composes one message with picture number and title, choice, notes and words", () => {
    let draft = emptyDraft();
    draft = setPick(draft, "e4", "this");
    draft = setWords(draft, "e4", "The deepest of the three.");
    draft = addNote(draft, "e4", { x: 0.23, y: 0.41, words: "Pale circle in the hair. Take it out." });
    draft = setAll(draft, "none");
    draft = setAllWords(draft, "Too deep in all of them.");
    draft = setAsk(draft, "C");
    const made = compose(item, ordered, draft, noFilm);
    expect(made.text).toBe([
      "About Smile fold.",
      'Picture 1, "Fold C, full smile": this one.',
      'About picture 1, "Fold C, full smile": The deepest of the three.',
      "Note 1 on picture 1: middle left, 23 % / 41 %. Pale circle in the hair. Take it out.",
      "All 4 pictures: none of these.",
      "For all: Too deep in all of them.",
      "Choice: C.",
    ].join("\n"));
    expect(made.summary).toBe("picture 1 chosen, none of these, choice C, 1 note");
    expect(made.approval).toBe(true);
  });
  it("a film's note carries its moment and picture counts stay per shown version", () => {
    let draft = emptyDraft();
    draft = addNote(draft, "e1", { x: 0.7, y: 0.5, t: 0.25, words: "Hair jumps here." });
    const made = compose(item, ordered, draft, entry => entry.id === "e1" ? 12 : undefined);
    expect(made.text).toContain("Note 1 on picture 4 at 0:03: middle right, 70 % / 50 %. Hair jumps here.");
    expect(made.approval).toBe(false);
    expect(made.summary).toBe("1 note");
  });
  it("stored answers round-trip back into a draft", () => {
    let draft = emptyDraft();
    draft = setPick(draft, "e4", "this");
    draft = addNote(draft, "e4", { x: 0.2, y: 0.3, toX: 0.4, toY: 0.5, words: "Softer" });
    draft = setAll(draft, "all_good");
    const stored = storedOf(item, ordered, draft, noFilm);
    const back = draftOfStored(stored, ordered);
    expect(back.all.pick).toBe("all_good");
    expect(back.per.e4?.pick).toBe("this");
    expect(back.per.e4?.notes[0]).toMatchObject({ x: 0.2, y: 0.3, toX: 0.4, toY: 0.5, words: "Softer" });
    expect(draftAny(back)).toBe(true);
    expect(draftAny(emptyDraft())).toBe(false);
  });
});
describe("the unsent draft", () => {
  afterEach(() => vi.unstubAllGlobals());
  it("survives switching pictures and leaving the item, and clears when quiet", () => {
    // Node 26's inert global localStorage shadows happy-dom's, so the draft tests pin a Map-backed stub.
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear(), key: () => null, length: 0 });
    let draft = emptyDraft();
    draft = setPick(draft, "e4", "this");
    draft = addNote(draft, "e4", { x: 0.5, y: 0.5, words: "kept" });
    saveDraft("alpha", "job", draft);
    expect(loadDraft("alpha", "job").per.e4?.notes[0]?.words).toBe("kept");
    expect(loadDraft("alpha", "other")).toEqual(emptyDraft());
    saveDraft("alpha", "job", emptyDraft());
    expect(mem.size).toBe(0);
    expect(loadDraft("alpha", "job")).toEqual(emptyDraft());
  });
});
