import { makeChip } from "../../../features/chat/attachments";
// @vitest-environment happy-dom
// #14022: the orchestrator composer's Mode menu reads the live mode off the pane and switches it through
// the native closed loop. Fakes sit only at the Tauri IPC boundary.
import { act, useRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit } from "@tauri-apps/api/event";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { InvokeArgs } from "@tauri-apps/api/core";
import type { AgentCliCompatibility } from "../../../shared/api/client";
import { ReviewDraftContext } from "./reviewDraft";
import { draftSlots, emptyDraft, useChatInput, type ChatBinding } from "../../../features/chat/composerDraft";
import { writeSavedPrompts, type SavedPrompt } from "../../../features/chat/savedPrompts";
import { runSavedPrompt } from "../../shell/savedPromptIntent";
import { ComposerAdapter } from "./ComposerAdapter";
import { TerminalPane } from "../../../features/workspace/TerminalPane";
import { makeTerminalDouble } from "../../../features/workspace/terminalDouble";
import { MODE_READ_RETRY_MS, MODE_READ_WINDOW_MS } from "./useAgentMode";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Answer = string | { mode: string; prompt_showing?: boolean; seen?: string[] } | Promise<never> | AgentCliCompatibility[] | null;
type Calls = Array<{ cmd: string; args?: InvokeArgs }>;
type Reply = (cmd: string, args?: InvokeArgs) => Answer | undefined;

let host: HTMLDivElement;
let root: Root;
let calls: Calls;
beforeEach(() => {
  const mem = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => mem.get(key) ?? null, setItem: (key: string, value: string) => mem.set(key, value), removeItem: (key: string) => mem.delete(key) });
  host = document.createElement("div"); document.body.append(host); root = createRoot(host); calls = []; draftSlots.reset(); writeSavedPrompts([]); });
afterEach(async () => { await act(async () => { root.unmount(); }); host.remove(); clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });

function ipc(reply: Reply) {
  mockIPC((cmd, args) => { calls.push({ cmd, args }); return reply(cmd, args) ?? (cmd === "autonomy_get" ? JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } }) : null); });
}
const claudeAt = (mode: string, onSet?: Reply): Reply => (cmd, args) => {
  if (cmd === "pane_mode_get") return { mode, prompt_showing: false };
  if (cmd === "pane_mode_set") return onSet?.(cmd, args);
  return null;
};

const props = (over: Partial<ComponentProps<typeof ComposerAdapter>> = {}): ComponentProps<typeof ComposerAdapter> => ({
  project: "trantor", target: "w4:p1", live: true, liveWhy: "", model: "claude-opus-5-5", modelSource: "reported",
  working: false, userTexts: [], context: { tokens: null, window: 200000, frac: null }, fontStep: "m",
  onFontStep: () => {}, onSent: () => {}, onLongRunChange: () => {}, onDispatch: () => {}, ...over,
});
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
async function mount(over?: Partial<ComponentProps<typeof ComposerAdapter>>) {
  await act(async () => { root.render(<ComposerAdapter {...props(over)} />); });
  await flush();
}
const chip = () => host.querySelector<HTMLButtonElement>('[data-group="agent"] button');
const rows = () => [...host.querySelectorAll<HTMLElement>('[role="menu"] [role="menuitemradio"]')];
const headings = () => [...host.querySelectorAll('[role="menu"] div')].map(d => d.textContent);
const open = () => act(async () => { chip()?.click(); });
const pick = (label: string) => act(async () => { rows().find(r => r.textContent?.startsWith(label))?.click(); });

function BoundComposer({ binding, target, suggestion, over }: { binding: ChatBinding; target: string; suggestion?: string; over?: Partial<ComponentProps<typeof ComposerAdapter>> }) {
  const root = useRef<HTMLDivElement>(null);
  const input = useChatInput(binding, target, root);
  return <div ref={root} onFocusCapture={input?.focus}>
    <ComposerAdapter {...props({ project: binding.project, target, suggestion, ...over })} />
  </div>;
}

const binding: ChatBinding = {
  project: "demo", seat: "orchestrator", pane: "w1:p1", machine: "studio", worktree: "/projects/demo", sessionId: "first",
};

describe("bound session controller", () => {
  it("accepts only the focused face and waits for the outgoing paste receipt before pane_send", async () => {
    const terminal = makeTerminalDouble({ surface: binding.pane, sub: 45 });
    let finish!: (chunks: string) => void;
    const held = new Promise<string>(resolve => { finish = resolve; });
    const write = terminal.deps.termWrite;
    terminal.deps.termWrite = (sub, data) => { void write(sub, data); return held; };
    ipc(claudeAt("default"));
    const show = (suggestion?: string) => act(async () => root.render(<>
      <TerminalPane project={binding.project} agent={binding.seat} deps={terminal.deps} />
      <BoundComposer binding={binding} target="chat:10" suggestion={suggestion} />
    </>));
    await show();
    terminal.emitData("x");
    expect(terminal.written).toEqual([]);
    await act(async () => { host.querySelector("[data-pane]")?.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    terminal.emitData("session paste");
    await show("inactive suggestion");
    await act(async () => host.querySelector("textarea")?.focus());
    expect(terminal.written).toEqual([{ sub: 45, data: "\x1b[200~session paste\x1b[201~" }]);
    await show("chat prompt");
    terminal.emitData("y");
    expect(calls.filter(c => c.cmd === "pane_send")).toEqual([]);
    await act(async () => finish("1"));
    expect(calls.filter(c => c.cmd === "pane_send").map(c => c.args)).toEqual([{ target: "chat:10", text: "chat prompt" }]);
    expect(terminal.written).toHaveLength(1);
    expect(terminal.attached).toEqual([binding.pane]);
  });

  it("keeps one live terminal when Chat hands off to a new session in the same pane", async () => {
    const terminal = makeTerminalDouble({ surface: binding.pane });
    ipc(claudeAt("default"));
    const show = (sessionId: string, target: string) => act(async () => root.render(<>
      <TerminalPane project={binding.project} agent={binding.seat} deps={terminal.deps} />
      <BoundComposer binding={{ ...binding, sessionId }} target={target} />
    </>));
    await show("predecessor", "chat:1");
    terminal.emitBytes([65]);
    await show("successor", "chat:2");
    terminal.emitBytes([66]);
    expect(terminal.attached).toEqual([binding.pane]);
    expect(terminal.detached).toEqual([]);
    expect(terminal.writes).toEqual([new Uint8Array([65]), new Uint8Array([66])]);
  });

  it("refuses a stale subscription and keeps the old draft out of a same-pane handoff", async () => {
    const terminal = makeTerminalDouble({ surface: "old-pane" });
    ipc(claudeAt("default"));
    const show = (session: ChatBinding, target: string) => act(async () => root.render(<>
      <TerminalPane project={binding.project} agent={binding.seat} deps={terminal.deps} />
      <BoundComposer binding={session} target={target} />
    </>));
    await show(binding, "chat:1");
    await act(async () => { host.querySelector("[data-pane]")?.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    terminal.emitData("x");
    expect(terminal.written).toEqual([]);
    const box = host.querySelector("textarea");
    if (!box) throw new Error("missing composer");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "unfinished");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await show({ ...binding, sessionId: "successor" }, "chat:2");
    expect(host.querySelector("textarea")?.value).toBe("");
    await show(binding, "chat:3");
    expect(host.querySelector("textarea")?.value).toBe("unfinished");
    expect(calls.filter(c => c.cmd === "pane_send")).toEqual([]);
  });
});

describe("session input isolation", () => {
  it("does not replay a pending suggestion on a different project after a timeout", async () => {
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "pane_send") return { outcome: "sent", error: "timed out" };
      return null;
    });
    await mount({ project: "first", target: "pane-a", suggestion: "only once" });
    await mount({ project: "second", target: "pane-b", suggestion: "only once" });
    expect(calls.filter(c => c.cmd === "pane_send").map(c => c.args)).toEqual([{ target: "pane-a", text: "only once" }]);
  });

  it("never includes an image still being pasted in the previous project in a new prompt", async () => {
    let saved!: (path: string) => void;
    const pending = new Promise<string>(resolve => { saved = resolve; });
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "save_pasted_image") return pending;
      if (cmd === "pane_send") return { outcome: "delivered" };
      return null;
    });
    await mount({ project: "first", target: "pane-a" });
    const file = new File([new Uint8Array([137, 80, 78, 71])], "clip.png", { type: "image/png" });
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: { items: [{ kind: "file", type: file.type, getAsFile: () => file }] } });
    await act(async () => { host.querySelector("textarea")?.dispatchEvent(event); });
    expect(calls.filter(c => c.cmd === "save_pasted_image")).toHaveLength(1);
    await mount({ project: "second", target: "pane-b" });
    await act(async () => saved("/tmp/first.png"));
    const box = host.querySelector("textarea");
    if (!box) throw new Error("missing composer");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "for b");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.click());
    expect(calls.filter(c => c.cmd === "pane_send").map(c => c.args)).toEqual([{ target: "pane-b", text: "for b" }]);
  });

  it("drains a paste to its original subscription before Chat can send, even across a project switch", async () => {
    vi.useFakeTimers();
    const a = makeTerminalDouble({ sub: 7, surface: "pane-a" });
    const b = makeTerminalDouble({ sub: 8, surface: "pane-b" });
    const order: string[] = [];
    const write = a.deps.termWrite;
    a.deps.termWrite = (sub, data) => {
      order.push("terminal");
      return write(sub, data);
    };
    ipc(cmd => { if (cmd === "pane_send") order.push("chat"); return null; });
    const show = async (project: string, interactive: boolean) => {
      const first = project === "a";
      await act(async () => root.render(<>
        <TerminalPane project={project} agent="orchestrator" interactive={interactive} deps={first ? a.deps : b.deps} />
        {!interactive && <ComposerAdapter {...props({ project, target: "pane-a", suggestion: "follow up" })} />}
      </>));
    };
    await show("a", true);
    a.emitData("only ");
    a.emitData("for a");
    await show("a", false);
    a.emitData("hidden");
    await show("b", true);
    await act(async () => { await vi.advanceTimersByTimeAsync(60); });
    expect(order).toEqual(["terminal", "chat"]);
    expect(a.written).toEqual([{ sub: 7, data: "\x1b[200~only for a\x1b[201~" }]);
    expect(b.attached).toEqual(["pane-b"]);
    expect(b.written).toEqual([]);
    expect(calls.filter(c => c.cmd === "pane_send").map(c => c.args)).toEqual([{ target: "pane-a", text: "follow up" }]);
  });
});

describe("ComposerAdapter mode menu", () => {
  it("floats the composer without a separator and follows Chat's working state", async () => {
    ipc(claudeAt("default"));
    await mount({ working: true });
    expect(host.querySelector(".v2-composer-float")?.className).not.toContain("border-t");
    expect(host.querySelector(".v2-composer-float .v2-sweep")).not.toBeNull();
    await mount({ working: false });
    expect(host.querySelector(".v2-sweep")).toBeNull();
  });

  it("sends a clicked suggestion pill through pane_send once and tells Chat it was handled", async () => {
    ipc(claudeAt("default"));
    const handled: string[] = [];
    await mount({ suggestion: "yes", onSuggestionHandled: () => { handled.push("handled"); } });
    const sends = calls.filter(c => c.cmd === "pane_send");
    expect(sends.map(c => c.args)).toEqual([{ target: "w4:p1", text: "yes" }]);
    expect(handled).toEqual(["handled"]);
  });

  it("does not send a suggestion when there is no live pane", async () => {
    ipc(claudeAt("default"));
    const handled: string[] = [];
    await mount({ suggestion: "yes", live: false, liveWhy: "not hosted", onSuggestionHandled: () => { handled.push("handled"); } });
    expect(calls.some(c => c.cmd === "pane_send")).toBe(false);
    expect(handled).toEqual([]);
  });

  it("rereads live mode and permissions after a phone control for this project", async () => {
    let changed = false;
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "pane_mode_get") return { mode: changed ? "auto" : "default", prompt_showing: false };
      if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: changed ? "bypass" : "prompt", baton: changed ? "auto" : "ask" } });
      return null;
    }, { shouldMockEvents: true });
    await mount();
    changed = true;
    await act(async () => { await emit("session-controls-changed", "another-project"); });
    expect(chip()?.getAttribute("aria-label")).toContain("Ask first");
    await act(async () => { await emit("session-controls-changed", "trantor"); });
    await flush();
    expect(chip()?.getAttribute("aria-label")).toContain("mode: Auto");
    expect(chip()?.getAttribute("aria-label")).toContain("permission: Full auto");
    expect(calls.some(c => c.cmd === "pane_mode_set")).toBe(false);
  });

  it("shows the read mode and offers only the modes every session has, above the relabelled launch section", async () => {
    ipc(claudeAt("default"));
    await mount();
    expect(chip()?.getAttribute("aria-label")).toBe("orchestrator, mode: Ask first, permission: Ask before acting");
    const readsBeforeOpen = calls.filter(c => c.cmd === "pane_mode_get").length;
    await open();
    expect(calls.filter(c => c.cmd === "pane_mode_get").length).toBe(readsBeforeOpen + 1);
    expect(rows().map(r => r.querySelector("span span")?.textContent)).toEqual(
      ["Agent", "Agent, accept edits", "Plan", "Ask before acting", "Act without asking", "Full auto"]);
    expect(headings()).toContain("Project permissions");
    expect(calls.filter(c => c.cmd === "pane_mode_get")[0]?.args).toEqual({ target: "w4:p1" });
  });

  it("switches through pane_mode_set once and then offers the modes the cycle showed", async () => {
    ipc(claudeAt("plan", () => ({ mode: "default", seen: ["plan", "auto", "default"] })));
    await mount();
    expect(chip()?.getAttribute("aria-label")).toContain("Plan");
    await open();
    await pick("Agent");
    await flush();
    expect(calls.filter(c => c.cmd === "pane_mode_set").map(c => c.args)).toEqual([{ target: "w4:p1", mode: "default" }]);
    expect(chip()?.textContent).toContain("Ask first");
    await open();
    expect(rows().map(r => r.querySelector("span span")?.textContent)).toContain("Auto");
    expect(rows().map(r => r.querySelector("span span")?.textContent)).not.toContain("Bypass permissions");
  });

  it("puts a refused switch in the status line", async () => {
    ipc(claudeAt("default", () => Promise.reject("A prompt is waiting in the pane; answer it first. Nothing was pressed.")));
    await mount();
    await open();
    await pick("Plan");
    await flush();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(
      "Mode not changed: A prompt is waiting in the pane; answer it first. Nothing was pressed.");
  });

  it("says Reading mode while the pane is still booting", async () => {
    ipc(claudeAt("unknown"));
    await mount();
    expect(chip()?.getAttribute("aria-label")).toContain("Reading mode…");
    expect(chip()?.getAttribute("aria-label")).not.toContain("Mode unknown");
  });

  it("re-reads every two seconds and stops as soon as a mode arrives, without pressing a key", async () => {
    vi.useFakeTimers();
    let reads = 0;
    ipc(cmd => {
      if (cmd === "pane_mode_get") {
        reads += 1;
        return { mode: reads < 3 ? "unknown" : "plan", prompt_showing: false };
      }
      return null;
    });
    await mount();
    const bootReads = reads;
    expect(chip()?.getAttribute("aria-label")).toContain("Reading mode…");
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_READ_RETRY_MS); });
    await flush();
    expect(reads).toBe(bootReads + 1);
    expect(chip()?.getAttribute("aria-label")).toContain("Plan");
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_READ_WINDOW_MS); });
    expect(reads).toBe(bootReads + 1);
    expect(calls.filter(c => c.cmd === "pane_mode_set")).toEqual([]);
  });

  it("renders no Mode section for a pane that is not Claude Code, or with no pane", async () => {
    ipc(cmd => cmd === "pane_mode_get" ? Promise.reject("not a Claude Code pane") : null);
    await mount();
    expect(chip()?.getAttribute("aria-label")).toBe("orchestrator, permission: Ask before acting");
    await act(async () => { root.render(<ComposerAdapter {...props({ target: null })} />); });
    await flush();
    await open();
    expect(headings()).not.toContain("Mode");
  });
});

describe("saved prompts", () => {
  const prompt: SavedPrompt = { id: "review", name: "Review diff", text: "Review the current diff." };

  it("runs a saved prompt from the composer menu through pane_send", async () => {
    ipc(claudeAt("default"));
    writeSavedPrompts([prompt]);
    await mount();
    await act(async () => { host.querySelector<HTMLButtonElement>('button[aria-label="Run a saved prompt"]')?.click(); });
    const item = [...host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(row => row.textContent?.includes(prompt.name));
    await act(async () => { item?.click(); });
    expect(calls.filter(call => call.cmd === "pane_send").map(call => call.args)).toEqual([{ target: "w4:p1", text: prompt.text }]);
  });

  it("runs a prompt requested by Cmd-J through the same composer send path", async () => {
    ipc(claudeAt("default"));
    runSavedPrompt("trantor", prompt);
    await mount();
    expect(calls.filter(call => call.cmd === "pane_send").map(call => call.args)).toEqual([{ target: "w4:p1", text: prompt.text }]);
  });
});

// #14487: while the orchestrator's turn runs, the one action is Stop — Escape to the pane over
// the classic pane_keys command, with the classic slot rule (words queue instead of stopping).
describe("ComposerAdapter stop slot", () => {
  const keys = () => calls.filter(c => c.cmd === "pane_keys");
  const escape = (ta: Element | null) =>
    act(async () => { ta?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });

  it("turns Send into Stop while the turn runs, sends Escape to the pane, and returns to Send when idle", async () => {
    ipc(claudeAt("default"));
    await mount({ working: true });
    const stop = host.querySelector<HTMLButtonElement>('button[aria-label="Stop"]');
    expect(stop).not.toBeNull();
    expect(host.querySelector('button[aria-label="Send"]')).toBeNull();
    await act(async () => { stop?.click(); });
    expect(keys()).toEqual([{ cmd: "pane_keys", args: { target: "w4:p1", keys: "Escape" } }]);
    await mount({ working: false });
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Send"]')).not.toBeNull();
    expect(keys()).toHaveLength(1);
  });

  it("stops the turn on Esc in the composer, but not once words queue a message", async () => {
    ipc(claudeAt("default"));
    await mount({ working: true });
    const ta = host.querySelector("textarea");
    if (!ta) throw new Error("no textarea");
    await escape(ta);
    expect(keys().map(c => c.args)).toEqual([{ target: "w4:p1", keys: "Escape" }]);
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => { setter?.call(ta, "hold on"); ta.dispatchEvent(new Event("input", { bubbles: true })); });
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Send"]')).not.toBeNull();
    await escape(ta);
    expect(keys()).toHaveLength(1);
  });

  it("offers no Stop without a pane to interrupt", async () => {
    ipc(claudeAt("default"));
    await mount({ working: true, target: null });
    expect(host.querySelector('button[aria-label="Stop"]')).toBeNull();
    expect(host.querySelector('button[aria-label="Send"]')).not.toBeNull();
    expect(keys()).toEqual([]);
  });
});

// #14488: words and chips persist per project through the classic composerDraft machinery —
// memory slots for a project switch, composer_draft_get/set for a restart, debounced writes.
describe("ComposerAdapter chat draft", () => {
  const DRAFT_DELAY_MS = 400;
  const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const settle = () => act(async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); });

  /** The draft commands over a caller-held disk map; pane_mode_get and pane_send answer too. */
  function draftIpc(disk: Map<string, string>): void {
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      // SAFETY: mockIPC types args as unknown; the draft commands are invoked with an object of named args.
      const named = (args ?? {}) as { project?: string; draft?: string };
      if (cmd === "pane_mode_get") return { mode: "default", prompt_showing: false };
      if (cmd === "pane_send") return { outcome: "delivered", error: null };
      if (cmd === "composer_draft_get") return disk.get(named.project ?? "") ?? null;
      if (cmd === "composer_draft_set") { disk.set(named.project ?? "", named.draft ?? ""); return null; }
      return null;
    });
  }

  const typeInto = (ta: HTMLTextAreaElement | null, text: string) => {
    if (!ta) throw new Error("no textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    act(() => { setter?.call(ta, text); ta.dispatchEvent(new Event("input", { bubbles: true })); });
  };
  /** A fresh adapter root on the document — the mount/unmount pair a restart or a remount needs,
   *  without touching the shared root this file's teardown owns. */
  const mountHere = async () => {
    const el = document.createElement("div");
    document.body.append(el);
    const here = createRoot(el);
    await act(async () => { here.render(<ComposerAdapter {...props()} />); });
    await settle();
    return { el, root: here };
  };

  it("writes the words to the project's draft, debounced, and flushes what is pending on unmount", async () => {
    vi.useFakeTimers();
    const disk = new Map<string, string>();
    draftIpc(disk);
    const { el, root: localRoot } = await mountHere();
    typeInto(el.querySelector("textarea"), "finish the ring");
    await advance(DRAFT_DELAY_MS - 1);
    expect(disk.get("trantor")).toBeUndefined();
    await advance(1);
    expect(JSON.parse(disk.get("trantor") ?? "null")).toMatchObject({ text: "finish the ring", chips: [] });
    typeInto(el.querySelector("textarea"), "finish the ring today");
    await act(async () => { localRoot.unmount(); });
    expect(JSON.parse(disk.get("trantor") ?? "null")).toMatchObject({ text: "finish the ring today", chips: [] });
    el.remove();
  });

  it("restores the draft the last exit persisted, words and chips together", async () => {
    draftIpc(new Map([["trantor", JSON.stringify({ text: "finish the ring", chips: [{ path: "/tmp/one.png", size: 2048 }] })]]));
    await mount();
    await settle();
    expect(host.querySelector("textarea")?.value).toBe("finish the ring");
    expect(host.querySelectorAll("[data-chip]")).toHaveLength(1);
    expect(calls.filter(c => c.cmd === "composer_draft_get").map(c => c.args)).toEqual([{ project: "trantor" }]);
  });

  it("a delivered send clears the draft, and a restart reads back nothing to resurrect", async () => {
    vi.useFakeTimers();
    const disk = new Map<string, string>();
    draftIpc(disk);
    const first = await mountHere();
    typeInto(first.el.querySelector("textarea"), "off it goes");
    await advance(DRAFT_DELAY_MS);
    expect(JSON.parse(disk.get("trantor") ?? "null")).toMatchObject({ text: "off it goes", chips: [] });
    await act(async () => { first.el.querySelector<HTMLButtonElement>('button[aria-label="Send"]')?.click(); });
    await advance(DRAFT_DELAY_MS);
    expect(disk.get("trantor")).toBe("null");
    await act(async () => { first.root.unmount(); });
    first.el.remove();
    // Restart: fresh slots, the disk holds the emptied draft — the box comes back empty.
    draftSlots.reset();
    const second = await mountHere();
    expect(second.el.querySelector("textarea")?.value).toBe("");
    await act(async () => { second.root.unmount(); });
    second.el.remove();
  });

  it("swaps the draft with the project: each project's composer shows its own words", async () => {
    draftIpc(new Map());
    await mount();
    typeInto(host.querySelector("textarea"), "for trantor");
    await mount({ project: "other" });
    expect(host.querySelector("textarea")?.value).toBe("");
    typeInto(host.querySelector("textarea"), "for other");
    await mount({ project: "trantor" });
    expect(host.querySelector("textarea")?.value).toBe("for trantor");
    await mount({ project: "other" });
    expect(host.querySelector("textarea")?.value).toBe("for other");
  });
});

// #14030: the Mode menu consults the Rust-owned table. Below the feature's verified range the
// section shows one disabled row and never presses a key; above it the closed-loop read stays the
// guard and an unreadable mode line is explained instead of a bare "Mode unknown".
describe("ComposerAdapter Mode menu × the version table", () => {
  const compat = (installed: string): AgentCliCompatibility => ({
    cli: "claude", label: "Claude Code", installed, state: "ok", minimum: "2.1.215", verifiedUpTo: "2.1.331",
    reason: null, updateCommand: "claude update",
    features: [{ name: "Mode menu", verifiedFrom: "2.1.326", verifiedTo: "2.1.331", why: "reads the mode line", inRange: installed === "2.1.331" }],
  });

  it("below the verified range: one disabled row, and never a key pressed", async () => {
    ipc((cmd, args) => {
      if (cmd === "agent_cli_compatibility") return [compat("2.1.100")];
      if (cmd === "pane_mode_get") return { mode: "default", prompt_showing: false };
      if (cmd === "pane_mode_set") {
        // SAFETY: this mock is the only writer of the args — it echoes the mode this test passed.
        return { mode: (args as { mode?: string }).mode ?? "", seen: [] };
      }
      return null;
    });
    await mount();
    await open();
    const modeRows = rows().filter(r => /Mode switching needs/.test(r.textContent ?? ""));
    expect(modeRows).toHaveLength(1);
    expect(modeRows[0]?.textContent).toContain("Mode switching needs Claude Code 2.1.326 or newer");
    expect(modeRows[0]?.textContent).toContain("you have 2.1.100");
    // The plain mode rows are gone: the section is the honest unavailable state, nothing to pick.
    expect(rows().map(r => r.querySelector("span span")?.textContent)).not.toContain("Agent");
    await act(async () => { modeRows[0]?.click(); });
    await flush();
    // No key is ever pressed below the verified range — not even a stray pane_mode_set.
    expect(calls.filter(c => c.cmd === "pane_mode_set")).toEqual([]);
    expect(chip()?.getAttribute("aria-label")).toContain("Mode unknown");
  });

  it("inside the verified range: no change — the closed loop reads and switches as before", async () => {
    ipc(cmd => {
      if (cmd === "agent_cli_compatibility") return [compat("2.1.331")];
      if (cmd === "pane_mode_get") return { mode: "plan", prompt_showing: false };
      if (cmd === "pane_mode_set") return { mode: "default", seen: ["plan", "default"] };
      return null;
    });
    await mount();
    expect(chip()?.getAttribute("aria-label")).toContain("Plan");
    await open();
    expect(rows().map(r => r.querySelector("span span")?.textContent)).toContain("Agent");
    await pick("Agent");
    await flush();
    expect(calls.filter(c => c.cmd === "pane_mode_set").map(c => c.args)).toEqual([{ target: "w4:p1", mode: "default" }]);
  });

  it("above the verified range: retries stop at one minute before the version is blamed", async () => {
    vi.useFakeTimers();
    ipc(cmd => {
      if (cmd === "agent_cli_compatibility") return [compat("2.1.400")];
      if (cmd === "pane_mode_get") return { mode: "unknown", prompt_showing: false };
      return null;
    });
    await mount();
    const bootReads = calls.filter(c => c.cmd === "pane_mode_get").length;
    expect(chip()?.getAttribute("aria-label")).toContain("Reading mode…");
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_READ_WINDOW_MS); });
    await flush();
    expect(calls.filter(c => c.cmd === "pane_mode_get").length).toBe(bootReads + MODE_READ_WINDOW_MS / MODE_READ_RETRY_MS);
    expect(chip()?.getAttribute("aria-label")).toContain("Mode unknown");
    // #15039: no standing banner above the composer; the explanation lives on the chip's tooltip.
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(chip()?.getAttribute("title")).toContain(
      "Claude Code 2.1.400 is newer than the version mode switching was checked on (2.1.331), and its mode line could not be read.");
    await act(async () => { await vi.advanceTimersByTimeAsync(MODE_READ_WINDOW_MS); });
    expect(calls.filter(c => c.cmd === "pane_mode_get").length).toBe(bootReads + MODE_READ_WINDOW_MS / MODE_READ_RETRY_MS);
    expect(calls.filter(c => c.cmd === "pane_mode_set")).toEqual([]);
  });
});

it.each(["Tab", "Enter"])("searches project files and attaches the path with %s (#14495)", async key => {
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "search_files") return JSON.stringify(["/repo/src/example.ts"]);
    if (cmd === "pane_mode_get") return { mode: "default", prompt_showing: false };
    if (cmd === "pane_send") return { outcome: "delivered" };
    return null;
  });
  await mount();
  const ta = host.querySelector("textarea");
  if (!ta) throw new Error("no textarea");
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(ta, "Read @example");
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await flush();
  expect(calls.find(c => c.cmd === "search_files")?.args).toEqual({ project: "trantor", query: "example", seat: null });
  await act(async () => { ta.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
  expect(ta.value).toBe("Read ");
  expect(host.querySelector("[data-chip]")?.getAttribute("title")).toBe("/repo/src/example.ts");
  expect(calls.filter(c => c.cmd === "pane_send")).toHaveLength(0);
  await act(async () => { host.querySelector<HTMLButtonElement>('[aria-label="Send"]')?.click(); });
  expect(calls.filter(c => c.cmd === "pane_send").map(c => c.args)).toEqual([
    { target: "w4:p1", text: "/repo/src/example.ts Read" },
  ]);
});


describe("worktree review draft", () => {
  it("adds a design screenshot chip and words without sending", async () => {
    ipc(claudeAt("default"));
    const request = { project: "trantor", text: "Make the heading smaller", chips: [makeChip("design", "/tmp/shot.png", null)] };
    await act(async () => root.render(<ReviewDraftContext.Provider value={request}><ComposerAdapter {...props()} /></ReviewDraftContext.Provider>));
    expect(host.querySelector("textarea")?.value).toBe(request.text);
    expect(host.querySelector('[data-chip]')?.getAttribute("title")).toBe("/tmp/shot.png");
    expect(calls.some(c => c.cmd === "pane_send")).toBe(false);
  });
  it("prefills and focuses the orchestrator without sending, preserving existing words", async () => {
    ipc(claudeAt("default"));
    draftSlots.put({ ...emptyDraft("trantor"), text: "An existing question" });
    const request = { project: "trantor", text: "About agent abcdef1's worktree (2 files): " };
    await act(async () => root.render(<ReviewDraftContext.Provider value={request}><ComposerAdapter {...props()} /></ReviewDraftContext.Provider>));
    const box = host.querySelector("textarea");
    expect(box?.value).toBe(request.text + "\nAn existing question");
    expect(document.activeElement).toBe(box);
    expect(box?.selectionStart).toBe(request.text.length);
    expect(box?.selectionEnd).toBe(request.text.length);
    expect(calls.some(c => c.cmd === "pane_send")).toBe(false);
    await act(async () => root.render(<ReviewDraftContext.Provider value={request}><ComposerAdapter {...props({ working: true })} /></ReviewDraftContext.Provider>));
    expect(box?.value).toBe(request.text + "\nAn existing question");
  });
});

describe("project permission chip (#14563)", () => {
  it("reapplies saved Full auto to a manual session and shows the confirmed mode", async () => {
    ipc(cmd => {
      if (cmd === "autonomy_get" || cmd === "autonomy_set") return JSON.stringify({ resolved: { harness: "bypass", baton: "auto" } });
      return claudeAt("default", () => ({ mode: "auto", seen: ["default", "auto"] }))(cmd);
    });
    await mount();
    expect(chip()?.textContent).toContain("Ask first");
    await open();
    await pick("Full auto");
    expect(calls.filter(c => c.cmd === "pane_mode_set").map(c => c.args)).toEqual([{ target: "w4:p1", mode: "auto" }]);
    expect(chip()?.textContent).toContain("Auto");
    expect(calls.filter(c => c.cmd === "autonomy_set")).toHaveLength(2);
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(chip()?.textContent).toContain("Ask first");
  });

  it("keeps the read mode and project settings when Full auto is unavailable", async () => {
    ipc(claudeAt("plan", () => Promise.reject("A prompt is waiting")));
    await mount();
    await open();
    await pick("Full auto");
    expect(host.textContent).toContain("Mode not changed");
    expect(chip()?.textContent).toContain("Plan");
    expect(calls.some(c => c.cmd === "autonomy_set")).toBe(false);
  });

  it("shows bypass with manual handoffs and saves both dials when selecting Ask before acting", async () => {
    ipc(cmd => {
      if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "bypass", baton: "ask" } });
      if (cmd === "autonomy_set") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
      return claudeAt("default")(cmd);
    });
    await mount();
    expect(chip()?.textContent).toContain("Ask first");
    expect(chip()?.getAttribute("aria-label")).toContain("permission: Act without asking");
    await open();
    await pick("Ask before acting");
    expect(calls.filter(c => c.cmd === "autonomy_set").map(c => c.args)).toEqual([
      { project: "trantor", dial: "harness", value: "prompt" },
      { project: "trantor", dial: "baton", value: "ask" },
    ]);
    expect(chip()?.textContent).toContain("Ask first");
  });

  it("says what was saved when only the second setting fails, and shows it", async () => {
    let harness = "bypass";
    ipc((cmd, args) => {
      if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness, baton: "ask" } });
      if (cmd === "autonomy_set") {
        if (!args || !("dial" in args) || args.dial === "baton") return Promise.reject("trantor autonomy set: no answer");
        harness = String(args.value);
        return JSON.stringify({ resolved: { harness, baton: "ask" } });
      }
      return claudeAt("default")(cmd);
    });
    await mount();
    await open();
    await pick("Ask before acting");
    expect(host.textContent).toContain("Permission saved as Ask before acting, but the setting for handoffs was not changed");
    expect(host.textContent).not.toContain("Permission not changed");
    expect(chip()?.getAttribute("aria-label")).toContain("permission: Ask before acting");
  });

  it("does not invent a permission when the saved setting cannot be read", async () => {
    ipc(cmd => cmd === "autonomy_get" ? Promise.reject(new Error("offline")) : claudeAt("unknown")(cmd));
    await mount();
    expect(chip()?.textContent).not.toContain("Ask first");
    expect(chip()?.textContent).not.toContain("Bypass");
    expect(host.textContent).toContain("offline");
  });

  it("refreshes the saved setting after a project-settings change", async () => {
    let harness = "bypass";
    ipc(cmd => cmd === "autonomy_get" ? JSON.stringify({ resolved: { harness, baton: "ask" } }) : claudeAt("default")(cmd));
    await mount();
    expect(chip()?.textContent).toContain("Ask first");
    expect(chip()?.getAttribute("aria-label")).toContain("permission: Act without asking");
    harness = "prompt";
    await act(async () => { window.dispatchEvent(new Event("project-permissions-changed")); });
    expect(chip()?.textContent).toContain("Ask first");
  });
});


describe("Claude model switch confirmation", () => {
  it("reports the new model only after the native confirmation completes", async () => {
    let finish!: () => void;
    const pending = new Promise<null>(resolve => { finish = () => resolve(null); });
    const dispatched = vi.fn();
    mockIPC((cmd, args) => {
      calls.push({ cmd, args });
      if (cmd === "chat_model_set") return pending;
      return claudeAt("default")(cmd, args);
    });
    await act(async () => root.render(<BoundComposer binding={binding} target="chat:10" over={{ agent: "claude", onDispatch: dispatched }} />));
    await act(async () => host.querySelector("textarea")?.focus());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
    await pick("Sonnet");
    expect(calls.filter(c => c.cmd === "chat_model_set").map(c => c.args)).toEqual([{ target: "chat:10", model: "sonnet" }]);
    expect(dispatched).not.toHaveBeenCalled();
    expect(calls.filter(c => c.cmd === "pane_send")).toHaveLength(0);
    await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
    await pick("Sonnet");
    expect(calls.filter(c => c.cmd === "chat_model_set")).toHaveLength(1);
    await act(async () => finish());
    expect(dispatched).toHaveBeenCalledWith("model", "sonnet");
  });

  it("keeps the reported model after cancellation", async () => {
    const dispatched = vi.fn();
    ipc(claudeAt("default", () => null));
    mockIPC((cmd, args) => cmd === "chat_model_set" ? Promise.reject("Model switch cancelled.") : claudeAt("default")(cmd, args));
    await act(async () => root.render(<BoundComposer binding={binding} target="chat:10" over={{ agent: "claude", onDispatch: dispatched }} />));
    await act(async () => host.querySelector("textarea")?.focus());
    await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
    await pick("Sonnet");
    expect(dispatched).not.toHaveBeenCalled();
    expect(host.textContent).toContain("Model switch cancelled.");
  });
});
