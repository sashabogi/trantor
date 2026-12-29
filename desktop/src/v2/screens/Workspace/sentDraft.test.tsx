// @vitest-environment happy-dom
// #18935: a message that was sent came back in the box, also after a restart, and a paste seemed to fail.
// Only the Tauri bridge is faked: `disk` is config.json's composerDrafts map, with Rust's own
// hand-over of the project's row to the orchestrator's session.
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { composerDraftApi, draftSlots, flushSaves, scheduleSave, sentMessages, useChatInput, type ChatBinding, type SentMessage } from "../../../features/chat/composerDraft";
import { ComposerAdapter } from "./ComposerAdapter";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const binding: ChatBinding = {
  project: "demo", seat: "orchestrator", pane: "w1:p1", machine: "studio", worktree: "/projects/demo", sessionId: "first",
};
const SLOT = `session:${JSON.stringify(["demo", "studio", "orchestrator", "w1:p1", "first", "/projects/demo"])}`;
const WORDS = "a long dictated text";
const NOW = 1_800_000_000_000;

let host: HTMLDivElement;
let root: Root;
let disk: Map<string, string>;
let sends: string[];
/** What a read of a row waits for, or fails with, before the disk answers. */
let reading: (slot: string) => Promise<void> | null;

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); }, removeItem: (k: string) => { mem.delete(k); } });
  disk = new Map(); sends = []; reading = () => null;
  mockIPC((cmd, args) => {
    // SAFETY: the three commands read below all pass a plain object of strings.
    const a = (args ?? {}) as { project?: string; draft?: string; text?: string };
    const slot = String(a.project);
    if (cmd === "composer_draft_get") {
      const read = () => {
        const own = disk.get(slot);
        if (own || slot !== SLOT) return own ?? "null";
        const legacy = disk.get("demo");
        if (legacy) { disk.delete("demo"); disk.set(slot, legacy); }
        return legacy ?? "null";
      };
      const held = reading(slot);
      return held ? held.then(read) : read();
    }
    if (cmd === "composer_draft_set") {
      if (a.draft === "null") disk.delete(slot); else disk.set(slot, String(a.draft));
      return null;
    }
    if (cmd === "pane_send") { sends.push(String(a.text)); return { outcome: "sent", error: null }; }
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    return null;
  });
  draftSlots.reset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals();
});

function Face({ bound, sent }: { bound: boolean; sent: SentMessage[] }) {
  const ref = useRef<HTMLDivElement>(null);
  const target = bound ? "chat:1" : null;
  const input = useChatInput(bound ? binding : null, target, ref);
  return <div ref={ref} onFocusCapture={input?.focus}>
    <ComposerAdapter project="demo" target={target} live={bound} liveWhy="connecting" model="claude-opus-5-5" modelSource="reported"
      working={false} userTexts={[]} sentMessages={sent} context={{ tokens: null, window: 200000, frac: null }} fontStep="m"
      onFontStep={() => {}} onSent={() => {}} onLongRunChange={() => {}} onDispatch={() => {}} />
  </div>;
}
const none: SentMessage[] = [];
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const show = async (bound: boolean, sent = none) => {
  await act(async () => { root.render(<Face bound={bound} sent={sent} />); });
  await wait(0);
};
const box = () => {
  const el = host.querySelector("textarea");
  if (!el) throw new Error("missing composer");
  return el;
};
const put = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box(), text);
  box().dispatchEvent(new Event("input", { bubbles: true }));
});
const send = () => act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.click(); });
const restart = async (bound: boolean, sent = none) => {
  await act(async () => { root.unmount(); });
  await wait(1000);
  draftSlots.reset();
  root = createRoot(host);
  await show(bound, sent);
};

describe("words pasted while the chat reconnects", () => {
  it("stay in the box when the session is back, and do not return once sent", async () => {
    await show(true);
    await put("earlier"); await send();
    await show(false);
    await put(WORDS);
    await show(true);
    expect(box().value).toBe(WORDS);
    await send();
    expect(sends).toEqual(["earlier", WORDS]);
    expect(box().value).toBe("");
    await show(false);
    expect(box().value).toBe("");
    await restart(false);
    expect(box().value).toBe("");
    await show(true);
    expect(box().value).toBe("");
  });

  it("join a draft the session already has, once", async () => {
    await show(true);
    await put("half a thought");
    await show(false);
    await put(WORDS);
    await show(true);
    expect(box().value).toBe(`half a thought\n${WORDS}`);
    await show(false);
    await put(`half a thought\n${WORDS}`);
    await show(true);
    expect(box().value).toBe(`half a thought\n${WORDS}`);
  });

  it("the caret survives the reconnect, so the next paste lands in the box", async () => {
    await show(true);
    await act(async () => { box().focus(); });
    await show(false);
    expect(document.activeElement).toBe(box());
    await show(true);
    expect(document.activeElement).toBe(box());
  });

  it("a box without the caret does not take it", async () => {
    await show(true);
    await show(false);
    expect(document.activeElement).not.toBe(box());
  });
});

describe("words written at start, before the session's saved draft was read (#18935)", () => {
  const SAVED = "saved last night";
  const row = (text: string, at = NOW - 60_000) => JSON.stringify({ text, chips: [], at });
  // SAFETY: the app wrote this row from a draft, whose text is a string.
  const stored = (slot: string) => (JSON.parse(disk.get(slot) ?? "{}") as { text?: string }).text;
  const both = `${SAVED}\n${WORDS}`;

  it("join it, and stay joined after the next restart", async () => {
    disk.set(SLOT, row(SAVED));
    await show(false);
    await put(WORDS);
    await show(true);
    expect(box().value).toBe(both);
    await wait(1000);
    expect([...disk.keys()]).toEqual([SLOT]);
    expect(stored(SLOT)).toBe(both);
    await restart(true);
    expect(box().value).toBe(both);
  });

  it("stand once when they equal it", async () => {
    disk.set(SLOT, row(WORDS));
    await show(false);
    await put(WORDS);
    await show(true);
    expect(box().value).toBe(WORDS);
  });

  it.each(["demo", SLOT])("join it when the read of %s is slow and the person types on", async late => {
    disk.set(late, row(SAVED));
    let answer = () => {};
    reading = slot => slot === late ? new Promise(resolve => { answer = resolve; }) : null;
    await show(false);
    await put("a long");
    await show(true);
    expect(box().value).toBe("a long");
    await put(WORDS);
    await wait(3000);
    expect(stored(late)).toBe(SAVED);
    await act(async () => { answer(); });
    await wait(1000);
    expect(box().value).toBe(both);
    expect([...disk.keys()]).toEqual([SLOT]);
    expect(stored(SLOT)).toBe(both);
  });

  it("overwrite nothing while the read fails, survive a restart, and join once it works", async () => {
    disk.set(SLOT, row(SAVED));
    reading = slot => slot === SLOT ? Promise.reject(new Error("unreadable")) : null;
    await show(false);
    await put(WORDS);
    await show(true);
    await wait(10_000);
    expect(box().value).toBe(WORDS);
    expect(stored(SLOT)).toBe(SAVED);
    await restart(true);
    expect(box().value).toBe(WORDS);
    expect(stored(SLOT)).toBe(SAVED);
    reading = () => null;
    await wait(60_000);
    expect(box().value).toBe(both);
    expect(stored(SLOT)).toBe(both);
  });

  it("sent while the read is slow, they do not come back with it", async () => {
    disk.set(SLOT, row(SAVED));
    let answer = () => {};
    reading = slot => slot === SLOT ? new Promise(resolve => { answer = resolve; }) : null;
    await show(true);
    await put(WORDS);
    await send();
    expect(sends).toEqual([WORDS]);
    await act(async () => { answer(); });
    await wait(1000);
    expect(box().value).toBe(SAVED);
  });

  it("lose the saved part when the transcript shows it as sent, also after another restart", async () => {
    disk.set(SLOT, row(SAVED));
    await show(false);
    await put(WORDS);
    await show(true);
    await restart(true);
    expect(box().value).toBe(both);
    await show(true, [{ text: SAVED, at: NOW - 1000 }]);
    await wait(3000);
    expect(box().value).toBe(WORDS);
    expect(stored(SLOT)).toBe(WORDS);
  });

  it("end in the same text when the project's row is still on the disk and nothing is typed", async () => {
    disk.set("demo", row(WORDS));
    disk.set(SLOT, row(SAVED));
    await show(true);
    expect(box().value).toBe(both);
    await wait(1000);
    expect([...disk.keys()]).toEqual([SLOT]);
  });
});

describe("a draft the transcript shows as sent", () => {
  it("goes from the box and from the disk, also one saved before drafts had a time", async () => {
    disk.set("demo", JSON.stringify({ text: WORDS, chips: [] }));
    await show(true);
    expect(box().value).toBe(WORDS);
    await show(true, [{ text: `${WORDS}\n`, at: NOW - 60_000 }]);
    expect(box().value).toBe("");
    await wait(1000);
    expect([...disk.keys()]).toEqual([]);
    await restart(true);
    expect(box().value).toBe("");
  });

  it("goes when the row is newer than the words, after a short pause in typing", async () => {
    await show(true);
    await put(WORDS);
    await wait(100);
    await show(true, [{ text: WORDS, at: NOW + 50 }]);
    expect(box().value).toBe(WORDS);
    await wait(2000);
    expect(box().value).toBe("");
  });

  it("stays when it differs, or was written after that message", async () => {
    await show(true, [{ text: "yes", at: NOW - 1000 }]);
    await put("yes");
    await wait(5000);
    expect(box().value).toBe("yes");
    await put("yes please");
    await show(true, [{ text: "yes", at: NOW + 60_000 }]);
    await wait(5000);
    expect(box().value).toBe("yes please");
  });

  it("keeps its time over a restart", async () => {
    await show(true);
    await put("continue");
    await restart(true, [{ text: "continue", at: NOW - 1000 }]);
    await wait(5000);
    expect(box().value).toBe("continue");
  });
});

describe("a sent draft on the disk at start, in the order the app meets it", () => {
  const SENT = [{ text: WORDS, at: NOW - 60_000 }];
  const row = JSON.stringify({ text: WORDS, chips: [] });
  const gone = async () => {
    await wait(5000);
    expect(box().value).toBe("");
    expect([...disk.keys()]).toEqual([]);
  };

  it("goes when the chat knows the message before the draft is read", async () => {
    disk.set(SLOT, row);
    await show(true, SENT);
    await gone();
  });

  it("goes when the session is found later", async () => {
    disk.set(SLOT, row);
    await show(false);
    await wait(300);
    await show(true, SENT);
    await gone();
  });

  it("goes when the read is slow", async () => {
    disk.set(SLOT, row);
    let answer = () => {};
    reading = slot => slot === SLOT ? new Promise(resolve => { answer = resolve; }) : null;
    await show(true, SENT);
    await wait(500);
    await act(async () => { answer(); });
    await gone();
  });

  it("goes with its picture", async () => {
    const path = "/tmp/a.png";
    disk.set(SLOT, JSON.stringify({ text: WORDS, chips: [{ path, size: 1 }] }));
    await show(true, [{ text: `${path} ${WORDS}`, at: NOW - 60_000 }]);
    await gone();
  });

  it("stays, with its picture, when it was never sent", async () => {
    disk.set(SLOT, JSON.stringify({ text: WORDS, chips: [{ path: "/tmp/a.png", size: 1 }] }));
    await show(true, SENT.map(m => ({ ...m, text: "something else" })));
    await wait(5000);
    expect(box().value).toBe(WORDS);
    expect(disk.get(SLOT)).toContain("/tmp/a.png");
  });
});

it("reads the person's messages with their times from the transcript, queued ones too", () => {
  const said = (text: string, ts?: number) => ({ role: "user" as const, ts, blocks: [{ kind: "text" as const, text }] });
  expect(sentMessages([
    said("no time"), said("typed", 1), { ...said("in the queue", 2), queued: true }, { ...said("an answer", 3), role: "assistant" as const },
  ])).toEqual([{ text: "typed", at: 1 }, { text: "in the queue", at: 2 }]);
});

describe("saves against a slow backend", () => {
  type Call = { draft: string; answer: () => void; refuse: () => void };
  const slow = () => {
    const calls: Call[] = [];
    // SAFETY: only composer_draft_set runs through this fake, and its answer is never read.
    const invokeFn = ((_cmd: string, args: { draft: string }) => new Promise((resolve, reject) => {
      calls.push({ draft: args.draft, answer: () => resolve(null), refuse: () => reject(new Error("late")) });
    })) as never;
    return { calls, invokeFn };
  };
  const save = (text: string, invokeFn: never) => { scheduleSave({ project: "p", text, chips: [] }, invokeFn); flushSaves(invokeFn); };
  const copy = () => localStorage.getItem("trantor.draft.p");

  it.each(["answer", "refuse"] as const)("the last write wins when the first one is late (%s)", async how => {
    const { calls, invokeFn } = slow();
    save(WORDS, invokeFn);
    save("between", invokeFn);
    save("", invokeFn);
    expect(calls).toHaveLength(1);
    calls[0][how]();
    await wait(0);
    expect(calls.map(c => c.draft)).toEqual([expect.stringContaining(WORDS), "null"]);
    expect(copy()).toBe("null");
    calls[1].answer();
    await wait(0);
    expect(copy()).toBeNull();
  });

  it("a late answer for the same words does not drop the newer copy", async () => {
    const { calls, invokeFn } = slow();
    save("", invokeFn);
    save(WORDS, invokeFn);
    save("", invokeFn);
    calls[0].answer();
    await wait(0);
    expect(copy()).toBe("null");
    disk.set("p", JSON.stringify({ text: WORDS, chips: [] }));
    expect(await composerDraftApi.get("p")).toBeNull();
  });
});
