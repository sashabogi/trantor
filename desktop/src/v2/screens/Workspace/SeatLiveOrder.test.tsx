// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { PaneTarget } from "../../../features/workspace/paneTargets";
import { SeatStrip } from "./SeatStrip";
import { seatViews } from "./seatModel";
import { SEAT_IDLE_CUTOFF_KEY } from "./seatVisibility";
import type { Crew } from "./useCrew";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const crew: Crew = {
  available: [], notice: null, busy: false, controlsVisible: false, dismiss: () => {},
  start: async () => {}, stop: async () => {}, stopHelper: async () => {}, swap: async () => {},
};
const target = (name: string, status: string, lastSeen: number, orchestrator = false): PaneTarget => ({
  key: orchestrator ? "__orchestrator__" : `${name}:trantor`,
  label: orchestrator ? "orchestrator" : name,
  agent: orchestrator ? "orch" : name,
  brand: name,
  session: orchestrator ? "Mac:trantor" : `${name}:trantor`,
  online: true,
  status,
  lastSeen,
  isOrchestrator: orchestrator,
});

let host: HTMLDivElement;
let root: Root;
let mem: Map<string, string>;
beforeEach(() => {
  vi.useFakeTimers();
  mockIPC(() => null);
  mem = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => mem.get(key) ?? null,
    setItem: (key: string, value: string) => { mem.set(key, value); },
    removeItem: (key: string) => { mem.delete(key); },
    clear: () => mem.clear(),
    key: () => null,
    length: 0,
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function render(targets: PaneTarget[]): Promise<void> {
  await act(async () => {
    root.render(<SeatStrip project="trantor" seats={seatViews(targets, [])} selectedKey="__orchestrator__" onSelect={() => {}}
      layout="focus" onLayout={() => {}} crew={crew} cards={[]} mayDo={null} needs={{}} />);
  });
}
const names = () => [...host.querySelectorAll('[role="tablist"][aria-label="Seats"] [role="tab"]')]
  .map(tab => (tab.getAttribute("aria-label") ?? "").split(",")[0]);

it("moves a seat that starts work ahead of idle seats after a short debounce", async () => {
  const now = Date.now();
  await render([
    target("orchestrator", "working", now, true),
    target("glm-5", "idle", now),
    target("codex-18", "idle", now),
    target("kimi-9", "idle", now),
  ]);
  expect(names()).toEqual(["orchestrator", "glm-5", "codex-18", "kimi-9"]);

  await render([
    target("orchestrator", "working", now, true),
    target("glm-5", "idle", now + 2_000),
    target("codex-18", "working · card 16458", now + 1_000),
    target("kimi-9", "idle", now + 3_000),
  ]);
  expect(names()).toEqual(["orchestrator", "glm-5", "codex-18", "kimi-9"]);
  await act(async () => { vi.advanceTimersByTime(149); });
  expect(names()).toEqual(["orchestrator", "glm-5", "codex-18", "kimi-9"]);
  await act(async () => { vi.advanceTimersByTime(1); });
  expect(names()).toEqual(["orchestrator", "codex-18", "glm-5", "kimi-9"]);
});

it("folds an idle seat when its cutoff arrives without another presence read", async () => {
  const now = Date.now();
  await render([
    target("orchestrator", "working", now, true),
    target("codex-18", "idle", now - 2 * 60 * 60_000 + 1_000),
  ]);
  expect(names()).toEqual(["orchestrator", "codex-18"]);
  await act(async () => { vi.advanceTimersByTime(1_001); });
  expect(names()).toEqual(["orchestrator"]);
  expect(host.querySelector("[data-tabs-more]")?.textContent).toBe("+1");
});

it("folds a long-idle seat into +N and restores it when it starts working", async () => {
  const now = Date.now();
  const targets = [
    target("orchestrator", "working", now, true),
    target("glm-5", "working · card 1", now),
    target("codex-18", "idle", now - 3 * 60 * 60_000),
    target("kimi-9", "idle", now),
  ];
  await render(targets);
  expect(names()).toEqual(["orchestrator", "glm-5", "kimi-9"]);
  const more = host.querySelector<HTMLButtonElement>("[data-tabs-more]");
  expect(more?.textContent).toBe("+1");
  await act(async () => { more?.click(); });
  expect(host.querySelector('[role="menu"][aria-label="More seats"]')?.textContent).toContain("codex-18");

  await act(async () => { more?.click(); });
  await render(targets.map(row => row.label === "codex-18" ? { ...row, status: "working · card 16458", lastSeen: now + 1_000 } : row));
  await act(async () => { vi.advanceTimersByTime(150); });
  expect(names()).toEqual(["orchestrator", "glm-5", "codex-18", "kimi-9"]);
  expect(host.querySelector("[data-tabs-more]")).toBeNull();
  expect(mem.get(SEAT_IDLE_CUTOFF_KEY) ?? "2h").toBe("2h");
});
