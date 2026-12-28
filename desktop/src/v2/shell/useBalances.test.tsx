import { mockLegacyInboxIPC as mockIPC } from "../../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emit, TauriEvent } from "@tauri-apps/api/event";
import { clearMocks, mockWindows } from "@tauri-apps/api/mocks";
import { HubClient, type BalancesReport, type MachinesHealthReport } from "../../shared/api/client";
import { BottomBar } from "./BottomBar";
import { RETRY_AFTER_FAILURE_MS, readBalances } from "./useBalances";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PINNED = "https://hub.example.com";
const LOCAL_ERROR = "No local owner identity is authorized on http://127.0.0.1:4477.";
const balances = (): BalancesReport => ({
  ts: Date.now(), lowCount: 0, stale: false,
  entries: [{ provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 14 }],
});
const machines = (): MachinesHealthReport => ({
  machines: [{ machine: "remotehost", cpuPct: 8, memUsed: 1, memTotal: 2, ts: Date.now() }], staleAfterMs: 90_000,
});

/** A pinned hub that can be taken down, beside a local hub that only ever refuses this Mac. */
function hubs(shouldMockEvents = false) {
  const bases: string[] = [];
  const state = { down: false, bases };
  mockIPC((command, args) => {
    if (command === "machine_id") return "studio-mac";
    if (command !== "hub_request") return null;
    // SAFETY: the hub_request branch receives HubClient requests, which always carry base and path.
    const { base, path } = args as { base: string; path: string };
    state.bases.push(base);
    if (base !== PINNED) throw new Error(LOCAL_ERROR);
    if (state.down) throw new Error("connection refused");
    if (path === "/machines/health") return { status: 200, body: JSON.stringify(machines()) };
    if (path.startsWith("/balances")) return { status: 200, body: JSON.stringify(balances()) };
    return { status: 200, body: JSON.stringify({ peers: [], holds: [], proposals: [], tasks: [], messages: [] }) };
  }, { shouldMockEvents });
  return state;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers();
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.useRealTimers(); });

describe("usage and hub status read the pinned hub (#16827)", () => {
  it("a failed read reports the pinned hub's error and never asks 127.0.0.1", async () => {
    const state = hubs();
    state.down = true;
    await expect(readBalances(new HubClient(PINNED))).rejects.toThrow(`Can't reach the hub at ${PINNED}`);
    expect(state.bases).toEqual([PINNED]);
  });

  it("the bar names the pinned hub while it restarts, then shows usage again without a reload", async () => {
    const state = hubs();
    state.down = true;
    await act(async () => { root.render(<BottomBar client={new HubClient(PINNED)} onOpenUsage={() => {}} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });

    expect(host.querySelector("[data-bar-hub]")?.textContent).toContain("hub unreachable");
    expect(host.querySelector('[role="status"]')?.textContent).toContain(`Can't reach the hub at ${PINNED}`);
    expect(host.textContent).not.toContain("127.0.0.1");
    expect(state.bases.every(base => base === PINNED)).toBe(true);

    state.down = false;
    await act(async () => { await vi.advanceTimersByTimeAsync(RETRY_AFTER_FAILURE_MS); });

    expect(host.querySelector('[data-chip="deepseek"]')?.textContent).toContain("$14");
    expect(host.querySelector('[role="status"]')).toBeNull();
    expect(host.querySelector("[data-bar-hub]")?.textContent).not.toContain("unreachable");
    expect(state.bases.every(base => base === PINNED)).toBe(true);
  });

  it("a late refusal from the hub before this one does not replace the new hub's usage (#16514)", async () => {
    let refuse!: (error: Error) => void;
    const local = new HubClient("http://127.0.0.1:4477", ({ path }) => path.startsWith("/balances")
      ? new Promise((_, reject) => { refuse = reject; })
      : Promise.reject(new Error(LOCAL_ERROR)));
    hubs();
    const show = (client: HubClient) => act(async () => { root.render(<BottomBar client={client} onOpenUsage={() => {}} />); });
    await show(local);
    await show(new HubClient(PINNED));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.querySelector('[data-chip="deepseek"]')?.textContent).toContain("$14");

    await act(async () => refuse(new Error(LOCAL_ERROR)));
    expect(host.querySelector("[data-bar-hub]")?.textContent).not.toContain("unreachable");
    expect(host.textContent).not.toContain("No local owner identity");
  });

  it("reads again when Tauri says the window came to the front", async () => {
    const state = hubs(true);
    mockWindows("main");
    state.down = true;
    await act(async () => { root.render(<BottomBar client={new HubClient(PINNED)} onOpenUsage={() => {}} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.querySelector("[data-bar-hub]")?.textContent).toContain("hub unreachable");
    state.down = false;
    await act(async () => { await emit(TauriEvent.WINDOW_FOCUS); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(host.querySelector("[data-bar-hub]")?.textContent).not.toContain("unreachable");
  });
});
