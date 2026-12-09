// @vitest-environment happy-dom
// #14680 (Dispatcher B10b): pacing/limit episodes. The hub serves forecast.mjs state; these
// tests drive that state through the D14 shapes and check one notification per episode.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient } from "../../shared/api/client";
import {
  alertRows, EMPTY_LEDGER, hubPacingSource, loadLedger, markDelivered, reconcile, resetLedgerCache, resetLabel, saveLedger, useAlertLedger,
  type Ledger, type PacingAccount, type PacingReport, type PacingSource, type PacingState,
} from "./alerts";
import { PACING_EVERY_MS, useNotifications } from "../shell/useNotifications";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const T0 = Date.UTC(2026, 11, 3, 18, 0);
const MIN = 60_000;
const RESET = Date.UTC(2026, 11, 4, 0, 0);
const NOTHING = { fleetKilled: false };

const ok = (over: Partial<PacingState> = {}): PacingState => ({ status: "ok", consecutiveRunsOut: 0, consecutiveSafe: 0, alertedAtMs: null, clearedAtMs: null, ...over });
const alerting = (at: number): PacingState => ({ status: "alert", consecutiveRunsOut: 3, consecutiveSafe: 0, alertedAtMs: at, clearedAtMs: null });

function account(over: Partial<PacingAccount> = {}): PacingAccount {
  return {
    accountId: "ds-main", provider: "deepseek", resetsAtMs: RESET, pacing: ok(),
    forecast: { valid: true, hoursToReset: 6, projectedSpendMicros: 9_000_000, projectedRemainingMicros: -1_500_000, runsOutBeforeReset: true, headroomPpm: -200_000 },
    lowBalance: null, proposal: null, ...over,
  };
}
const report = (asOfMs: number, accounts: PacingAccount[]): PacingReport => ({ asOfMs, accounts });

/** Folds reports in order the way the hook does, recording every notice raised. */
function run(reports: PacingReport[], declared = () => NOTHING, start: Ledger = EMPTY_LEDGER) {
  let ledger = start;
  const raised: string[] = [];
  for (const r of reports) {
    const out = reconcile(ledger, r, declared(), r.asOfMs);
    ledger = out.ledger;
    for (const n of out.notices) { raised.push(n.title); ledger = markDelivered(ledger, n.key, true); }
  }
  return { ledger, raised };
}

describe("adjust-pace episodes (D14 alert half)", () => {
  it("raises nothing on the first two runs-out samples, one notification on the third, none while it holds", () => {
    const { raised, ledger } = run([
      report(T0, [account({ pacing: ok({ consecutiveRunsOut: 1 }) })]),
      report(T0 + MIN, [account({ pacing: ok({ consecutiveRunsOut: 2 }) })]),
      report(T0 + 2 * MIN, [account({ pacing: alerting(T0 + 2 * MIN) })]),
      ...Array.from({ length: 30 }, (_, i) => report(T0 + (3 + i) * MIN, [account({ pacing: { ...alerting(T0 + 2 * MIN), consecutiveRunsOut: 4 + i } })])),
    ]);
    expect(raised).toEqual(["Adjust pace: deepseek · ds-main runs out before reset"]);
    expect(alertRows(ledger, T0 + 32 * MIN)[0].text).toBe("ds-main: Runs out before reset · for 30m");
  });

  it("stays one episode through thin-headroom samples, closes at the hub's clear, and a later alert is a new episode", () => {
    const at = T0;
    const holding = (n: number) => ({ ...alerting(at), consecutiveSafe: n });
    const { raised, ledger } = run([
      report(at, [account({ pacing: alerting(at) })]),
      report(at + MIN, [account({ pacing: holding(1) })]),
      report(at + 2 * MIN, [account({ pacing: holding(0) })]),
      report(at + 3 * MIN, [account({ pacing: holding(4) })]),
      report(at + 4 * MIN, [account({ pacing: ok({ clearedAtMs: at + 4 * MIN }) })]),
      report(at + 5 * MIN, [account({ pacing: ok({ clearedAtMs: at + 4 * MIN }) })]),
    ]);
    expect(raised).toHaveLength(1);
    const ep = Object.values(ledger.episodes)[0];
    expect(ep.closedAtMs).toBe(at + 4 * MIN);
    expect(alertRows(ledger, at + 10 * MIN).map(r => r.text)).toEqual(["ds-main: pace alert cleared 6m ago after 4m"]);

    const again = run([report(at + 20 * MIN, [account({ pacing: alerting(at + 20 * MIN) })])], () => NOTHING, ledger);
    expect(again.raised).toHaveLength(1);
  });

  it("names the shortfall, the reset and the action, and says running work is not stopped", () => {
    const { notices } = reconcile(EMPTY_LEDGER, report(T0, [account({ pacing: alerting(T0) })]), NOTHING, T0);
    expect(notices[0].body).toBe("Forecast is $1.50 short at the reset, which is in 6h 00m (00:00 UTC). Lower-priority projects slow first; reorder priorities or top up in Dispatcher. Running work is not stopped.");
  });

  it("never notifies while the operator has killed the fleet, and notifies once when the kill lifts with the alert still open", () => {
    let killed = true;
    const r = (i: number) => report(T0 + i * MIN, [account({ pacing: alerting(T0) })]);
    const first = run([r(0), r(1)], () => ({ fleetKilled: killed }));
    expect(first.raised).toEqual([]);
    killed = false;
    const after = run([r(2), r(3)], () => ({ fleetKilled: killed }), first.ledger);
    expect(after.raised).toHaveLength(1);
  });
});

describe("80% + $5 warnings", () => {
  const warn = (day: string, active: boolean) => ({
    warning: { day, dailyLimitMicros: 10_000_000, spentTodayMicros: 8_200_000, cashMicros: 3_200_000, usedPpm: 820_000, action: "top-up" as const },
    state: { day, warned: true, triggerActive: active },
  });

  it("dedupes to one per account per day, names the reset and the top-up action", () => {
    const { raised, ledger } = run([0, 1, 2, 3].map(i => report(T0 + i * MIN, [account({ lowBalance: warn("2026-12-03", true) })])));
    expect(raised).toEqual(["deepseek · ds-main: 82% of daily limit, $3.20 cash left"]);
    const { notices } = reconcile(EMPTY_LEDGER, report(T0, [account({ lowBalance: warn("2026-12-03", true) })]), NOTHING, T0);
    expect(notices[0].body).toBe("Spent $8.20 of $10.00 today; the limit resets in 6h 00m (00:00 UTC). Top up the account or lower its daily limit.");
    expect(alertRows(ledger, T0 + 3 * MIN)[0].text).toBe("ds-main: 80% of limit, under $5 cash · for 3m");
  });

  it("warns again on a fresh crossing the same day and on a new day, never while below the line", () => {
    const { raised } = run([
      report(T0, [account({ lowBalance: warn("2026-12-03", true) })]),
      report(T0 + MIN, [account({ lowBalance: warn("2026-12-03", false) })]),
      report(T0 + 2 * MIN, [account({ lowBalance: warn("2026-12-03", false) })]),
      report(T0 + 3 * MIN, [account({ lowBalance: warn("2026-12-03", true) })]),
      report(T0 + 4 * MIN, [account({ lowBalance: warn("2026-12-03", true) })]),
      report(T0 + 400 * MIN, [account({ lowBalance: warn("2026-12-04", true) })]),
    ]);
    expect(raised).toHaveLength(3);
  });

  it("raises nothing from an unknown figure: no warning means no trigger", () => {
    const { raised } = run([report(T0, [account({ lowBalance: { warning: null, state: { day: "2026-12-03", warned: false, triggerActive: false } } })])]);
    expect(raised).toEqual([]);
  });
});

describe("weekly proposals (§7.1)", () => {
  const base = { accountId: "ds-main", week: "2026-W49", policyVersion: "p7", evidenceHash: "h", projectedRunwayDays: 9 };

  it("offers a pending proposal once, and says no answer keeps the limit", () => {
    const p = { ...base, id: "prop-1", kind: "proposal" as const, status: "pending" as const, currentLimitMicros: 10_000_000, proposedLimitMicros: 11_250_000, missingDays: [] };
    const { raised } = run([0, 1, 2].map(i => report(T0 + i * MIN, [account({ proposal: p })])));
    expect(raised).toEqual(["Weekly limit proposal for ds-main: $11.25/day"]);
    const { notices } = reconcile(EMPTY_LEDGER, report(T0, [account({ proposal: p })]), NOTHING, T0);
    expect(notices[0].body).toContain("no answer keeps the current limit");
  });

  it("publishes insufficient evidence with the missing days and no number", () => {
    const p = { ...base, id: "prop-2", kind: "insufficiency" as const, status: "insufficient" as const, currentLimitMicros: 10_000_000, proposedLimitMicros: null, missingDays: ["2026-11-28", "2026-11-30"] };
    const { notices } = reconcile(EMPTY_LEDGER, report(T0, [account({ proposal: p })]), NOTHING, T0);
    expect(notices.map(n => [n.title, n.body])).toEqual([[
      "No limit proposal for ds-main this week (2026-W49)",
      "Insufficient spend evidence: missing 2026-11-28, 2026-11-30. Limits stay as they are.",
    ]]);
    expect(notices[0].body).not.toMatch(/\$/);
  });
});

describe("labels", () => {
  it("says the reset time is unknown rather than inventing one", () => {
    expect(resetLabel(null, T0)).toBe("reset time unknown");
  });
});

// ---- the hook, end to end through the IPC seam --------------------------------------------------

let sent: string[] = [];
let focused = true;
const quietClient = { peers: async () => [], streamEvents: () => () => {} };

function Shell({ source }: { source: PacingSource }) {
  useNotifications(quietClient, "operator@mac", source);
  const rows = alertRows(useAlertLedger(), T0 + 10 * MIN);
  return <ul>{rows.map(r => <li key={r.key}>{r.text}</li>)}</ul>;
}

describe("useNotifications pacing feed", () => {
  beforeEach(() => {
    sent = [];
    mockIPC((command, args) => {
      if (command === "notify_permission") return "granted";
      if (command === "notify_send") {
        // SAFETY: mockIPC types args as unknown; notify_send is invoked with named title/body.
        sent.push((args as { title: string }).title);
      }
      return null;
    });
    const mem = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => { mem.set(k, v); },
      removeItem: (k: string) => { mem.delete(k); }, clear: () => mem.clear(), key: () => null, length: 0,
    });
    resetLedgerCache();
    focused = true;
    vi.spyOn(document, "hasFocus").mockImplementation(() => focused);
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  });
  afterEach(() => { clearMocks(); vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals(); resetLedgerCache(); });

  it("sends one notification across many minutes of a held alert, shows its duration, and a restart does not repeat it", async () => {
    let reads = 0;
    const source: PacingSource = { read: async () => { reads += 1; return report(T0 + reads * MIN, [account({ pacing: alerting(T0) })]); } };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(<Shell source={source} />); });
    for (let i = 0; i < 5; i++) await act(async () => { await vi.advanceTimersByTimeAsync(PACING_EVERY_MS); });
    expect(reads).toBe(6);
    expect(sent).toEqual(["Adjust pace: deepseek · ds-main runs out before reset"]);
    expect(host.textContent).toBe("ds-main: Runs out before reset · for 10m");
    act(() => root.unmount());

    resetLedgerCache();
    expect(Object.keys(loadLedger().episodes)).toHaveLength(1);
    const again = createRoot(document.createElement("div"));
    await act(async () => { again.render(<Shell source={source} />); });
    expect(sent).toHaveLength(1);
    act(() => again.unmount());
  });

  it("keeps a failed delivery visible on the panel instead of retrying it every minute", async () => {
    mockIPC(command => { if (command === "notify_permission") return "granted"; if (command === "notify_send") throw new Error("denied"); return null; });
    const source: PacingSource = { read: async () => report(T0, [account({ pacing: alerting(T0) })]) };
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(<Shell source={source} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(PACING_EVERY_MS); });
    expect(host.textContent).toBe("ds-main: Runs out before reset · for 10m · notification not delivered");
    act(() => root.unmount());
  });

  it("does not poll at all when no pacing source is wired", async () => {
    saveLedger(EMPTY_LEDGER);
    const host = document.createElement("div");
    const root = createRoot(host);
    function Bare() { useNotifications(quietClient, "operator@mac"); return null; }
    await act(async () => { root.render(<Bare />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(5 * PACING_EVERY_MS); });
    expect(sent).toEqual([]);
    act(() => root.unmount());
  });

  it("polls only while the app is focused, and reads at once when focus returns", async () => {
    let reads = 0;
    const source: PacingSource = { read: async () => { reads += 1; return report(T0, []); } };
    focused = false;
    const root = createRoot(document.createElement("div"));
    await act(async () => { root.render(<Shell source={source} />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * PACING_EVERY_MS); });
    expect(reads).toBe(0);

    focused = true;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(reads).toBe(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * PACING_EVERY_MS); });
    expect(reads).toBe(3);

    focused = false;
    await act(async () => { window.dispatchEvent(new Event("blur")); });
    await act(async () => { await vi.advanceTimersByTimeAsync(3 * PACING_EVERY_MS); });
    expect(reads).toBe(3);
    act(() => root.unmount());
  });
});

describe("hubPacingSource", () => {
  it("reads GET /dispatcher/pacing for the project through the signed hub transport", async () => {
    const calls: { base: string; method: string; path: string }[] = [];
    const body = report(T0, [account({ pacing: alerting(T0) })]);
    const client = new HubClient("http://hub.test", async args => { calls.push(args); return { status: 200, body: JSON.stringify(body) }; });
    expect(await hubPacingSource(client, "trantor").read()).toEqual(body);
    expect(calls).toEqual([{ base: "http://hub.test", method: "GET", path: "/dispatcher/pacing?project=trantor", body: null }]);
  });

  it("rejects a body with no accounts list instead of handing it to reconcile", async () => {
    const client = new HubClient("http://hub.test", async () => ({ status: 200, body: JSON.stringify({ ok: true }) }));
    await expect(hubPacingSource(client, "trantor").read()).rejects.toThrow("no pacing report");
  });
});
