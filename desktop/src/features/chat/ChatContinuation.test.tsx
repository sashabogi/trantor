// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Chat, type ChatDeps } from "./Chat";
import { emptyChat, type Turn } from "./streaming";

vi.mock("@tauri-apps/api/core", () => ({ invoke: async () => [] }));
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
let rows: Record<string, Turn[]>;
let deps: ChatDeps;
let invokes: { command: string; args: unknown }[];
const render = () => act(async () => root.render(<Chat project={project} variant="v2" dock="pane" onDock={() => {}} onClose={() => {}} deps={deps} />));
const fire = (event: string, payload: object) => act(async () => { for (const cb of handlers.get(event) ?? []) cb({ payload }); });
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
  rows = { "claude-1": [turn("Earlier operator turn")], "codex-1": [turn("Successor turn")], "claude-2": [turn("Third session turn")] };
  invokes = [];
  deps = {
    invoke: async <T,>(command: string, args?: object): Promise<T> => {
      invokes.push({ command, args });
      let result: unknown = null;
      if (command === "chat_watch") {
        if (gap) throw new Error("registration gap");
        result = { current: 0, generation: ++generation, binding: { project, machine: "test-machine", seat: "orchestrator", sessionId: session, pane: "test-pane", worktree: "/projects/synthetic" } };
      }
      if (command === "orchestrator_chat") {
        const query = args as { sessionId: string; after: number };
        const all = rows[query.sessionId] ?? [];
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
    answerAtSession: async () => {}, Composer: () => null, TerminalPane: () => null,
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
