// @vitest-environment happy-dom
// #19157: the chat was empty without a word while its session went on in Terminal, and nothing said why.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { blankList } from "./blankChat";
import { Chat, type ChatDeps } from "./Chat";
import type { Turn } from "./streaming";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const turns: Turn[] = [{ role: "user", user_authored: true, blocks: [{ kind: "text", text: "check the build" }], ts: 1000 },
  { role: "assistant", blocks: [{ kind: "text", text: "It builds." }], ts: 2000 }];
const meta = { model: "", version: "", branch: "", context: { tokens: null, window: 0, frac: null } };

let host: HTMLDivElement, root: Root;
let reachable: boolean, generation: number, lines: string[], agent: string | null;
const handlers = new Map<string, (event: { payload: unknown }) => void>();

const answers = (cmd: string, args?: InvokeArgs) => {
  if (cmd === "app_log") {
    // SAFETY: Chat sends app_log with one line of text.
    const { line } = args as { line: string };
    lines.push(line);
    return null;
  }
  if (cmd === "chat_watch") {
    if (!reachable) throw "No verified live Chat session";
    return { current: turns.length, generation: ++generation, binding: { project: "p", machine: "mac", seat: "orchestrator", sessionId: "s1", pane: "surf1", worktree: "/projects/p" } };
  }
  if (cmd === "orchestrator_chat") {
    // SAFETY: Chat sends orchestrator_chat with the cursor it stands at.
    const { after } = args as { after: number };
    return JSON.stringify([turns.slice(after), [], turns.length, meta, []]);
  }
  if (cmd === "orchestrator_status") return "idle";
  if (cmd === "pane_agent") return agent;
  return cmd === "wake_in_progress" ? [] : null;
};
const makeDeps = (): ChatDeps => ({
  // SAFETY: the fake answers each command with that command's own shape.
  invoke: async <T,>(cmd: string, args?: InvokeArgs) => answers(cmd, args) as T,
  listen: async <T,>(event: string, cb: (ev: { payload: T }) => void) => {
    // SAFETY: the map erases the payload type; the test sends what Chat's own decode expects.
    handlers.set(event, cb as (ev: { payload: unknown }) => void);
    return () => {};
  },
  orchestratorOf: async () => ({ project: "p", agent: "orch", surface: "surf1", kind: "orch" }),
  answerAtSession: async () => {}, Composer: () => null, TerminalPane: () => null,
});

beforeEach(() => {
  reachable = true; generation = 0; lines = []; agent = "claude"; handlers.clear();
  mockIPC(cmd => cmd === "handoff_states" ? [] : null);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); });
const settle = (ms = 30) => act(async () => { await new Promise(done => setTimeout(done, ms)); });
const mount = async () => {
  const deps = makeDeps();
  await act(async () => { root.render(<Chat project="p" dock="pane" variant="v2" onDock={() => {}} onClose={() => {}} deps={deps} />); });
  await settle();
};
const word = () => host.querySelector('[data-testid="chat-unreached"]')?.textContent ?? "";
const unreached = () => lines.filter(line => line.startsWith("chat unreached"));

describe("a chat that cannot reach its session (#19157)", () => {
  it("says so in an empty chat, writes the reason once, and shows the messages when it gets through", async () => {
    reachable = false;
    await mount();
    expect(word()).toContain("can't reach its session");
    await settle(2_100);
    expect(unreached()).toEqual(["chat unreached p: seat=orchestrator pane=surf1 reason=No verified live Chat session"]);
    reachable = true;
    await settle(2_100);
    expect(word()).toBe("");
    expect(host.textContent).toContain("It builds.");
    expect(lines.some(line => line.startsWith("chat reached p again: session=s1"))).toBe(true);
  });

  it("keeps the messages it has and says that new ones do not come", async () => {
    await mount();
    expect(host.textContent).toContain("It builds.");
    expect(word()).toBe("");
    reachable = false;
    await act(async () => { handlers.get("chat-session-changed")?.({ payload: { project: "p", generation: 1, sessionId: "s1" } }); });
    await settle();
    expect(host.textContent).toContain("It builds.");
    expect(word()).toContain("New messages don't reach this chat");
    expect(unreached()).toHaveLength(1);
    // What was said meanwhile comes by itself: nobody clicks, and nothing is opened again.
    turns.push({ role: "assistant", blocks: [{ kind: "text", text: "Said while nobody could read it." }], ts: 3000 });
    await settle(2_100);
    expect(host.textContent).not.toContain("Said while nobody could read it.");
    reachable = true;
    await settle(2_100);
    expect(word()).toBe("");
    expect(host.textContent).toContain("Said while nobody could read it.");
    expect(host.textContent?.split("It builds.")).toHaveLength(2);
    turns.pop();
  });

  it("stands outside the scrolled messages, and stays through each new try", async () => {
    await mount();
    reachable = false;
    await act(async () => { handlers.get("chat-session-changed")?.({ payload: { project: "p", generation: 1, sessionId: "s1" } }); });
    await settle();
    const line = host.querySelector('[data-testid="chat-unreached"]');
    const scrolled = host.querySelector('[data-testid="transcript"]')?.parentElement;
    expect(line).not.toBeNull();
    expect(scrolled?.className).toContain("overflow-y-auto");
    expect(scrolled?.contains(line)).toBe(false);
    let gone = 0;
    const watch = new MutationObserver(() => { if (!word().includes("goes on in Terminal")) gone++; });
    watch.observe(host, { childList: true, subtree: true, characterData: true });
    await settle(2_300);
    watch.disconnect();
    expect(gone).toBe(0);
    expect(host.querySelector('[data-testid="chat-unreached"]')).toBe(line);
  });

  it("speaks of Terminal only while an agent runs there", async () => {
    reachable = false; agent = null;
    await mount();
    expect(word()).toContain("It keeps trying.");
    expect(word()).not.toContain("Terminal");
    agent = "claude";
    await settle(2_300);
    expect(word()).toContain("The session goes on in Terminal.");
  });
});

describe("messages that are there and not in view (#19157)", () => {
  // SAFETY: the code under test reads only these three numbers of a box.
  const box = (top: number, height: number) => ({ top, height, bottom: top + height }) as DOMRect;
  const list = (rows: DOMRect[], cards = box(0, 0), height = 500) => {
    const scroller = document.createElement("div");
    scroller.innerHTML = `<div data-testid="transcript"><div>${rows.map(() => "<p></p>").join("")}</div></div><div data-chat-cards></div>`;
    Object.defineProperties(scroller, { clientHeight: { value: height }, scrollHeight: { value: 9000 }, scrollTop: { value: 4000 } });
    scroller.getBoundingClientRect = () => box(100, height);
    scroller.querySelectorAll("p").forEach((row, i) => { row.getBoundingClientRect = () => rows[i]; });
    const under = scroller.querySelector("[data-chat-cards]");
    if (under) under.getBoundingClientRect = () => cards;
    return scroller;
  };
  it("names height, place, count and the rows around the gap", () => {
    expect(blankList(list([box(-900, 200), box(-600, 100), box(700, 50)]), 3))
      .toBe("turns=3 items=3 between=1..2 height=500 top=4000 scrollHeight=9000");
  });
  it("is quiet when a message or a question is in view, the chat is hidden, or there is nothing to show", () => {
    expect(blankList(list([box(-900, 200), box(200, 100)]), 2)).toBeNull();
    expect(blankList(list([box(-900, 200)], box(100, 500)), 1)).toBeNull();
    expect(blankList(list([box(-900, 200)], box(0, 0), 0), 1)).toBeNull();
    expect(blankList(list([]), 0)).toBeNull();
  });
});
