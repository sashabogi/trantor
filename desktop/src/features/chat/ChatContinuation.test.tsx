// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chat, type ChatDeps } from "./Chat";
import { clearConversationTranscript } from "./conversationTranscript";
import type { InvokeArgs } from "@tauri-apps/api/core";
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
let sendCurrent: () => Promise<void>;
let headerActions = false;
type WatchResult = { current: number; generation: number; binding: { project: string; machine: string; seat: string; sessionId: string; pane: string; worktree: string } };
let deps: ChatDeps;
let invokes: { command: string; args: unknown }[];
const render = () => act(async () => root.render(<Chat project={project} variant="v2" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} renderHeader={headerActions ? state => <ChatHeader state={state} actions={{ project, sessionId: session, sheet: null, onSheet: () => {}, onBranch: () => {}, onClose: () => {} }} /> : undefined} />));
const fire = (event: string, payload: (RowsPayload | SessionPayload) & { generation: number }) => act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
const text = () => host.querySelector('[data-testid="transcript"]')?.textContent ?? "";
async function change(next: string, unavailable = false) {
  const old = session;
  session = next; gap = unavailable;
  await fire("chat-session-changed", { project, sessionId: old, generation });
}
beforeEach(() => {
  vi.useFakeTimers();
  const storage = new Map<string, string>();
  vi.stubGlobal("localStorage", { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) });
  host = document.createElement("div"); root = createRoot(host);
  handlers = new Map(); session = "claude-1"; generation = 0; gap = false;
  project = `continuation-${crypto.randomUUID()}`;
  rows = new Map([["claude-1", [turn("Earlier operator turn")]], ["codex-1", [turn("Successor turn")]], ["claude-2", [turn("Third session turn")]]]);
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
        result = JSON.stringify([all.slice(query.after), [], all.length, emptyChat.meta, []]);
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
    orchestratorOf: async () => ({ project, agent: "orchestrator", surface: "test-pane", kind: "orch" }),
    answerAtSession: async () => {},
    Composer: ({ project, target, live, userTexts }) => {
      const input = useBoundChat(project, target);
      sendCurrent = async () => {
        if (!live || !target || !input) throw new Error("No active Chat");
        await input.run(() => deps.invoke("pane_send", { target, text: "New operator turn" }));
      };
      return <output data-target={target} data-live={live} data-receipts={JSON.stringify(userTexts)} />;
    },
    TerminalPane: () => null,
  };
});
afterEach(async () => { await act(async () => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });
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
