// @vitest-environment happy-dom
// #v2-F: the 2.0 footer shows the classic chip data, machine health, and the hub state; the wired
// version reads the real /balances and /machines/health endpoints.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mockIPC, clearMocks } from "@tauri-apps/api/mocks";
import { HubClient, type BalancesReport } from "../../shared/api/client";
import { BottomBar, PlansBar } from "./BottomBar";
import { balancesReadLine } from "./useBalances";
// SAFETY: React's test-only flag enables act warnings for this DOM fixture.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GiB = 2 ** 30;
const report = (): BalancesReport => ({ ts: Date.now(), lowCount: 0, stale: false, entries: [
  { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 14 },
] });
const machines = () => ({ machines: [{ machine: "remotehost", cpuPct: 8, memUsed: 35 * GiB, memTotal: 63 * GiB, ts: Date.now() }], staleAfterMs: 90_000 });

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

describe("PlansBar", () => {
  // #14516 follow-up (2.1.65 drill at 1200 wide): the bar clipped after DeepSeek. Chips compact to their
  // mark and value before the lane clips, and a wider window brings the names back.
  it("compacts chips to mark and value when they do not fit, and restores names when there is room", async () => {
    let footerWidth = 800;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "FOOTER" ? footerWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-bar-chips") ? 900 : 0;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(100);
    await act(async () => { root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={machines()} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />); });
    const chip = () => host.querySelector<HTMLButtonElement>("[data-chip]");
    expect(host.querySelector("footer")?.hasAttribute("data-compact")).toBe(true);
    // The ring's SVG <title> carries the name for assistive tech; the visible text is the value alone.
    const visible = (el: HTMLElement | null | undefined) => [...(el?.childNodes ?? [])].filter(node => !(node instanceof Element && node.tagName.toLowerCase() === "svg")).map(node => node.textContent).join("");
    expect(visible(chip())).not.toContain("DeepSeek");
    expect(visible(chip())).toContain("$14");
    expect(chip()?.getAttribute("aria-label")).toMatch(/^DeepSeek \$14/);
    footerWidth = 1400;
    await act(async () => { window.dispatchEvent(new Event("resize")); });
    expect(host.querySelector("footer")?.hasAttribute("data-compact")).toBe(false);
    expect(chip()?.textContent).toContain("DeepSeek");
  });

  it("keeps seven chips and two machines on one row at 1280px, shortening details only after chips", async () => {
    let footerWidth = 1280;
    const detailWidths = new Map([["meter", 40], ["memory", 150], ["history", 100]]);
    const machineWidth = (element: HTMLElement) => 500 + [...element.querySelectorAll<HTMLElement>("[data-machine-detail]")]
      .reduce((width, detail) => width + (detail.style.display === "none" ? 0 : detailWidths.get(detail.dataset.machineDetail ?? "") ?? 0), 0);
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.tagName === "FOOTER" ? footerWidth : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-bar-machines") ? machineWidth(this) : 1500;
    });
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.hasAttribute("data-bar-machines") ? Math.min(machineWidth(this), parseFloat(this.style.maxWidth)) : 24;
    });
    const balances = { ...report(), entries: ["deepseek", "openai", "anthropic", "kimi", "minimax", "openrouter", "groq"]
      .map(provider => ({ provider, label: provider, kind: "prepaid" as const, ok: true, low: false, remaining: 14 })) };
    const health = { ...machines(), machines: [...machines().machines, { machine: "MacBook-Example", cpuPct: 1746, memUsed: 31.4 * GiB, memTotal: 32 * GiB, ts: Date.now() }] };
    await act(async () => root.render(<PlansBar report={balances} failure={null} refreshError={null} machines={health} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const footer = host.querySelector("footer");
    const readout = host.querySelector<HTMLElement>("[data-bar-machines]");
    expect(host.querySelectorAll("[data-chip]")).toHaveLength(7);
    expect(host.querySelectorAll("[data-machine]")).toHaveLength(2);
    expect(readout?.textContent).toContain("Load 1746%");
    expect(footer?.className).toContain("flex-nowrap");
    expect(footer?.classList.contains("flex-wrap")).toBe(false);
    expect(readout?.className).toContain("flex-nowrap");
    expect(readout?.className).toContain("shrink-0");
    expect(readout?.className).toContain("ml-auto");
    expect(readout?.parentElement).toBe(footer);
    expect(host.querySelector<HTMLElement>("[data-bar-chips]")?.style.overflowX).toBe("auto");
    const hidden = (kind: string) => [...host.querySelectorAll<HTMLElement>(`[data-machine-detail="${kind}"]`)].every(detail => detail.style.display === "none");
    for (const [width, meter, memory, history] of [
      [1280, false, false, false], [1050, true, false, false],
      [900, true, true, false], [650, true, true, true], [1280, false, false, false],
    ] as const) {
      footerWidth = width;
      await act(async () => window.dispatchEvent(new Event("resize")));
      expect(hidden("meter")).toBe(meter);
      expect(hidden("memory")).toBe(memory);
      expect(hidden("history")).toBe(history);
    }
    expect(readout?.textContent).toContain("Memory 31.4/32.0 GiB");
  });

  it("renders a plan chip, the machine line and hub connected", () => {
    const onOpenUsage = vi.fn();
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={machines()} spinning={false} onRefresh={() => {}} onOpenUsage={onOpenUsage} />));
    const footer = host.querySelector('footer[aria-label="Plans and balances"]');
    expect(footer).not.toBeNull();
    const chip = host.querySelector<HTMLButtonElement>("[data-chip]");
    expect(chip?.textContent).toContain("DeepSeek");
    expect(chip?.textContent).toContain("$14");
    act(() => chip?.click());
    expect(onOpenUsage).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-machine="remotehost"]')?.textContent).toContain("Load 8% · Memory 35.0/63.0 GiB");
    expect(host.textContent).toContain("hub connected");
  });

  it("says when usage is unavailable instead of inventing numbers", () => {
    act(() => root.render(<PlansBar report={null} failure="not enrolled" refreshError={null} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    expect(host.querySelector('[role="status"]')?.textContent).toBe("usage unavailable: not enrolled");
    expect(host.textContent).toContain("hub unreachable");
    expect(host.querySelector("[data-chip]")).toBeNull();
  });

  it("says how old the numbers are beside the chips AND in the tooltip when the snapshot is stale (#14055)", () => {
    const old = { ...report(), ts: Date.now() - 35 * 60 * 1000 };
    act(() => root.render(<PlansBar report={old} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toBe("as of 35m ago");
    expect(why?.getAttribute("title")).toContain("as of 35m ago");
    expect(host.querySelector<HTMLButtonElement>("[data-chip]")?.getAttribute("title")).toContain("as of 35m ago");
    expect(host.querySelector<HTMLElement>("[data-bar-chips]")?.style.opacity).toBe("0.55");
  });

  it("shows the refresh error beside the chips instead of only dimming (#14055)", () => {
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError="trantor balances: Kimi 401 unauthorized" machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toBe("refresh failed: trantor balances: Kimi 401 unauthorized");
    expect(why?.getAttribute("title")).toContain("Kimi 401 unauthorized");
  });

  it("keeps a long refresh error on one bounded line, whole message in the tooltip", () => {
    const blob = `provider failed\n${"x".repeat(400)}`;
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={blob} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect((why?.textContent ?? "").length).toBeLessThanOrEqual(120);
    expect(why?.getAttribute("title")).toContain("provider failed");
    expect(why?.getAttribute("title")).toContain("xxx");
  });

  it("keeps the chips in their own scrolling lane and the machine readout non-shrinking (#13984 drill)", () => {
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={machines()} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const chips = host.querySelector<HTMLElement>("[data-bar-chips]");
    const readout = host.querySelector<HTMLElement>("[data-bar-machines]");
    expect(chips?.style.minWidth).toMatch(/^0(px)?$/);
    expect(chips?.style.overflowX).toBe("auto");
    expect(chips?.style.flexWrap).toBe("nowrap");
    // The readout stays on the footer row while the chip lane gives up width.
    expect(readout?.className).toContain("flex-nowrap");
    expect(host.querySelector("footer")?.className).toContain("flex-nowrap");
    expect(readout?.className).toContain("ml-auto");
    expect(chips?.contains(readout)).toBe(false);
  });

  it("renders per-window age on Claude chips and greys only windows older than 30 minutes (#15114)", () => {
    const now = Date.now();
    const claudeReport = {
      ts: now,
      lowCount: 0,
      stale: false,
      entries: [
        {
          provider: "claude",
          label: "Claude",
          kind: "windows" as const,
          ok: true,
          low: false,
          windows: [
            { name: "7d", usedPct: 49, resetsAt: now + 5 * 86400e3 + 30_000, observedAt: now - 3 * 60_000 },
            { name: "Fable", usedPct: 40, resetsAt: now + 5 * 86400e3 + 30_000, scoped: true, observedAt: now - 45 * 60_000 },
          ],
        },
        { provider: "deepseek", label: "DeepSeek", kind: "prepaid" as const, ok: true, low: false, remaining: 14 },
      ],
    };
    act(() => root.render(<PlansBar report={claudeReport} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const claudeChip = host.querySelector<HTMLButtonElement>('[data-chip="claude"]');
    const weekly = claudeChip?.querySelector<HTMLElement>('[data-window="7d"]');
    const fable = claudeChip?.querySelector<HTMLElement>('[data-window="Fable"]');
    expect(weekly?.textContent).toBe("49% used 5d · 3m ago");
    expect(weekly?.hasAttribute("data-stale")).toBe(false);
    expect(weekly?.style.opacity).toBe("");
    expect(fable?.textContent).toBe("40% used Fable · 45m ago");
    expect(fable?.getAttribute("data-stale")).toBe("true");
    expect(fable?.style.opacity).toBe("0.55");
    expect(fable?.style.color).toBe("var(--v2-faint)");
    expect(claudeChip?.hasAttribute("data-stale")).toBe(false);
    expect(claudeChip?.getAttribute("title")).toContain("45m ago, stale");
    expect(host.querySelector<HTMLElement>("[data-bar-chips]")?.style.opacity).toBe("");

    const allStaleReport = {
      ...claudeReport,
      entries: [
        {
          provider: "claude",
          label: "Claude",
          kind: "windows" as const,
          ok: true,
          low: false,
          windows: [
            { name: "7d", usedPct: 49, resetsAt: now + 5 * 86400e3 + 30_000, observedAt: now - 35 * 60_000 },
            { name: "Fable", usedPct: 40, scoped: true, observedAt: now - 45 * 60_000 },
          ],
        },
      ],
    };
    act(() => root.render(<PlansBar report={allStaleReport} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const staleChip = host.querySelector<HTMLButtonElement>('[data-chip="claude"]');
    expect(staleChip?.getAttribute("data-stale")).toBe("true");
    expect(staleChip?.querySelector('[data-window="7d"]')?.getAttribute("data-stale")).toBe("true");
    expect(staleChip?.querySelector('[data-window="Fable"]')?.getAttribute("data-stale")).toBe("true");
  });

  it("has a labelled refresh control", () => {
    const onRefresh = vi.fn();
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={onRefresh} onOpenUsage={() => {}} />));
    const btn = host.querySelector<HTMLButtonElement>('button[aria-label="Refresh plans and balances"]');
    expect(btn?.title).toBe("Re-query every provider now");
    act(() => btn?.click());
    expect(onRefresh).toHaveBeenCalledOnce();
  });
});

describe("BottomBar wiring", () => {
  it("reads balances by machine id and machine health from the hub", async () => {
    const paths: string[] = [];
    mockIPC((command, args) => {
      if (command === "machine_id") return "MacBook-Test";
      if (command !== "hub_request") return null;
      // SAFETY: hub_request args are { base, method, path, body } by the client's own transport.
      const { path } = args as { path: string };
      paths.push(path);
      if (path === "/machines/health") return { status: 200, body: JSON.stringify(machines()) };
      return { status: 200, body: JSON.stringify(report()) };
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    expect(paths).toContain("/balances?machine=MacBook-Test");
    expect(paths).toContain("/machines/health");
    expect(host.querySelector("[data-chip]")?.textContent).toContain("DeepSeek");
    expect(host.querySelector('[data-machine="remotehost"]')).not.toBeNull();
  });

  // #14055 — a snapshot over 10 minutes old triggers the CLI refetch on mount; when that refresh
  // FAILS, the error is kept (never swallowed) and the bar says so beside the chips.
  it("keeps the balances_refresh failure and shows it when the mount refetch fails", async () => {
    const staleOnArrival = { ...report(), ts: Date.now() - 20 * 60 * 1000 };
    mockIPC((command, args) => {
      if (command === "machine_id") return "MacBook-Test";
      if (command === "balances_refresh") throw new Error("trantor balances: Kimi 401 unauthorized");
      if (command === "hub_request") {
        // SAFETY: hub_request args are { base, method, path, body } by the client's own transport.
        const { path } = args as { path: string };
        return { status: 200, body: JSON.stringify(path === "/machines/health" ? machines() : staleOnArrival) };
      }
      return null;
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toContain("refresh failed: trantor balances: Kimi 401 unauthorized");
    // 20 minutes old is past the refetch threshold but under the 30-minute dim: no fake "as of".
    expect(why?.textContent).not.toContain("as of");
    expect(host.querySelector("[data-chip]")?.textContent).toContain("DeepSeek");
  });
});

// #14055 — since 2.1.62 app-trace.log had no "balances refresh" line: the Rust trace only runs on
// the CLI refetch, which a fresh remotehost snapshot never triggers. Every read now traces its result.
describe("balances refresh trace (#14055)", () => {
  const now = 1_800_000_000_000;
  it("names a fresh read, a stale read and a failed read on one bounded line", () => {
    expect(balancesReadLine({ report: { ...report(), ts: now - 3 * 60_000 } }, now)).toBe("balances refresh: read ok age=3m entries=1");
    expect(balancesReadLine({ report: { ...report(), ts: now - 35 * 60_000 } }, now)).toBe("balances refresh: read stale age=35m entries=1");
    expect(balancesReadLine({ error: "hub 502\nstack" }, now)).toBe("balances refresh: read error: hub 502");
    const long = balancesReadLine({ error: "x".repeat(600) }, now);
    expect(long.length).toBeLessThan(280);
  });

  async function tracedLines(hub: (path: string) => { status: number; body: string }, refresh?: () => null) {
    const lines: string[] = [];
    mockIPC((command, args) => {
      if (command === "machine_id") return "MacBook-Test";
      if (command === "app_log") {
        // SAFETY: app_log args are { line } by the hook's own call.
        lines.push((args as { line: string }).line);
        return null;
      }
      if (command === "balances_refresh") return refresh?.() ?? null;
      if (command !== "hub_request") return null;
      // SAFETY: hub_request args are { base, method, path, body } by the client's own transport.
      return hub((args as { path: string }).path);
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    return lines.filter(l => l.startsWith("balances refresh:"));
  }

  it("writes one line per read even when the snapshot is fresh and no CLI refetch runs", async () => {
    const lines = await tracedLines(path => ({ status: 200, body: JSON.stringify(path === "/machines/health" ? machines() : report()) }));
    expect(lines).toEqual(["balances refresh: read ok age=0m entries=1"]);
  });

  it("traces a stale read and shows how old the numbers are beside the chips and in the tooltip", async () => {
    const old = { ...report(), ts: Date.now() - 45 * 60_000 };
    const lines = await tracedLines(path => ({ status: 200, body: JSON.stringify(path === "/machines/health" ? machines() : old) }),
      () => { throw new Error("trantor balances: Kimi 401 unauthorized"); });
    expect(lines[0]).toBe("balances refresh: read stale age=45m entries=1");
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toBe("refresh failed: trantor balances: Kimi 401 unauthorized");
    expect(why?.getAttribute("title")).toContain("Kimi 401 unauthorized");
    expect(why?.getAttribute("title")).toContain("as of 45m ago");
  });

  it("traces a failed read and the bar names the error", async () => {
    const lines = await tracedLines(path => path === "/machines/health"
      ? { status: 200, body: JSON.stringify(machines()) }
      : { status: 503, body: JSON.stringify({ error: "snapshot unavailable" }) });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^balances refresh: read error: /);
    expect(host.textContent).toContain("usage unavailable:");
  });
});

describe("local hub line (#14322)", () => {
  const st = (state: "running" | "started" | "remote" | "no_cli" | "failed", detail: string | null = null) =>
    ({ state: { state, detail, logPath: "/Users/x/.agent-bus/hub.log" }, starting: false, retry: vi.fn() });
  const bar = (localHub: Parameters<typeof PlansBar>[0]["localHub"], onSetup = vi.fn()) => {
    act(() => root.render(<PlansBar report={null} failure={null} refreshError={null} machines={null} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} localHub={localHub} onSetup={onSetup} />));
    return onSetup;
  };
  const line = () => host.querySelector<HTMLElement>("[data-local-hub]");

  it("says the hub is starting", () => {
    bar({ state: null, starting: true, retry: vi.fn() });
    expect(line()?.textContent).toBe("Starting local hub…");
  });

  it("says the hub is running whether it was started or already there", () => {
    bar(st("started"));
    expect(line()?.textContent).toBe("Local hub running");
    bar(st("running"));
    expect(line()?.textContent).toBe("Local hub running");
  });

  it("shows nothing for a remote hub or no answer yet", () => {
    bar(st("remote"));
    expect(line()).toBeNull();
    bar({ state: null, starting: false, retry: vi.fn() });
    expect(line()).toBeNull();
  });

  it("names the log path on failure and Retry calls retry", () => {
    const hub = st("failed", "exited early");
    bar(hub);
    expect(line()?.textContent).toContain("/Users/x/.agent-bus/hub.log");
    act(() => line()?.querySelector("button")?.click());
    expect(hub.retry).toHaveBeenCalledOnce();
  });

  it("a missing CLI hands off to the setup step instead of erroring", () => {
    const onSetup = bar(st("no_cli"));
    expect(line()?.textContent).toContain("needs the trantor CLI");
    act(() => line()?.querySelector("button")?.click());
    expect(onSetup).toHaveBeenCalledOnce();
  });
});
