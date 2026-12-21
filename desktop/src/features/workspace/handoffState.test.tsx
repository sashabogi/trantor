// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HandoffRecapStatus } from "./HandoffRecapStatus";
import { handoffStatusText, handoffWaiting, type HandoffState } from "./handoffState";

type StateReply = { records: HandoffState[] };
const ipc: StateReply = { records: [] };
beforeEach(() => mockIPC(command => {
  if (command === "handoff_states") return ipc.records;
  if (command === "orchestrator_switch_records") return [];
  if (command === "plugin:event|listen") return 1;
  return null;
}));
// SAFETY: enable React's documented test scheduler on this test's global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(() => { vi.useRealTimers(); clearMocks(); });

it("project row and single chat line follow every fixture state and clear on RECAPPED", async () => {
  vi.useFakeTimers();
  const host = document.createElement("div");
  const root = createRoot(host);
  ipc.records = [{ project: "p", id: "p-1", state: "WRITTEN" }];
  try {
    await act(async () => root.render(<><HandoffRecapStatus project="p" /><HandoffRecapStatus project="p" divider /><HandoffRecapStatus project="other" /></>));
    for (const [state, text] of [
      ["ARMED", "handoff armed"], ["WRITING", "handoff writing"],
      ["WRITTEN", "handoff written"], ["ENDED", "handoff ended"],
      ["OPENED", "handoff opened"], ["CLAIMED", "waiting for recap"],
    ] as const) {
      ipc.records = [{ project: "p", id: "p-1", state }];
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(host.querySelectorAll('[role="status"]')).toHaveLength(2);
      expect(host.querySelectorAll(`[data-handoff-state="${state}"]`)).toHaveLength(2);
      expect(host.querySelectorAll('.tr-dot')).toHaveLength(2);
      expect(host.textContent).toContain(text);
    }
    ipc.records = [{ project: "p", id: "p-1", state: "FAILED", reason: "open refused" }];
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.textContent).toContain("handoff failed · open refused");
    expect(host.textContent).not.toContain("waiting");
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(2);
    ipc.records = [{ project: "p", id: "p-1", state: "RECAPPED" }];
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(host.querySelectorAll('[role="status"]')).toHaveLength(0);
  } finally { await act(async () => root.unmount()); }
});

it("terminal records are not pending", () => {
  expect(handoffWaiting()).toBe(false);
  for (const state of ["IDLE", "ARMED", "WRITING", "WRITTEN", "ENDED", "OPENED", "CLAIMED", "RECAPPED", "FAILED"] as const) {
    expect(handoffWaiting({ project: "p", id: "p-1", state })).toBe(state !== "IDLE" && state !== "RECAPPED" && state !== "FAILED");
  }
});

it("inactive newest records leave no waiting label", () => {
  expect(handoffStatusText({ project: "CSS", id: "CSS-100", state: "IDLE" })).toBeNull();
});
