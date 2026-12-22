// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useLiveSessionModel } from "./projectModel";
import type { ChatBinding } from "./composerDraft";

const hub = { peers: vi.fn(), resolve: vi.fn(), off: vi.fn(), event: (_event: { type: string }) => {} };
const presence = {
  peers: hub.peers,
  streamEvents(callback: typeof hub.event) { hub.event = callback; return hub.off; },
};
// SAFETY: React's act flag is scoped to this DOM test environment.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const binding: ChatBinding = { project: "alpha", seat: "orchestrator", machine: "studio", pane: "p1", sessionId: "one", worktree: "/alpha" };
let root: Root;
let host: HTMLDivElement;
function Model({ session = binding, target = "chat:1" }: { session?: ChatBinding; target?: string | null }) {
  return <span>{useLiveSessionModel(session, target, hub.resolve)}</span>;
}
beforeEach(() => {
  vi.useFakeTimers();
  hub.resolve.mockReset().mockResolvedValue(presence);
  hub.peers.mockReset().mockResolvedValue([{ session: "studio:alpha", model: "claude-opus-5-6" }]);
  hub.off.mockReset();
  host = document.createElement("div"); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); vi.useRealTimers(); });
it("updates from live presence without needing a new transcript turn", async () => {
  await act(async () => root.render(<Model />));
  expect(host.textContent).toBe("claude-opus-5-6");
  hub.peers.mockResolvedValue([{ session: "studio:alpha", model: "claude-sonnet-5-6" }, { session: "other:alpha", model: "wrong" }]);
  await act(async () => hub.event({ type: "presence.register" }));
  expect(host.textContent).toBe("claude-sonnet-5-6");
});
it("polls if presence events are missed and rejects late reads", async () => {
  await act(async () => root.render(<Model />));
  let finish!: (rows: unknown[]) => void;
  hub.peers.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  await act(async () => hub.event({ type: "presence.register" }));
  hub.peers.mockResolvedValue([{ session: "studio:alpha", model: "new" }]);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  await act(async () => finish([{ session: "studio:alpha", model: "old" }]));
  expect(host.textContent).toBe("new");
});
it("does not reuse a previous binding's model or apply live reports to history", async () => {
  await act(async () => root.render(<Model />));
  hub.peers.mockResolvedValue([{ session: "studio:alpha", model: "wrong" }]);
  await act(async () => root.render(<Model session={{ ...binding, project: "beta", sessionId: "two" }} target="chat:2" />));
  expect(host.textContent).toBe("");
  expect(hub.off).toHaveBeenCalledTimes(1);
  await act(async () => root.render(<Model target={null} />));
  expect(host.textContent).toBe("");
  const reads = hub.peers.mock.calls.length;
  await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });
  expect(hub.peers).toHaveBeenCalledTimes(reads);
});
it("uses the bound crew identity and ignores offline peers", async () => {
  hub.peers.mockResolvedValue([{ session: "codex-18:alpha", model: "gpt-6", online: false }]);
  await act(async () => root.render(<Model session={{ ...binding, seat: "codex-18" }} />));
  expect(host.textContent).toBe("");
  hub.peers.mockResolvedValue([{ session: "codex-18:alpha", model: "gpt-6", online: true }]);
  await act(async () => hub.event({ type: "presence.register" }));
  expect(host.textContent).toBe("gpt-6");
});
