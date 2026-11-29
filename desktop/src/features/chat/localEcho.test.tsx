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
const meta = { model: "claude-opus-5-5", version: "", branch: "", context: { tokens: null, window: 0, frac: null } };
function reply(cmd: string, args?: InvokeArgs): unknown {
  if (cmd === "pane_send") { sends.push(args ?? {}); return new Promise<PromptVerdict>(resolve => verdicts.push(resolve)); }
  if (cmd === "orchestrator_chat") return JSON.stringify([texts.map(text => ({ role: "user", blocks: [{ kind: "text", text }] })), [], texts.length, meta, texts]);
  if (cmd === "orchestrator_status") return "idle";
  if (cmd === "chat_watch") return { current: texts.length, generation: 1 };
  if (cmd === "autonomy_get") return "{}";
  if (cmd === "wake_in_progress" || cmd === "handoff_states") return [];
  return null;
}
const deps: ChatDeps = {
  invoke: async <T,>(cmd: string, args?: InvokeArgs): Promise<T> => {
    // SAFETY: reply supplies the fixtures for the named IPC commands above.
    return await reply(cmd, args) as T;
  },
  listen: async () => () => {},
  orchestratorOf: async project => ({ project, agent: "orch", surface: `pane-${project}`, kind: "orch" }),
  answerAtSession: async () => {}, Composer: ComposerAdapter, TerminalPane: () => null,
};
beforeEach(() => {
  vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {}, removeItem: () => {} });
  project = `echo-${++serial}`; texts = []; verdicts = []; sends = []; draftSlots.reset();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  mockIPC(reply);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); clearMocks(); vi.unstubAllGlobals(); });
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
  await remount();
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
  await act(async () => retry?.click());
  expect(sends).toHaveLength(2); expect(rows()).toEqual(["retry this"]);
});
it("keeps quick sends in order across tab remounts and hides them in another project", async () => {
  await mount(); await submit("first"); await submit("second");
  expect(rows()).toEqual(["first", "second"]);
  await act(async () => verdicts[1]({ outcome: "sent", error: null }));
  expect(conversation()?.textContent).toContain("sent, not yet picked up");
  await mount("another-project"); expect(rows()).toEqual([]);
  await remount(); expect(rows()).toEqual(["first", "second"]);
});
