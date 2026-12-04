// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DispatchControls, INERT_REASON, type BudgetAsk, type ControlClient } from "./DispatchControls";
import { CapacityPanel, windowLine, type CapacitySnapshot, type CapacityWindow } from "./CapacityPanel";
import { DecisionPanel, formatMs, type Decision } from "./DecisionPanel";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const NOW = 1_800_000_000_000;
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

const ask = (over: Partial<BudgetAsk> = {}): BudgetAsk => ({
  id: "ask-4", project: "trantor", attemptId: "a17", leaseRevision: 8, generation: 2,
  accountBindingRevision: "binding-7", policyVersion: "p-3", spendEvidenceHash: "sha256:e4",
  charges: [{ accountId: "deepseek", windowId: "daily", unit: "usdMicros", observedS: 1_900_000, currentE: 2_000_000, requestedTotalE: 2_400_000 }],
  createdAtMs: NOW - 5 * 60_000, expiresAtMs: NOW + 25 * 60_000, state: "pending", ...over,
});
const buttons = () => [...host.querySelectorAll("button")];
const byText = (t: string) => buttons().find(b => b.textContent === t);

describe("DispatchControls", () => {
  it("renders kill and ask controls inert, saying why, until B6 supplies a client", () => {
    act(() => root.render(<DispatchControls project="trantor" kill={{ fleet: false, projects: [] }} asks={[ask()]} nowMs={NOW} />));
    for (const label of ["Kill fleet", "Kill trantor", "Approve", "Stop"]) {
      const b = byText(label);
      expect(b, label).toBeDefined();
      expect(b?.disabled, label).toBe(true);
    }
    expect(byText("Kill fleet")?.title).toBe(INERT_REASON);
    expect(host.textContent).toContain("$1.90");
    expect(host.textContent).toContain("$2.00 → $2.40");
    expect(host.textContent).toContain("25 min left");
  });

  it("calls the client with the toggled kill and the ask decision", async () => {
    const control: ControlClient = { setKill: vi.fn(async () => {}), decideAsk: vi.fn(async () => {}) };
    const a = ask();
    act(() => root.render(<DispatchControls project="trantor" kill={{ fleet: false, projects: ["trantor"] }} asks={[a]} nowMs={NOW} client={control} />));
    expect(host.textContent).toContain("New admissions blocked for trantor");
    await act(async () => { byText("Kill fleet")?.click(); });
    expect(control.setKill).toHaveBeenCalledWith({ scope: "fleet" }, true, "operator toggled fleet kill");
    await act(async () => { byText("Resume trantor")?.click(); });
    expect(control.setKill).toHaveBeenLastCalledWith({ scope: "project", project: "trantor" }, false, "operator toggled kill for trantor");
    await act(async () => { byText("Approve")?.click(); });
    expect(control.decideAsk).toHaveBeenCalledWith(a, "approve");
  });

  it("keeps approve shut while the stop is unproved and shows a refused call's reason", async () => {
    const control: ControlClient = { setKill: vi.fn(async () => { throw new Error("kill_switch: store unavailable"); }), decideAsk: vi.fn(async () => {}) };
    act(() => root.render(<DispatchControls project="" kill={{ fleet: false, projects: [] }} asks={[ask({ state: "stopping" })]} nowMs={NOW} client={control} />));
    expect(byText("Approve")?.disabled).toBe(true);
    expect(byText("Kill fleet")?.disabled).toBe(false);
    await act(async () => { byText("Kill fleet")?.click(); });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe("kill_switch: store unavailable");
  });
});

const win = (over: Partial<CapacityWindow> = {}): CapacityWindow => ({
  id: "w1", kind: "quota", unit: "quotaMillionths", resetsAtMs: null, capacity: 1_000_000, reserve: 0, heldLiability: 0,
  remaining: { value: 420_000, status: "ok", reason: null }, ...over,
});

describe("CapacityPanel", () => {
  it("never renders an unknown window as a number", () => {
    expect(windowLine(win())).toBe("quota: 42.0% left");
    expect(windowLine(win({ remaining: { value: null, status: "unknown", reason: "no probe yet" } }))).toBe("quota: unknown (no probe yet)");
    expect(windowLine(win({ kind: "daily", unit: "usdMicros", heldLiability: 300_000, remaining: { value: 1_250_000, status: "stale", reason: null } })))
      .toBe("daily: $1.25 left, $0.30 held (stale)");
  });

  it("renders accounts, machines, open breakers and degraded sources", () => {
    const snap: CapacitySnapshot = {
      asOfMs: NOW - 12_000,
      accounts: [{ id: "codex-8", provider: "openai", status: "unmapped", windows: [win()] }],
      machines: [{ id: "mac", maxSeats: 6, activeSeats: 4, health: { value: { cpuPct: 61.4, memPressurePct: 20 }, status: "ok", reason: null } }],
      breakers: [{ id: "b1", state: "open", lastCause: "auth", retryAtMs: null }, { id: "b2", state: "closed", lastCause: null, retryAtMs: null }],
      degraded: ["balances"],
    };
    act(() => root.render(<CapacityPanel snapshot={snap} nowMs={NOW} />));
    const t = host.textContent ?? "";
    expect(t).toContain("Snapshot 12s old");
    expect(t).toContain("(unmapped)");
    expect(t).toContain("mac: 4/6 seats, cpu 61%");
    expect(t).toContain("Breaker b1 open: auth");
    expect(t).not.toContain("b2");
    expect(t).toContain("Degraded: balances");
  });
});

describe("DecisionPanel", () => {
  it("shows the winner, runners-up and what waits on what", () => {
    const cand = { id: "c1", provider: "anthropic", model: "opus", effort: "high", harness: "claude", machine: "mac" };
    const decision: Decision = {
      id: "d1", mode: "shadow", feasible: true, explanation: ["fairness slot unused"],
      assignments: [{ project: "trantor", card: 14675, candidate: cand, expectedMs: 95 * 60_000, reason: "fastest in tie set", exploration: false, excluded: [],
        eligible: [{ ...cand, expectedMs: 95 * 60_000, qualityProbabilityPpm: 900_000, rank: 1, sampleCount: 12 },
          { ...cand, id: "c2", model: "glm", effort: "default", harness: "opencode", expectedMs: 30 * 60_000, qualityProbabilityPpm: 500_000, rank: 2, sampleCount: 3 }] }],
      waiting: [{ project: "trantor", card: 14677, reasons: ["dependency #14676 not accepted"] }],
    };
    act(() => root.render(<DecisionPanel decision={decision} />));
    const t = host.textContent ?? "";
    expect(t).toContain("Shadow plan (advice only)");
    expect(t).toContain("trantor #14675 → opus high · claude@mac");
    expect(t).toContain("expected 1h35");
    expect(t).toContain("#2 glm default · opencode@mac · 30m · n=3");
    expect(t).toContain("trantor #14677 waits: dependency #14676 not accepted");
    expect(formatMs(null)).toBe("unknown");
  });

  it("says so when there is no decision", () => {
    act(() => root.render(<DecisionPanel decision={null} />));
    expect(host.textContent).toBe("No planner decision yet.");
  });
});
