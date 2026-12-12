// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../../shared/api/client";
import type { GitPanelSnapshot } from "../../../features/code/gitApi";
import { useSeats } from "./useSeats";
import type { SeatInfo } from "./model";

class SeatClient extends HubClient {
  override async peers() {
    return [
      { session: "codex-12:trantor", machine: "server-1" },
      { session: "claude-5:trantor", machine: "mac" },
    ];
  }
  override streamEvents() { return () => {}; }
}

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const client = new SeatClient("http://unused.test");
const panel: GitPanelSnapshot = {
  branch: "seat/claude-5", upstream: null, remote: null, ahead: null, behind: null,
  status: [], counts: [], log: [], localWorktree: true,
};
let seats: SeatInfo[];
let readPanel: (seat: string) => GitPanelSnapshot;
let host: HTMLDivElement;
let root: Root;
function Probe() {
  seats = useSeats(client, "trantor").seats;
  return null;
}
beforeEach(() => {
  seats = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  readPanel = seat => seat === "codex-12" ? { ...panel, branch: "", localWorktree: false } : panel;
  mockIPC((command, payload) => {
    if (command !== "git_panel") throw new Error(`Unexpected command: ${command}`);
    // SAFETY: Tauri git_panel receives named project/agent arguments at this IPC boundary.
    const args = payload as { agent: string };
    return JSON.stringify(readPanel(args.agent));
  });
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
  clearMocks();
});
const render = () => act(async () => { root.render(<Probe />); });

it("keeps a successful remote history-only panel distinct from a local worktree", async () => {
  await render();
  expect(seats.find(s => s.seat === "codex-12")).toMatchObject({ machine: "server-1", hasWorktree: false, branch: null });
  expect(seats.find(s => s.seat === "claude-5")).toMatchObject({ hasWorktree: true, branch: "seat/claude-5" });
});

it("does not mistake a detached local worktree for a remote panel", async () => {
  readPanel = () => ({ ...panel, branch: "" });
  await render();
  expect(seats.every(s => s.hasWorktree && s.branch === null)).toBe(true);
});

it("keeps seats selectable as remote when their local panel read fails", async () => {
  readPanel = () => { throw new Error("no local worktree"); };
  await render();
  expect(seats).toHaveLength(2);
  expect(seats.every(s => !s.hasWorktree)).toBe(true);
});
