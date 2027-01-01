// @vitest-environment happy-dom
// #19542 — the new detail view: ten pictures all reachable with the newest open, the choice and the
// note arrive in the one message, the answer is stored and read back after a reload, and an older
// hub without the route still gets the message.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { createLiveApi } from "./api";
import { registerLiveSender } from "./actions";
import { LiveThing } from "./LiveThing";
import type { LiveEntry, LiveItem, StoredLiveAnswer } from "./model";
// SAFETY: React's test flag enables act checks in this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = (n: number): LiveEntry => ({ id: `e${n}`, type: "image", title: `Fold ${n}`, name: `f${n}.png`, mime: "image/png", size: 3, sha256: `sha${n}`, poster: null, at: n, madeAt: n, changed: "", role: "version", format: null });
const entries = Array.from({ length: 10 }, (_, i) => entry(i + 1));
const ask = { id: 88, to: "codex-40:alpha", text: "Which smile fold? Choose one.", choices: ["A", "B", "C"] };
const base = (extra: Partial<LiveItem> = {}): LiveItem => ({ id: "job", project: "alpha", title: "Smile fold", by: "codex-40:alpha", machine: "", place: "", kind: "media", state: "done", step: "", stepNumber: 0, stepTotal: 0, progress: null, startedAt: 1, updatedAt: 10, endedAt: 10, costText: "", leftText: "", note: "", problem: null, offers: [], savedIn: "", url: "", log: [], entries, rev: 1, seen: true, versions: [{ version: 1, madeAt: 10, changed: "Ten folds", entries }], parts: [], mark: "waits", current: null, ask, ...extra });
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASURORK5CYII=";
let host: HTMLDivElement, root: Root, sent: string[], posts: { path: string; body: unknown }[], answerStatus: number, item: LiveItem, mem: Map<string, string>, releaseSender: () => void;
const api = createLiveApi("http://hub.test", async args => {
  if (args.method === "POST") posts.push({ path: args.path, body: JSON.parse(args.body ?? "{}") });
  if (args.path.startsWith("/live/file")) return { status: 200, body: JSON.stringify({ data: PNG, offset: 0, size: 3, sha256: "x" }) };
  if (args.path === "/live/answer") {
    // SAFETY: the fixture transport answers /live/answer with the body the test itself posted.
    const posted = posts[posts.length - 1]?.body as { answer: StoredLiveAnswer };
    return answerStatus === 404 ? { status: 404, body: "" } : { status: 200, body: JSON.stringify({ item: { ...item, answer: posted.answer } }) };
  }
  return { status: 200, body: '{"ok":true}' };
});
const actions = { send: async (text: string) => { sent.push(text); }, draft: async () => {} };
const button = (name: string) => [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => (b.getAttribute("aria-label") ?? b.textContent!.trim()) === name);
const show = (extra: Partial<LiveItem> = {}) => act(async () => { item = base(extra); root.render(<LiveThing item={item} api={api} project="alpha" library reload={() => {}} widen={() => {}} actions={actions} back={() => {}} />) });
const pointer = (type: string, target: Element, x: number, y: number) => act(async () => { target.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y })); });
beforeEach(async () => {
  sent = []; posts = []; answerStatus = 200; mem = new Map();
  // Node 26's inert global localStorage shadows happy-dom's: the draft persistence pins a Map-backed stub.
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => void mem.set(k, v), removeItem: (k: string) => void mem.delete(k), clear: () => mem.clear(), key: () => null, length: 0 });
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  mockIPC(cmd => (cmd === "identity_name" ? "operator" : null), { shouldMockEvents: true });
  releaseSender = registerLiveSender("alpha", async text => { sent.push(text); });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await show();
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); releaseSender(); clearMocks(); vi.unstubAllGlobals(); });

it("ten pictures all show in the strip, newest first and open, arrows and keys walk them", async () => {
  expect(host.querySelectorAll(".live-strip-thumb")).toHaveLength(10);
  expect(host.querySelector(".live-strip-count")!.textContent).toContain("1 of 10");
  expect(host.querySelector('.live-strip-thumb button[aria-pressed="true"]')?.getAttribute("aria-label")).toBe("Picture 1: Fold 10");
  await act(async () => button("Next picture")?.click());
  expect(host.querySelector(".live-strip-count")!.textContent).toContain("2 of 10");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })));
  expect(host.querySelector(".live-strip-count")!.textContent).toContain("3 of 10");
  await act(async () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true })));
  expect(host.querySelector(".live-strip-count")!.textContent).toContain("2 of 10");
  // The ask's named choices are buttons at the top.
  for (const choice of ["A", "B", "C"]) expect(button(choice), choice).toBeDefined();
});

it("the choice and the note arrive in the one message, and the hub stores the answer", async () => {
  await act(async () => button("This one")?.click());
  // A click on the picture sets a note; words go in the bubble that opens.
  const layer = host.querySelector(".live-notes")!;
  await pointer("pointerdown", layer, 30, 30);
  await pointer("pointerup", layer, 30, 30);
  expect(host.querySelectorAll(".live-note-pin")).toHaveLength(1);
  const box = host.querySelector<HTMLTextAreaElement>("textarea[aria-label='Words for note 1']")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Pale circle in the hair."); box.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button("Done")?.click());
  await act(async () => button("B")?.click());
  const send = button("Send: picture 1 chosen, choice B, 1 note")!;
  await act(async () => send.click());
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("About Smile fold.");
  expect(sent[0]).toContain('Picture 1, "Fold 10": this one.');
  expect(sent[0]).toMatch(/Note 1 on picture 1: .+, \d+ % \/ \d+ %\. Pale circle in the hair\./);
  expect(sent[0]).toContain("Choice: B.");
  // SAFETY: the fixture transport records every POST body as parsed JSON before this read.
  const stored = posts.find(p => p.path === "/live/answer")?.body as { id: string; answer: StoredLiveAnswer };
  expect(stored.id).toBe("job");
  expect(stored.answer.choice).toEqual({ picture: 1, pick: "this" });
  expect(stored.answer.ask).toBe("B");
  expect(stored.answer.notes[0].words).toBe("Pale circle in the hair.");
  // The open ask on the card is answered with the same text.
  // SAFETY: the fixture transport records every POST body as parsed JSON before this read.
  const askReply = posts.find(p => p.path === "/send")?.body as { to: string; re: number; text: string };
  expect(askReply).toMatchObject({ to: "codex-40:alpha", re: 88 });
  expect(askReply.text).toBe(sent[0]);
  // The unsent draft is cleared once it went out.
  expect(mem.get("trantor.live.answer.v1.alpha.job")).toBeUndefined();
});

it("the stored answer is shown after sending, and still after a reload", async () => {
  const stored: StoredLiveAnswer = { text: "About Smile fold.\nPicture 2, \"Fold 9\": this one.", choice: { picture: 2, pick: "this" }, all: null, ask: null,
    notes: [{ entry: "e9", picture: 2, words: "Good depth.", x: 0.8, y: 0.3 }], by: "operator", at: Date.now() };
  await show({ answer: stored });
  expect(host.textContent).toContain("What you sent");
  expect(host.textContent).toContain("Picture 2, this one");
  expect(host.textContent).toContain("Good depth.");
  expect(host.querySelector(".live-ask-line")!.textContent).toContain("Sent.");
});

it("an older hub without /live/answer still gets the message", async () => {
  answerStatus = 404;
  await act(async () => button("None of these")?.click());
  await act(async () => button("Send: none of these")?.click());
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("All 10 pictures: none of these.");
  expect(posts.some(p => p.path === "/live/answer")).toBe(true);
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

it("a spot is a share of the picture itself: stored value and drawn place agree", async () => {
  await show();
  const box = host.querySelector<HTMLElement>(".live-notes-box")!;
  // The picture does not fill its row: grey edges stand left and right of it.
  box.style.setProperty("--live-ar", "2 / 1");
  // SAFETY: the stub fills every DOMRect field the note geometry reads.
  box.getBoundingClientRect = () => ({ left: 100, top: 60, width: 400, height: 200, right: 500, bottom: 260, x: 100, y: 60, toJSON: () => ({}) }) as DOMRect;
  const layer = host.querySelector(".live-notes")!;
  await pointer("pointerdown", layer, 100 + 0.25 * 400, 60 + 0.3 * 200);
  await pointer("pointerup", layer, 100 + 0.25 * 400, 60 + 0.3 * 200);
  const stored = JSON.parse(mem.get("trantor.live.answer.v1.alpha.job")!).per.e10.notes[0];
  expect(stored.x).toBeCloseTo(0.25);
  expect(stored.y).toBeCloseTo(0.3);
  const pin = host.querySelector<HTMLElement>(".live-note-pin")!;
  expect(pin.style.left).toBe("25%");
  expect(pin.style.top).toBe("30%");
});

it("the hub's note limits hold: 50 notes at most, 500 characters a note, and the field says so", async () => {
  await show();
  const layer = host.querySelector(".live-notes")!;
  for (let i = 0; i < 50; i++) {
    await pointer("pointerdown", layer, 10 + (i % 10) * 3, 10 + Math.floor(i / 10) * 3);
    await pointer("pointerup", layer, 10 + (i % 10) * 3, 10 + Math.floor(i / 10) * 3);
    await act(async () => button("Done")?.click());
  }
  expect(host.querySelectorAll(".live-note-pin")).toHaveLength(50);
  expect(host.textContent).toContain("At most 50 notes");
  // A further click adds nothing, and nothing can go out while the limit stands.
  await pointer("pointerdown", layer, 5, 5);
  await pointer("pointerup", layer, 5, 5);
  expect(host.querySelectorAll(".live-note-pin")).toHaveLength(50);
  const send = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent!.trim().startsWith("Send"));
  expect(send?.disabled).toBe(true);
  // The words fields stop at the hub's 500 characters for a note.
  expect(host.querySelector<HTMLTextAreaElement>('textarea[placeholder="Say why, if you like"]')!.maxLength).toBe(500);
});

it("nothing to decide says so, and notes alone can go out", async () => {
  await show({ mark: null, ask: null });
  expect(host.querySelector(".live-ask-line")!.textContent).toContain("Finished.");
  expect(host.querySelector(".live-ask-line")!.textContent).toContain("Nothing for you to decide.");
  const layer = host.querySelector(".live-notes")!;
  await pointer("pointerdown", layer, 30, 30);
  await pointer("pointerup", layer, 30, 30);
  const box = host.querySelector<HTMLTextAreaElement>("textarea")!;
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(box, "Just this spot."); box.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => button("Done")?.click());
  await act(async () => button("Send: 1 note")!.click());
  expect(sent[0]).toContain("Note 1 on picture 1:");
  // A sent answer leaves no unsent draft behind; the hub keeps it now.
  expect(mem.get("trantor.live.answer.v1.alpha.job")).toBeUndefined();
});
