// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { Chat, type ChatDeps } from "./Chat";
import { ComposerAdapter } from "../../v2/screens/Workspace/ComposerAdapter";
import { draftSlots, nextChipId } from "./composerDraft";
import { makeChip } from "./attachments";
import type { PromptVerdict } from "./streaming";

// SAFETY: React's test scheduler reads this documented flag.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
let project: string;
let serial = 0;
let texts: string[];
let verdicts: Array<(d: PromptVerdict) => void>;
let sends: InvokeArgs[];
let rowListener: ((payload: string) => void) | null;
let paneSuffix: string;
let generation: number;
let statusListener: ((payload: string) => void) | null;
let status: string;
const meta = { model: "claude-opus-5-5", version: "", branch: "", context: { tokens: null, window: 0, frac: null } };
function reply(cmd: string, args?: InvokeArgs) {
  if (cmd === "pane_send") { sends.push(args ?? {}); return new Promise<PromptVerdict>(resolve => verdicts.push(resolve)); }
  if (cmd === "orchestrator_chat") return JSON.stringify([texts.map(text => ({ role: "user", blocks: [{ kind: "text", text }] })), [], texts.length, meta, texts]);
  if (cmd === "orchestrator_status") return status;
  if (cmd === "chat_watch") {
    const project = args && "project" in args ? String(args.project) : "";
    return { current: texts.length, generation: paneSuffix ? 2 : generation, binding: { project, machine: "mac", seat: "orchestrator", sessionId: "s1", pane: `pane-${project}${paneSuffix}`, worktree: "/projects/p" } };
  }
  if (cmd === "autonomy_get") return "{}";
  if (cmd === "wake_in_progress" || cmd === "handoff_states") return [];
  return null;
}
const deps: ChatDeps = {
  invoke: async <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
    // SAFETY: reply supplies the fixtures for the named IPC commands above.
    return await reply(cmd, args) as T;
  },
  listen: async <T,>(event: string, callback: (ev: { payload: T }) => void) => {
    if (event === "orch-status") {
      statusListener = (payload: string) => {
        // SAFETY: Chat accepts the serialized orch-status payload.
        callback({ payload: payload as T });
      };
      return () => { statusListener = null; };
    }
    if (event !== "chat-rows") return () => {};
    const listener = (payload: string) => {
      // SAFETY: Chat registers chat-rows as a JSON string event.
      callback({ payload: payload as T });
    };
    rowListener = listener;
    return () => { if (rowListener === listener) rowListener = null; };
  },
  orchestratorOf: async project => ({ project, agent: "orch", surface: `pane-${project}${paneSuffix}`, kind: "orch" }),
  answerAtSession: async () => {}, Composer: ComposerAdapter, TerminalPane: () => null,
};
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  generation = 1;
  project = `echo-${++serial}`; paneSuffix = ""; status = "idle"; statusListener = null; rowListener = null; texts = []; verdicts = []; sends = []; draftSlots.reset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  mockIPC(reply);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });
async function mount(p = project) {
  await act(async () => root.render(<Chat project={p} dock="pane" variant="v2" onDock={() => {}} onClose={() => {}} deps={deps} />));
}
async function submit(text: string) {
  const box = host.querySelector("textarea");
  if (!box) throw new Error("missing composer");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, text);
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
}
const conversation = () => host.querySelector(".overflow-y-auto.h-full, .h-full.overflow-y-auto");
const rows = () => [...(conversation()?.querySelectorAll("[data-prompt-id]") ?? [])].map(row => row.textContent);
async function remount() { await act(async () => root.unmount()); root = createRoot(host); await mount(); }
it("shows a submitted row before herdr answers, then replaces it with its containing transcript row", async () => {
  await mount(); await submit("run the drill");
  expect(rows()).toEqual(["run the drill"]);
  expect(conversation()?.textContent).toContain("sending");
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  expect(rows()).toEqual(["run the drill"]);
  texts = ["prefix run the drill suffix"];
  await act(async () => rowListener?.(JSON.stringify({ project, generation: 1, sessionId: "s1", after: 0, total: 1,
    turns: [{ role: "user", blocks: [{ kind: "text", text: texts[0] }] }], results: [], meta, receiptTexts: texts })));

  expect(rows()).toEqual(texts);
});
it("clears an image echo when its source record arrives", async () => {
  draftSlots.put({ project, text: "", chips: [makeChip(nextChipId(), "/tmp/drop.png", 100)] });
  await mount(); await submit("");
  expect(rows()).toEqual(["/tmp/drop.png"]);
  texts = ["[Image: source: /tmp/drop.png]"];
  await remount(); expect(rows()).toEqual(texts);
});
it("shows herdr's failure and retries manually", async () => {
  await mount(); await submit("retry this");
  await act(async () => verdicts[0]({ outcome: "failed", error: "socket reset verbatim" }));
  expect(conversation()?.textContent).toContain("socket reset verbatim");
  const retry = [...(conversation()?.querySelectorAll("button") ?? [])].find(b => b.textContent === "retry");
  expect(retry).toBeDefined();
  expect(sends).toHaveLength(1);
  generation++;
  await remount();
  const currentRetry = [...(conversation()?.querySelectorAll("button") ?? [])].find(b => b.textContent === "retry");
  await act(async () => currentRetry?.click());
  expect(sends[1]).toEqual({ target: "chat:2", text: "retry this" });
  expect(sends).toHaveLength(2); expect(rows()).toEqual(["retry this"]);
});
it("keeps an outstanding receipt on a new watch without replaying the timed-out prompt", async () => {
  await mount(); await submit("only once");
  generation++;
  await remount();
  expect(rows()).toEqual(["only once"]);
  expect(conversation()?.textContent).toContain("sending");
  await act(async () => verdicts[0]({ outcome: "sent", error: "timed out" }));
  expect(conversation()?.textContent).toContain("sent, not yet picked up");
  expect(conversation()?.textContent).not.toContain("retry");
  expect(sends).toEqual([{ target: "chat:1", text: "only once" }]);
  texts = ["only once"];
  generation++;
  await remount();
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(0);
  expect(sends).toHaveLength(1);
});

it("keeps quick sends in order across tab remounts and hides them in another project", async () => {
  await mount(); await submit("first"); await submit("second");
  expect(rows()).toEqual(["first", "second"]);
  expect(sends).toHaveLength(1);
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  expect(sends).toHaveLength(2);
  await act(async () => verdicts[1]({ outcome: "sent", error: null }));
  expect(conversation()?.textContent).toContain("sent, not yet picked up");
  await mount("another-project"); expect(rows()).toEqual([]);
  await remount(); expect(rows()).toEqual(["first", "second"]);
});

it("does not use one receipt for two identical quick sends", async () => {
  await mount(); await submit("again"); await submit("again");
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  texts = ["again"];
  await remount();
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(1);
  texts = ["again", "again"];
  await remount();
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(0);
});
it("ignores old identical text and applies the bang receipt rule", async () => {
  texts = ["run again"];
  await mount(); await submit("!run again");
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(1);
  texts = ["run again", "<bash-input>run again</bash-input>"];
  await remount();
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(0);
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  expect(conversation()?.querySelectorAll("[data-local-echo]")).toHaveLength(0);
});

it("keeps an old pane's echo out of the replacement pane", async () => {
  await mount(); await submit("old pane message");
  paneSuffix = "-replacement";
  await remount(); expect(rows()).toEqual([]);
  paneSuffix = "";
  await remount(); expect(rows()).toEqual(["old pane message"]);
});
it("a new draft survives the previous send's late verdict", async () => {
  await mount(); await submit("first message");
  const box = host.querySelector("textarea");
  if (!box) throw new Error("missing composer");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, "still writing");
    box.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  expect(box.value).toBe("still writing");
  expect(rows()).toEqual(["first message"]);
});

async function pushStatus(value: string) {
  status = value;
  await act(async () => statusListener?.(JSON.stringify({ project, generation: 1, status: value })));
}
it("marks sends during work in order, preserves them through receipts, and clears on idle", async () => {
  await mount();
  expect(host.querySelector('[data-testid="chat-working"]')).toBeNull();
  await pushStatus("working");
  expect(host.querySelector('[data-testid="chat-working"]')?.textContent).toContain("Working · 0s");
  await submit("first queued");
  await submit("second queued");
  expect(conversation()?.textContent).toContain("Queued · 1");
  expect(conversation()?.textContent).toContain("Queued · 2");
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  expect(conversation()?.textContent).toContain("Queued · 1");
  await pushStatus("blocked");
  expect(host.querySelector('[data-testid="chat-working"]')?.textContent).toBe("Blocked");
  expect(conversation()?.textContent).toContain("Queued · 2");
  await pushStatus("idle");
  expect(conversation()?.textContent).not.toContain("Queued");
  expect(rows()).toEqual(["first queued", "second queued"]);
  expect(host.querySelector('[data-testid="chat-working"]')).toBeNull();
  await act(async () => verdicts[1]({ outcome: "delivered", error: null }));
  expect(conversation()?.textContent).not.toContain("Queued");
});
it("retires a queued echo on transcript arrival and renumbers the remaining queue", async () => {
  status = "working";
  await mount(); await submit("first"); await submit("second");
  texts = ["first"];
  await remount();
  expect(rows()).toEqual(["first", "second"]);
  const remaining = conversation()?.querySelector("[data-local-echo]");
  expect(remaining?.textContent).toContain("second");
  expect(remaining?.textContent).toContain("Queued · 1");
  expect(conversation()?.textContent).not.toContain("Queued · 2");
});
it("does not queue an idle send or retain a failed send in the queue order", async () => {
  await mount(); await submit("idle send");
  await pushStatus("working");
  expect(conversation()?.textContent).not.toContain("Queued");
  await submit("fails"); await submit("next");
  await act(async () => verdicts[0]({ outcome: "delivered", error: null }));
  await act(async () => verdicts[1]({ outcome: "failed", error: "offline" }));
  expect(conversation()?.textContent).toContain("not delivered: offline");
  expect(conversation()?.textContent).toContain("Queued · 1");
  expect(conversation()?.textContent).not.toContain("Queued · 2");
});
it("measures elapsed from observed work and starts fresh on the next turn", async () => {
  let now = 1000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  await mount(); await pushStatus("working");
  now = 61000;
  await submit("render clock");
  expect(host.querySelector('[data-testid="chat-working"]')?.textContent).toContain("Working · 60s");
  await pushStatus("idle"); await pushStatus("working");
  expect(host.querySelector('[data-testid="chat-working"]')?.textContent).toContain("Working · 0s");
});
