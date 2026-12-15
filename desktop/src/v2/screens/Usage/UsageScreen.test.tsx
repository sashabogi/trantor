// @vitest-environment happy-dom
// #13991: the screen renders real reads, says "no meter", drives panels from the range, and exports CSV.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HubClient, type BalancesReport, type HubHealth, type Learning } from "../../../shared/api/client";
import { UsageScreen } from "./index";
import { dayKey } from "./model";

// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const today = dayKey(Date.now());
const longAgo = "2020-01-01";
const learning = (): Learning => ({
  totals: { lessons: 0, guardrails: 0, turns: 0, failures: 0, failRate: 0, models: 0 },
  lessons: { global: [], byAgent: {}, byProject: {}, projects: ["trantor"] },
  agents: [{ agent: "codex", turns: 0, failures: 0, failRate: 0, models: ["m"], lastFailure: null,
    // the hub's per-day series, which the frozen type omits
    ...{ series: { failRate: [{ day: today, turns: 12, failures: 3 }, { day: longAgo, turns: 50, failures: 0 }] } } }],
  agentsByProject: {}, models: [], modelsByProject: {},
});

const report: BalancesReport = { ts: Date.now(), lowCount: 0, stale: false, entries: [
  { provider: "kimi", label: "Kimi", kind: "quota", ok: true, low: false, remainingPct: null, detail: "usage unread" },
  { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 36 },
] };

type Faults = { learning?: Error | "pending"; economics?: Error; balances?: Error };

function client(lastRowTs: number | null = Date.now(), learningData: Learning = learning(), faults: Faults = {}): HubClient {
  const c = new HubClient("http://127.0.0.1:1");
  const health: HubHealth = { ok: true, authMode: "off", peers: 0, messages: 0, streams: 0, telemetry: { lastRowTs, rows24h: lastRowTs ? 1 : 0 } };
  if (faults.economics) vi.spyOn(c, "economics").mockRejectedValue(faults.economics);
  else vi.spyOn(c, "economics").mockResolvedValue({ windows: {} });
  if (faults.learning === "pending") vi.spyOn(c, "learning").mockReturnValue(new Promise(() => {}));
  else if (faults.learning) vi.spyOn(c, "learning").mockRejectedValue(faults.learning);
  else vi.spyOn(c, "learning").mockResolvedValue(learningData);
  vi.spyOn(c, "health").mockResolvedValue(health);
  vi.spyOn(c, "tasks").mockResolvedValue([]);
  vi.spyOn(c, "peers").mockResolvedValue([]);
  if (faults.balances) vi.spyOn(c, "balances").mockRejectedValue(faults.balances);
  else vi.spyOn(c, "balances").mockResolvedValue(report);
  return c;
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { mockIPC(cmd => (cmd === "machine_id" ? "m1" : undefined)); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

async function mount(project = "", lastRowTs: number | null = Date.now(), learningData: Learning = learning(), faults: Faults = {}) {
  await act(async () => { root.render(<UsageScreen client={client(lastRowTs, learningData, faults)} project={project} onNavigate={() => {}} />); });
  await act(async () => { await new Promise(r => setTimeout(r, 0)); });
}
const click = (label: string) => act(() => { [...host.querySelectorAll("button")].find(b => b.textContent === label)?.click(); });

describe("UsageScreen", () => {
  it("renders no meter for Kimi and a balance for DeepSeek", async () => {
    await mount();
    const header = host.querySelector("[data-page-header]");
    expect(header?.querySelector("h1")?.textContent).toBe("Usage and costs");
    expect(header?.querySelector("p")?.textContent).toBe("Read from the hub's turn log, the Scrooge ledger and each provider's own meter.");
    expect(header?.textContent).not.toContain("READ FROM THE HUB");
    expect(header?.querySelector('[class*="brand-claude"]')).toBeNull();
    expect(host.querySelector('[data-plan="kimi"]')?.textContent).toContain("no meter");
    expect(host.querySelector('[data-plan="deepseek"]')?.textContent).toContain("$36.0");
  });

  it("drives the turns tile from the range pills", async () => {
    await mount();
    const turns = () => host.querySelector('[data-kpi="turns"]')?.textContent ?? "";
    expect(turns()).toContain("12");
    click("All time");
    expect(turns()).toContain("62");
    click("Today");
    expect(turns()).toContain("12");
  });

  it("drops the API value tile and marks economics n/a at ranges the hub does not serve", async () => {
    await mount();
    expect(host.querySelector('[data-kpi="api"]')).toBeNull();
    const spend = host.querySelector('[data-kpi="spend"]');
    expect(spend?.textContent).toContain("Unavailable for 14 days");
    expect(spend?.getAttribute("data-unavailable")).toBe("true");
    expect(spend?.textContent).not.toMatch(/\$0/);
    expect(host.querySelectorAll("[data-econ-unavailable]")).toHaveLength(1);
    expect(host.querySelector("[data-econ-unavailable]")?.textContent).toContain("14 days");
  });

  it("switches the daily chart to a table", async () => {
    await mount();
    click("View as table");
    expect(host.querySelector("table")?.textContent).toContain("DAY");
  });

  it("opens fleet-wide even when a project is active (#13984 drill)", async () => {
    await mount("trantor");
    expect(host.querySelector("[data-filter]")).toBeNull();
  });

  it("omits controls and insights for which the hub has no data", async () => {
    await mount();
    expect(host.textContent).not.toContain("Budgets and alerts");
    expect(host.textContent).not.toContain("By cause");
    expect(host.textContent).not.toContain("HOUR × WEEKDAY");
    expect(host.textContent).not.toMatch(/not wired/i);
    expect(host.textContent).toContain("CACHE AND CONTEXT");
  });

  it("says when the last turn was reported when the selected range is empty", async () => {
    const empty = { ...learning(), agents: [] };
    const lastRowTs = Date.parse("2026-11-20T12:30:00Z");
    await mount("", lastRowTs, empty);
    expect(host.querySelector("[data-empty-turns]")?.textContent).toBe(`No turns in this range. The last turn was reported ${new Date(lastRowTs).toLocaleString()}.`);
  });

  it("explains when no runner has ever reported a turn", async () => {
    const empty = { ...learning(), agents: [] };
    await mount("", 0, empty);
    expect(host.querySelector("[data-empty-turns]")?.textContent).toBe("No turns in this range. No runner has reported a turn to this hub.");
  });

  it("exports the by-agent CSV through a download", async () => {
    const created: Blob[] = [];
    URL.createObjectURL = (b: Blob | MediaSource) => { if (b instanceof Blob) created.push(b); return "blob:x"; };
    URL.revokeObjectURL = () => {};
    await mount();
    const exportBtn = [...host.querySelectorAll("button")].find(b => b.textContent === "Export CSV" && !b.disabled);
    await act(async () => { exportBtn?.click(); });
    expect(created).toHaveLength(1);
    expect(await created[0].text()).toContain("AGENT,VENDOR,MODELS,MACHINES,TURNS");
  });

  it("Export all says why it is off when nothing is recorded, and the plain-words copy has no jargon (#14268)", async () => {
    const empty: Learning = { ...learning(), agents: [], lessons: { global: [], byAgent: {}, byProject: {}, projects: [] } };
    await mount("", null, empty);
    const all = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "Export all");
    expect(all?.disabled).toBe(true);
    expect(all?.title).toBe("Nothing to export in this range");
    expect(host.textContent).not.toMatch(/non-zero|shown as unknown/);
  });

  it("the by-project name carries a title saying it filters (#14268)", async () => {
    await mount();
    const names = [...host.querySelectorAll<HTMLButtonElement>("button[aria-pressed]")].filter(b => b.title === "Filter everything to this project");
    for (const b of names) expect(b.title).toBeTruthy();
  });

  // ---- #14918: honest metrics and standard states --------------------------------------------
  it("a failed turn log is an error with Retry, and no turns, chart or table read as zero", async () => {
    await mount("", Date.now(), learning(), { learning: new Error("502 Bad Gateway") });
    const failed = host.querySelector("[data-turnlog-failed]");
    expect(failed?.querySelector('[role="alert"]')?.textContent).toContain("Turn log unavailable");
    expect(failed?.textContent).toContain("502 Bad Gateway");
    expect([...(failed?.querySelectorAll("button") ?? [])].map(b => b.textContent)).toContain("Retry");
    expect(host.querySelector('[data-kpi="turns"]')).toBeNull();
    expect(host.querySelector('[role="img"][data-chart-total]')).toBeNull();
    expect(host.textContent).not.toMatch(/not wired/i);
  });

  it("a turn log still loading shows a loading region, not empty success", async () => {
    await mount("", Date.now(), learning(), { learning: "pending" });
    expect(host.querySelector("[data-turnlog-loading] [aria-busy]")).not.toBeNull();
    expect(host.querySelector("[data-empty-turns]")).toBeNull();
    expect(host.querySelector('[data-kpi="turns"]')).toBeNull();
  });

  it("a failed economics read uses one range note instead of repeating the error on every tile", async () => {
    await mount("", Date.now(), learning(), { economics: new Error("economics timed out") });
    click("All time");
    for (const key of ["tokens", "spend", "saved"]) {
      const tile = host.querySelector(`[data-kpi="${key}"]`);
      expect(tile?.textContent).toContain("Unavailable for All time");
      expect(tile?.textContent).not.toContain("economics timed out");
    }
    expect(host.querySelectorAll("[data-econ-unavailable]")).toHaveLength(1);
    expect(host.querySelector("[data-econ-unavailable]")?.textContent).toContain("economics timed out");
  });

  it("a failed plans read is an inline error with Retry", async () => {
    await mount("", Date.now(), learning(), { balances: new Error("balances down") });
    const plans = host.querySelector('section[aria-label="Plans and balances"]');
    expect(plans?.querySelector('[role="alert"]')?.textContent).toContain("Plans unavailable");
    expect([...(plans?.querySelectorAll("button") ?? [])].some(b => b.textContent === "Retry")).toBe(true);
  });

  it("the wasted-turns ring carries the failure share, and is unavailable with no turns", async () => {
    await mount();
    expect(host.querySelector('[data-kpi="wasted"] [data-ring]')?.getAttribute("aria-label")).toBe("Failure rate 25 percent");
    await act(async () => { root.unmount(); });
    root = createRoot(host);
    await mount("", 0, { ...learning(), agents: [] });
    expect(host.querySelector('[data-kpi="wasted"] [data-ring]')?.getAttribute("aria-label")).toBe("Failure rate unavailable");
    expect(host.querySelector('[data-kpi="wasted"]')?.textContent).toContain("no failure rate");
  });

  it("the turns sparkline names the same total as the tile", async () => {
    await mount();
    const spark = host.querySelector('[data-kpi="turns"] svg[data-spark]');
    expect(spark?.getAttribute("role")).toBe("img");
    expect(spark?.getAttribute("aria-label")).toContain("total 12");
    expect(host.querySelector('[data-kpi="turns"]')?.textContent).toContain("12");
  });

  it("All time with history older than the chart window still draws today and says the chart is clipped", async () => {
    await mount();
    click("All time");
    expect(host.querySelector('[data-kpi="turns"]')?.textContent).toContain("62");
    expect(host.querySelector('[role="img"][data-chart-total]')?.getAttribute("data-chart-total")).toBe("12");
    expect(host.textContent).toContain("chart shows the last 120 days");
  });

  it("the chart and its table agree on the total and unit", async () => {
    await mount();
    const chart = host.querySelector('[role="img"][data-chart-total]');
    expect(chart?.getAttribute("data-chart-total")).toBe("12");
    expect(chart?.getAttribute("aria-label")).toContain("turns");
    click("View as table");
    const table = host.querySelector("table");
    expect(table?.querySelector("caption")?.textContent).toContain("turns");
    const sum = [...(table?.querySelectorAll("tbody tr") ?? [])].reduce((acc, tr) => acc + Number(tr.lastElementChild?.textContent?.replace(/,/g, "") ?? 0), 0);
    expect(sum).toBe(12);
  });

  it("View as table is a visible, focusable button that reports its pressed state", async () => {
    await mount();
    const toggle = [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.textContent === "View as table");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    expect(toggle?.tabIndex).not.toBe(-1);
    click("View as table");
    expect([...host.querySelectorAll("button")].find(b => b.textContent === "View as chart")?.getAttribute("aria-pressed")).toBe("true");
  });

  it("a filter is removed through a named control", async () => {
    await mount();
    act(() => { [...host.querySelectorAll<HTMLButtonElement>("button")].find(b => b.title === "Filter everything to this agent")?.click(); });
    const remove = host.querySelector<HTMLButtonElement>('button[data-filter="agent"]');
    expect(remove?.getAttribute("aria-label")).toBe("Remove filter agent: codex");
    act(() => { remove?.click(); });
    expect(host.querySelector("[data-filter]")).toBeNull();
  });
});
