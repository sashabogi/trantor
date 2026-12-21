// @vitest-environment happy-dom
import { act, useRef, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { ComposerAdapter } from "../../v2/screens/Workspace/ComposerAdapter";
import { draftSlots, useChatInput, type ChatBinding } from "./composerDraft";

let host: HTMLDivElement;
let root: Root;
const dispatch = vi.fn();
const calls: Array<{ cmd: string; args: unknown }> = [];
let rejectModel = false;
let modelError = "Chat session changed";
const binding: ChatBinding = {
  project: "trantor", seat: "orchestrator", machine: "studio", pane: "w4:p1", sessionId: "codex-session", worktree: "/projects/trantor", agent: "codex",
};

function BoundComposer(props: ComponentProps<typeof ComposerAdapter>) {
  const ref = useRef<HTMLDivElement>(null);
  const input = useChatInput(binding, props.target, ref);
  return <div ref={ref} onFocusCapture={input?.focus}><ComposerAdapter {...props} /></div>;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  calls.length = 0;
  rejectModel = false;
  modelError = "Chat session changed";
  dispatch.mockClear();
  draftSlots.reset();
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => store.set(key, value), removeItem: (key: string) => store.delete(key) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  mockIPC((cmd, args) => {
    calls.push({ cmd, args });
    if (cmd === "chat_models") return [{ value: "cli-model", label: "Model from Codex" }];
    if (cmd === "chat_model_set" && rejectModel) throw new Error(modelError);
    if (cmd === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    return null;
  });
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearMocks();
  vi.unstubAllGlobals();
});

async function mount(agent = "codex", extra: Partial<ComponentProps<typeof ComposerAdapter>> = {}) {
  const props: ComponentProps<typeof ComposerAdapter> = {
    project: "trantor", target: "chat:17", agent, live: true, liveWhy: "", model: "cli-model", modelSource: "reported",
    working: false, userTexts: [], context: { tokens: null, window: 0, frac: null }, fontStep: "m",
    onFontStep: () => {}, onSent: () => {}, onLongRunChange: () => {}, onDispatch: dispatch, ...extra,
  };
  await act(async () => root.render(<BoundComposer {...props} />));
  await act(async () => host.querySelector<HTMLTextAreaElement>("textarea")?.focus());
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
}

async function choose() {
  const option = [...host.querySelectorAll<HTMLElement>('[role="menuitemradio"]')]
    .find(row => row.textContent?.includes("Model from Codex"));
  expect(option).toBeDefined();
  await act(async () => option?.click());
}

it("lists Codex CLI models and applies the chosen value through the session control", async () => {
  await mount();
  expect(host.textContent).not.toContain("Opus");
  await choose();
  expect(calls.find(row => row.cmd === "chat_model_set")?.args).toEqual({ target: "chat:17", model: "cli-model" });
  expect(calls.some(row => row.cmd === "project_model_pick" || row.cmd === "pane_send")).toBe(false);
  expect(dispatch).toHaveBeenCalledWith("model", "cli-model");
});

it("shows stale-session failures without claiming the model was dispatched", async () => {
  rejectModel = true;
  await mount();
  await choose();
  expect(host.textContent).toContain("Chat session changed");
  expect(dispatch).not.toHaveBeenCalled();
});

it("keeps Claude's model choices and does not query Codex", async () => {
  await mount("claude");
  expect(host.textContent).toContain("Opus");
  expect(calls.some(row => row.cmd === "chat_models")).toBe(false);
});

it("clears a control timeout after the next successful control", async () => {
  rejectModel = true;
  modelError = "Codex control timed out; refresh the session before retrying";
  await mount();
  await choose();
  expect(host.textContent).toContain("Codex control timed out");
  rejectModel = false;
  await act(async () => host.querySelector<HTMLButtonElement>('[data-group="model"] button')?.click());
  await choose();
  expect(host.textContent).not.toContain("Codex control timed out");
});

it.each([{ working: true }, { assistantActivity: "new assistant output" }])("retires a timeout when conversation activity resumes: %j", async extra => {
  rejectModel = true;
  modelError = "Codex control timed out; refresh the session before retrying";
  await mount();
  await choose();
  expect(host.textContent).toContain("Codex control timed out");
  await mount("codex", extra);
  expect(host.textContent).not.toContain("Codex control timed out");
  await mount();
  expect(host.textContent).not.toContain("Codex control timed out");
});
