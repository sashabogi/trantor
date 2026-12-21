// @vitest-environment happy-dom
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { ComposerAdapter } from "../../v2/screens/Workspace/ComposerAdapter";
import { DEFAULT_SWITCH_SETTINGS, type SwitchRun } from "./switch/state";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chat, DEFAULT_CHAT_DEPS, type ChatDeps } from "./Chat";
import { clearConversationTranscript, type TranscriptSwitchState } from "./conversationTranscript";
import { invoke, type InvokeArgs } from "@tauri-apps/api/core";
import { useBoundChat } from "./composerDraft";
import { ChatHeader } from "../../v2/screens/Workspace/ChatHeader";
import { emptyChat, type RowsPayload, type SessionPayload, type Turn } from "./streaming";

// SAFETY: this bridge implements only the app reads and handoff command used by this fixture.
const webview = window as typeof window & { __TAURI_INTERNALS__?: { invoke: (command: string) => Promise<never[]> } };
webview.__TAURI_INTERNALS__ = { invoke: async () => [] };
// SAFETY: React's scheduler reads this test-environment flag.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const turn = (text: string): Turn => ({ role: "user", blocks: [{ kind: "text", text }] });
let root: Root;
let host: HTMLDivElement;
let handlers: Map<string, Set<(event: { payload: unknown }) => void>>;
let session: string;
let generation: number;
let gap: boolean;
let project: string;
let rows: Map<string, Turn[]>;
let lineTotals: Map<string, number>;
let sendCurrent: () => Promise<void>;
let reportSwitch: ((state: TranscriptSwitchState) => void) | undefined;
let headerActions = false;
let mockedNative = false;
type WatchResult = { current: number; generation: number; binding: { project: string; machine: string; seat: string; sessionId: string; pane: string; worktree: string } };
let deps: ChatDeps;
let invokes: { command: string; args: unknown }[];
const render = () => act(async () => root.render(<Chat project={project} variant="v2" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} emptyAction={<span data-empty-action>Start orchestrator</span>} renderHeader={headerActions ? state => <ChatHeader state={state} actions={{ project, sessionId: session, sheet: null, onSheet: () => {}, onBranch: () => {}, onClose: () => {} }} /> : undefined} />));
const fire = (event: string, payload: (RowsPayload | SessionPayload) & { generation: number }) => act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
const text = () => host.querySelector('[data-testid="transcript"]')?.textContent ?? "";
async function change(next: string, unavailable = false) {
  const old = session;
  session = next; gap = unavailable;
  await fire("chat-session-changed", { project, sessionId: old, generation });
}
beforeEach(() => {
  vi.useFakeTimers();
  mockedNative = false;
  webview.__TAURI_INTERNALS__ = { invoke: async () => [] };
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  host = document.createElement("div"); root = createRoot(host);
  handlers = new Map(); session = "claude-1"; generation = 0; gap = false;
  project = `continuation-${crypto.randomUUID()}`;
  rows = new Map([["claude-1", [turn("Earlier operator turn")]], ["codex-1", [turn("Successor turn")]], ["claude-2", [turn("Third session turn")]]]);
  lineTotals = new Map();
  invokes = []; headerActions = false;
  deps = {
    invoke: async <T,>(command: string, args?: InvokeArgs): Promise<T> => {
      invokes.push({ command, args });
      let result: string | string[] | WatchResult | null = null;
      if (command === "chat_watch") {
        if (gap) throw new Error("registration gap");
        result = { current: 0, generation: ++generation, binding: { project, machine: "test-machine", seat: "orchestrator", sessionId: session, pane: "test-pane", worktree: "/projects/synthetic" } };
      }
      if (command === "orchestrator_chat") {
        // SAFETY: orchestrator_chat always supplies this query through the ChatDeps contract.
        const query = args as { sessionId: string; after: number };
        const all = rows.get(query.sessionId) ?? [];
        result = JSON.stringify([all.slice(query.after), [], lineTotals.get(query.sessionId) ?? all.length, emptyChat.meta, []]);
      }
      if (command === "orchestrator_status") result = "idle";
      if (command === "wake_in_progress") result = [];
      // SAFETY: fixtures above mirror the IPC command return shapes used by Chat.
      return result as T;
    },
    listen: async <T,>(event: string, cb: (event: { payload: T }) => void) => {
      // SAFETY: synthetic events use the same payloads as the named Tauri listeners.
      const handler = cb as (event: { payload: unknown }) => void;
      const set = handlers.get(event) ?? new Set(); set.add(handler); handlers.set(event, set);
      return () => { set.delete(handler); };
    },
    orchestratorOf: async () => gap ? null : ({ project, agent: "orchestrator", surface: "test-pane", kind: "orch" }),
    answerAtSession: async () => {},
    Composer: ({ project, target, live, userTexts, onSwitchState, switchSuccessInTranscript }) => {
      reportSwitch = onSwitchState;
      const input = useBoundChat(project, target);
      sendCurrent = async () => {
        if (!live || !target || !input) throw new Error("No active Chat");
        await input.run(() => deps.invoke("pane_send", { target, text: "New operator turn" }));
      };
      return <output data-inline-success={switchSuccessInTranscript} data-target={target} data-live={live} data-receipts={JSON.stringify(userTexts)} />;
    },
    TerminalPane: () => null,
  };
});
afterEach(async () => { await act(async () => root.unmount()); if (mockedNative) clearMocks(); vi.useRealTimers(); vi.unstubAllGlobals(); });
it("keeps prior turns through a registration gap and remount, then adds one boundary per successor", async () => {
  await render(); expect(text()).toContain("Earlier operator turn");
  await change("codex-1", true);
  expect(text()).toContain("Earlier operator turn");
  await act(async () => root.unmount()); root = createRoot(host);
  await render(); expect(text()).toContain("Earlier operator turn");
  gap = false; await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(text()).toContain("Earlier operator turn"); expect(text()).toContain("Successor turn");
  expect(text().match(/session continued/g)).toHaveLength(1);
  await change("claude-2");
  expect(text()).toContain("Earlier operator turn"); expect(text()).toContain("Successor turn"); expect(text()).toContain("Third session turn");
  expect(text().match(/session continued/g)).toHaveLength(2);
  expect(invokes.filter(call => call.command === "pane_send")).toHaveLength(0);
});

it("deduplicates same-session rebinds and rollback before and after successor rows", async () => {
  await render();
  await change("claude-1");
  expect(text().match(/Earlier operator turn/g)).toHaveLength(1);
  expect(text()).not.toContain("session continued");
  rows.set("codex-1", []);
  await change("codex-1");
  await change("claude-1");
  expect(text().match(/Earlier operator turn/g)).toHaveLength(1);
  expect(text()).not.toContain("session continued");
  rows.set("codex-1", [turn("Successor turn")]);
  await change("codex-1");
  rows.get("claude-1")?.push(turn("Resumed predecessor"));
  await change("claude-1");
  expect(text().match(/Earlier operator turn/g)).toHaveLength(1);
  expect(text().match(/Successor turn/g)).toHaveLength(1);
  expect(text()).toContain("Resumed predecessor");
  expect(text().match(/session continued/g)).toHaveLength(2);
});

it.each(["deepseek", "glm"])("streams the second %s turn at normalized JSONL offsets and retains it after rebind", async agent => {
  await render();
  const id = `ses_${agent}`;
  rows.set(id, [turn("Takeover recap")]);
  await change(id);
  await act(async () => sendCurrent());
  expect(invokes.filter(call => call.command === "pane_send")).toHaveLength(1);
  const fresh: Turn[] = [turn("Second operator message"), { role: "assistant", blocks: [{ kind: "text", text: "Second provider reply" }] }];
  const batch = { project, sessionId: id, generation, after: 1, total: 7, turns: fresh,
    results: [], meta: { ...emptyChat.meta, model: `${agent}/fixture-model` }, receiptTexts: ["Second operator message"] };
  lineTotals.set(id, 7);
  await fire("chat-rows", batch);
  expect(text().match(/Second operator message/g)).toHaveLength(1);
  expect(text().match(/Second provider reply/g)).toHaveLength(1);
  await fire("chat-rows", { ...batch, sessionId: "claude-1", turns: [turn("Stale predecessor")] });
  expect(text()).not.toContain("Stale predecessor");
  rows.set(id, [turn("Takeover recap"), ...fresh]);
  await change(id);
  expect(text().match(/Second provider reply/g)).toHaveLength(1);
  await change("claude-2");
  expect(text()).toContain("Second provider reply");
  expect(text()).toContain("Third session turn");
});
it("ignores stale sessions, generations and projects and clears only the intentional new chat", async () => {
  await render();
  await change("codex-1");
  const valid = { project, sessionId: session, generation, after: 1, total: 2, turns: [turn("Wrong frame")], results: [], meta: emptyChat.meta };
  await fire("chat-rows", { ...valid, sessionId: "claude-1" });
  await fire("chat-rows", { ...valid, generation: generation - 1 });
  await fire("chat-rows", { ...valid, project: "another-project" });
  expect(text()).not.toContain("Wrong frame");
  const original = project;
  project = "isolated-project"; session = "isolated-session"; rows.set(session, [turn("Other project")]);
  await render(); expect(text()).toContain("Other project"); expect(text()).not.toContain("Earlier operator turn");
  project = original; session = "codex-1"; await render();
  expect(text()).toContain("Earlier operator turn"); expect(text()).not.toContain("Other project");
  await act(async () => clearConversationTranscript(project));
  expect(text()).not.toContain("Earlier operator turn"); expect(text()).not.toContain("Successor turn");
  await change("claude-2");
  expect(text()).toContain("Third session turn"); expect(text()).not.toContain("session continued");
  await act(async () => root.unmount()); root = createRoot(host); await render();
  expect(text()).not.toContain("Earlier operator turn"); expect(text().match(/Third session turn/g)).toHaveLength(1);
});
it("hides generated boot envelopes while retaining real operator input", async () => {
  rows.set("codex-1", [
    turn("# AGENTS.md instructions\n\n<INSTRUCTIONS>\nGenerated project rules\n</INSTRUCTIONS>"),
    turn("FIRST run `trantor claim` to claim the pending handoff and load your context. You have just taken over via handoff. FIRST open every file it names as read-first — memory, PRD, TDD — before you answer or touch anything; the summary points at them, it does not replace them (#8162). THEN recap per your instructions."),
    turn("Please explain # AGENTS.md instructions and FIRST run `trantor claim`"),
  ]);
  await render(); await change("codex-1");
  expect(text()).not.toContain("Generated project rules");
  expect(text()).not.toContain("to claim the pending handoff");
  expect(text()).toContain("Please explain # AGENTS.md instructions and FIRST run `trantor claim`");
  expect(text()).toContain("Earlier operator turn");
  expect(text().match(/session continued/g)).toHaveLength(1);
});

it("retires predecessor sends during the gap and routes new input only to the successor", async () => {
  await render();
  const oldSend = sendCurrent;
  await change("codex-1", true);
  expect(host.querySelector("output")?.getAttribute("data-live")).toBe("false");
  await expect(oldSend()).rejects.toThrow("inactive");
  expect(invokes.filter(call => call.command === "pane_send")).toHaveLength(0);
  gap = false; await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(host.querySelector("output")?.getAttribute("data-receipts")).not.toContain("Earlier operator turn");
  await act(async () => sendCurrent());
  expect(invokes.filter(call => call.command === "pane_send")).toEqual([
    { command: "pane_send", args: { target: `chat:${generation}`, text: "New operator turn" } },
  ]);
  expect(text()).toContain("Earlier operator turn");
});
it("clears retained history from the confirmed New chat menu", async () => {
  headerActions = true;
  await render(); await change("codex-1");
  const click = async (label: string) => {
    const button = [...host.querySelectorAll("button")].find(b => b.getAttribute("aria-label") === label || b.textContent?.includes(label));
    if (!button) throw new Error(`Missing ${label}`);
    await act(async () => button.click());
  };
  await click("New chat");
  await click("Hand off to a fresh session");
  expect(text()).toContain("Earlier operator turn");
  await click("Confirm: hand off now");
  expect(text()).not.toContain("Earlier operator turn"); expect(text()).not.toContain("Successor turn");
  await change("claude-2");
  expect(text()).toContain("Third session turn"); expect(text()).not.toContain("session continued");
});

it("replaces the continuation in place with one success marker and keeps it above later turns", async () => {
  await render();
  const run = { id: "switch-1", project, agent: "codex" as const, previousAgent: "claude", model: "", startedAt: Date.now(), stages: [], result: null };
  await act(async () => reportSwitch?.({ project, runs: [run], switching: true }));
  await change("codex-1", true);
  expect(host.querySelector("[data-empty-action]")).toBeNull();
  await act(async () => reportSwitch?.({ project, runs: [], switching: false }));
  expect(host.querySelector("[data-empty-action]")).toBeNull();
  gap = false; await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(text()).toContain("session continued");
  const done = { ...run, finishedAt: run.startedAt + 67000, result: { ok: true, rolledBack: false, reason: "", restoredAgent: "" } };
  await act(async () => reportSwitch?.({ project, runs: [done], switching: false }));
  expect(text()).not.toContain("session continued");
  expect(text().match(/Switched to Codex/g)).toHaveLength(1);
  expect(text()).toContain("67 s");
  expect(text().indexOf("Switched to Codex")).toBeLessThan(text().indexOf("Successor turn"));
  await fire("chat-rows", { project, sessionId: session, generation, after: 1, total: 2,
    turns: [turn("Later successor turn")], results: [], meta: emptyChat.meta });
  expect(text().indexOf("Switched to Codex")).toBeLessThan(text().indexOf("Later successor turn"));
  expect(host.querySelector("output")?.getAttribute("data-inline-success")).toBe("true");
  await act(async () => root.unmount()); root = createRoot(host); await render();
  expect(text().match(/Switched to Codex/g)).toHaveLength(1);
});
it("hides the empty action during a switch even before any transcript is available", async () => {
  gap = true;
  await render();
  expect(host.querySelector("[data-empty-action]")).not.toBeNull();
  await act(async () => reportSwitch?.({ project, runs: [], switching: true }));
  expect(host.querySelector("[data-empty-action]")).toBeNull();
  await act(async () => reportSwitch?.({ project, runs: [], switching: false }));
  expect(host.querySelector("[data-empty-action]")).not.toBeNull();
});

it("shares the core invoke identity with the Workspace observer", () => {
  expect(DEFAULT_CHAT_DEPS.invoke).toBe(invoke);
});
it("keeps the offline start action available when retained history has no active switch", async () => {
  await render(); await change("codex-1", true);
  expect(text()).toContain("Earlier operator turn");
  expect(host.querySelector("[data-empty-action]")).not.toBeNull();
});

it("renders one between-agent marker with the real ComposerAdapter through its session remounts", async () => {
  let records: SwitchRun[] = [];
  mockedNative = true;
  mockIPC(command => {
    if (command === "orchestrator_switch_records") return records;
    if (command === "orchestrator_switch_settings") return DEFAULT_SWITCH_SETTINGS;
    if (command === "autonomy_get") return JSON.stringify({ resolved: { harness: "prompt", baton: "ask" } });
    if (command === "pane_mode_get") return { mode: "default", prompt_showing: false };
    if (command === "machine_id") return "synthetic-machine";
    if (command === "handoff_states" || command === "chat_models") return [];
    return null;
  });
  deps.Composer = ComposerAdapter;
  await render();
  const run: SwitchRun = { id: "real-adapter-switch", project, agent: "codex", previousAgent: "claude", model: "", startedAt: Date.now(), stages: [], result: null };
  records = [run];
  await act(async () => vi.advanceTimersByTimeAsync(1100));
  await change("codex-1", true);
  expect(text()).toContain("Earlier operator turn");
  expect(host.querySelector("[data-empty-action]")).toBeNull();
  gap = false; await act(async () => vi.advanceTimersByTimeAsync(2000));
  records = [{ ...run, finishedAt: run.startedAt + 67000, result: { ok: true, rolledBack: false, reason: "", restoredAgent: "" } }];
  await act(async () => vi.advanceTimersByTimeAsync(1100));
  expect(host.textContent?.match(/Switched to Codex/g)).toHaveLength(1);
  expect(text()).not.toContain("session continued");
  expect(text().indexOf("Switched to Codex")).toBeGreaterThan(text().indexOf("Earlier operator turn"));
  expect(text().indexOf("Switched to Codex")).toBeLessThan(text().indexOf("Successor turn"));
  expect(host.querySelector("[data-switch-transcript]")?.textContent).not.toContain("Switched to Codex");
  expect(host.querySelector("[data-switch-transcript]")?.textContent).toContain("Switch history");
  const firstDone = records[0];
  const back: SwitchRun = { ...run, id: "switch-back", agent: "claude", previousAgent: "codex", startedAt: Date.now() };
  records = [back, firstDone];
  await act(async () => vi.advanceTimersByTimeAsync(1100));
  await change("claude-2");
  records = [{ ...back, finishedAt: back.startedAt + 12000, result: { ok: true, rolledBack: false, reason: "", restoredAgent: "" } }, firstDone];
  await act(async () => vi.advanceTimersByTimeAsync(1100));
  expect(host.textContent?.match(/Switched to Codex/g)).toHaveLength(1);
  expect(host.textContent?.match(/Switched to Claude/g)).toHaveLength(1);
  expect(text()).not.toContain("session continued");
  expect(text().indexOf("Switched to Claude")).toBeGreaterThan(text().indexOf("Successor turn"));
  expect(text().indexOf("Switched to Claude")).toBeLessThan(text().indexOf("Third session turn"));
});
