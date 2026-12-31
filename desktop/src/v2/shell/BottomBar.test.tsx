import { mockLegacyInboxIPC as mockIPC } from "../../features/inbox/legacyInbox.testkit";
// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks } from "@tauri-apps/api/mocks";
import { HubClient, type BalancesReport, type MachinesHealthReport, type Peer } from "../../shared/api/client";
import { BRAND_PATHS, BRAND_SVGS } from "../../features/fleet/brands";
import { SAMPLE_RENTED_MACHINE } from "../../features/fleet/machinesViewModel";
import type { RankedSeat } from "../../shared/attention";
import type { Machine } from "../../features/machines/api";
import { BottomBar, MACHINE_LOAD_WARN_PCT, MACHINE_MEM_WARN_PCT, machineWarning, PlansBar } from "./BottomBar";
import { balancesReadLine, type PlansReport } from "./useBalances";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GiB = 2 ** 30;
const report = (): BalancesReport => ({
  ts: Date.now(),
  lowCount: 0,
  stale: false,
  entries: [
    { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 14 },
  ],
});
const oneMachine = (): MachinesHealthReport => ({
  machines: [{ machine: "linuxbox", cpuPct: 8, memUsed: 35 * GiB, memTotal: 63 * GiB, ts: Date.now() }],
  staleAfterMs: 90_000,
});
const threeMachines = (now = Date.now()): MachinesHealthReport => ({
  machines: [
    { machine: "studio-mac", cpuPct: 18, memUsed: 14 * GiB, memTotal: 32 * GiB, ts: now },
    { machine: "linuxbox", cpuPct: 13, memUsed: 38 * GiB, memTotal: 64 * GiB, ts: now },
    { machine: "mini-box", cpuPct: 4, memUsed: 6 * GiB, memTotal: 16 * GiB, ts: now },
  ],
  staleAfterMs: 90_000,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); clearMocks(); vi.restoreAllMocks(); });

describe("PlansBar", () => {
  it.each(["claude", "codex", "glm", "kimi", "deepseek", "openrouter", "qwen", "local"])(
    "renders the %s provider mark in its chip and Usage row (#16312)", provider => {
      const plans: PlansReport = {
        ...report(),
        entries: [{ provider, label: provider, kind: "windows", ok: true, low: false,
          windows: [{ name: "7d", usedPct: 33 }] }],
      };
      act(() => root.render(<PlansBar report={plans} failure={null} refreshError={null} machines={oneMachine()} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
      const chip = host.querySelector(`[data-chip="${provider}"]`);
      const expectMark = (container: Element | null) => {
        expect(container).not.toBeNull();
        if (provider === "local") {
          expect(container?.querySelector("[data-brand] svg")).toBeNull();
          expect(container?.querySelector("span.rounded-full")?.textContent).toBe("LO");
        } else {
          const svg = container?.querySelector("[data-brand] svg");
          expect(svg).not.toBeNull();
          if (BRAND_SVGS[provider]) {
            const expected = document.createElement("div");
            expected.innerHTML = BRAND_SVGS[provider];
            expect(svg?.outerHTML).toBe(expected.querySelector("svg")?.outerHTML);
          } else {
            expect(svg?.querySelector("path")?.getAttribute("d")).toBe(BRAND_PATHS[provider]);
          }
        }
      };
      expectMark(chip);
      expect(chip?.className).toContain("gap-[7px]");
      expect(chip?.querySelector(`[data-bar-meter="${provider}"]`)).not.toBeNull();
      act(() => host.querySelector<HTMLButtonElement>("[data-bar-chips]")?.click());
      expectMark(host.querySelector(`[data-usage-row="${provider}"]`));
    },
  );

  it("fits 3 machines on one 26px line as small signs in place of hosts and warning summaries", () => {
    const now = Date.now();
    const multi: PlansReport = {
      ts: now,
      lowCount: 0,
      stale: false,
      entries: [
        {
          provider: "claude",
          label: "Claude",
          kind: "windows",
          ok: true,
          low: false,
          windows: [
            { name: "7d", usedPct: 33, resetsAt: now + 3 * 86400e3 },
            { name: "Fable", usedPct: 16, scoped: true },
          ],
        },
        { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 9.5 },
      ],
    };
    act(() => root.render(
      <PlansBar
        report={multi}
        failure={null}
        refreshError={null}
        machines={threeMachines(now)}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={() => {}}
      />,
    ));
    const footer = host.querySelector<HTMLElement>('footer[aria-label="Plans and balances"]');
    expect(footer).not.toBeNull();
    expect(footer?.className).toContain("h-[26px]");
    expect(footer?.className).toContain("flex-nowrap");
    expect(footer?.className).not.toContain("v2-mono");
    expect(footer?.querySelector('[data-chip="claude"] .tabular-nums')).not.toBeNull();
    expect(footer?.querySelector("[data-machine]")).toBeNull();
    expect(footer?.querySelector("[data-bar-hosts]")).toBeNull();
    expect([...(footer?.querySelectorAll("[data-bar-machine]") ?? [])].map(el => el.getAttribute("data-bar-machine")))
      .toEqual(["studio-mac", "linuxbox", "mini-box"]);
    expect(footer?.querySelector("[data-bar-machine-metric]")).toBeNull();
    expect(footer?.querySelector('[data-bar-meter="claude"]')).not.toBeNull();
    expect(footer?.querySelector('[data-bar-meter="deepseek"]')).toBeNull();
    expect(footer?.textContent).not.toContain("Claude");
    expect(footer?.textContent).not.toContain("DeepSeek");
    expect(footer?.textContent).toContain("$9.5");
    expect(footer?.querySelector('[data-chip="deepseek"]')?.getAttribute("title")).toContain("DeepSeek");
    expect(footer?.querySelector("[data-bar-hub]")?.textContent).toBe("hub");
  });

  it("enforces warning item thresholds for load, memory, offline and multiple busy hosts", () => {
    const now = Date.now();
    expect(MACHINE_LOAD_WARN_PCT).toBe(100);
    expect(MACHINE_MEM_WARN_PCT).toBe(85);

    expect(machineWarning(threeMachines(now), now)).toBeNull();

    const highLoad: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "studio-mac", cpuPct: 142, memUsed: 10 * GiB, memTotal: 32 * GiB, ts: now },
        { machine: "linuxbox", cpuPct: 12, memUsed: 20 * GiB, memTotal: 64 * GiB, ts: now },
      ],
    };
    expect(machineWarning(highLoad, now)?.label).toBe("studio-mac 142%");

    const highMem: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "linuxbox", cpuPct: 20, memUsed: 58 * GiB, memTotal: 64 * GiB, ts: now },
      ],
    };
    expect(machineWarning(highMem, now)?.label).toBe("linuxbox 91% mem");

    const offline: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "linuxbox", cpuPct: 10, memUsed: 10 * GiB, memTotal: 64 * GiB, ts: now - 120_000 },
      ],
    };
    expect(machineWarning(offline, now)?.label).toBe("linuxbox offline");

    const multiBusy: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "studio-mac", cpuPct: 210, memUsed: 10 * GiB, memTotal: 32 * GiB, ts: now },
        { machine: "linuxbox", cpuPct: 10, memUsed: 60 * GiB, memTotal: 64 * GiB, ts: now },
      ],
    };
    expect(machineWarning(multiBusy, now)?.label).toBe("2 busy");

    act(() => root.render(
      <PlansBar
        report={report()}
        failure={null}
        refreshError={null}
        machines={highLoad}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={() => {}}
      />,
    ));
    expect(host.querySelector('[data-bar-machine="studio-mac"]')?.textContent).toContain("142%");
  });

  it("marks any machine whose disk is under 7%, before load, memory and silence (#19119)", () => {
    const now = Date.now();
    const box = (machine: string, freePct: number, over = {}) =>
      ({ machine, cpuPct: 12, memUsed: 10 * GiB, memTotal: 64 * GiB, diskFree: freePct * GiB, diskTotal: 100 * GiB, ts: now, ...over });
    const bar = (...machines: MachinesHealthReport["machines"]): MachinesHealthReport => ({ staleAfterMs: 90_000, machines });

    expect(machineWarning(bar(box("linuxbox", 7), box("studio-mac", 12)), now)).toBeNull();
    expect(machineWarning(bar(box("linuxbox", 50, { cpuPct: 300 }), box("studio-mac", 4)), now))
      .toEqual({ full: true, label: "studio-mac disk 4% free", title: "studio-mac disk: 4.0 GB free, 4%, linuxbox load 300%" });
    expect(machineWarning(bar(box("linuxbox", 3, { ts: now - 120_000 })), now)?.label).toBe("linuxbox disk 3% free");
    expect(machineWarning(bar(box("linuxbox", 3), box("studio-mac", 4)), now)?.label).toBe("2 disks almost full");
    expect(machineWarning(bar(box("linuxbox", 3, { ts: now - 25 * 3_600_000 })), now)).toBeNull();

    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={bar(box("studio-mac", 4))} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    const mark = host.querySelector<HTMLButtonElement>('[data-bar-machine="studio-mac"]');
    expect(mark?.querySelector<HTMLElement>("[data-bar-machine-metric]")?.style.color).toBe("var(--v2-bad)");
    act(() => mark?.click());
    const row = host.querySelector('[data-machine-row="studio-mac"]');
    expect(row?.querySelector("[data-machine-disk]")?.textContent).toContain("4.0 GB free, 4%");
    expect(row?.querySelector("[data-machine-state]")?.textContent).toBe("full");
  });

  it("opens Usage popover worst-first, expands/collapses rows, links to Usage and costs, and closes on Escape/outside click", () => {
    const now = Date.now();
    const onOpenUsage = vi.fn();
    const multi: PlansReport = {
      ts: now - 120_000,
      lowCount: 0,
      stale: false,
      entries: [
        { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, low: false, remaining: 9.5 },
        {
          provider: "claude",
          label: "Claude",
          kind: "windows",
          ok: true,
          low: false,
          plan: "Max",
          via: "studio-mac",
          windows: [
            { name: "7d", usedPct: 33, resetsAt: now + 3 * 86400e3 },
            { name: "Fable", usedPct: 16, scoped: true },
          ],
        },
      ],
    };
    act(() => root.render(
      <PlansBar
        report={multi}
        failure={null}
        refreshError={null}
        machines={oneMachine()}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={onOpenUsage}
      />,
    ));
    const trigger = host.querySelector<HTMLButtonElement>("[data-bar-chips]");
    expect(trigger?.getAttribute("aria-expanded")).toBe("false");
    act(() => trigger?.click());
    expect(trigger?.getAttribute("aria-expanded")).toBe("true");

    const pop = host.querySelector('[data-popover="usage"]');
    expect(pop).not.toBeNull();
    const rowIds = [...pop!.querySelectorAll("[data-usage-row]")].map(el => el.getAttribute("data-usage-row"));
    expect(rowIds).toEqual(["claude", "deepseek"]);

    const claudeBtn = pop!.querySelector<HTMLButtonElement>('[data-usage-row="claude"] button');
    expect(claudeBtn?.getAttribute("aria-expanded")).toBe("false");
    act(() => claudeBtn?.click());
    expect(claudeBtn?.getAttribute("aria-expanded")).toBe("true");
    const detail = pop!.querySelector('[data-usage-detail="claude"]');
    expect(detail?.textContent).toContain("33% used");
    expect(detail?.textContent).toContain("16% used");
    expect(detail?.textContent).toContain("Max");
    expect(detail?.textContent).toContain("studio-mac");

    act(() => claudeBtn?.click());
    expect(claudeBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(pop!.querySelector('[data-usage-detail="claude"]')).toBeNull();

    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector('[data-popover="usage"]')).toBeNull();

    act(() => trigger?.click());
    const link = [...host.querySelectorAll<HTMLButtonElement>('[data-popover="usage"] button')].find(b => b.textContent === "Usage and costs");
    act(() => link?.click());
    expect(onOpenUsage).toHaveBeenCalledOnce();
    expect(host.querySelector('[data-popover="usage"]')).toBeNull();

    act(() => trigger?.click());
    act(() => host.querySelector<HTMLElement>('[data-popover-backdrop="usage"]')?.click());
    expect(host.querySelector('[data-popover="usage"]')).toBeNull();
  });

  it("opens Machines popover busiest-first, expands rows with sparkline, memory, seats and versions, and closes on Escape/outside click", () => {
    const now = Date.now();
    const peers: Peer[] = [
      { session: "codex-9", machine: "linuxbox", kind: "agent" },
      { session: "glm-7", machine: "linuxbox", kind: "agent" },
    ];
    const machineList: Machine[] = [
      { label: "linuxbox", name: "linuxbox", ssh: "dev@linuxbox", versions: "trantor 0.18.201 · herdr 0.9.5" },
    ];
    const first: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "studio-mac", cpuPct: 12, memUsed: 10 * GiB, memTotal: 32 * GiB, ts: now },
        { machine: "linuxbox", cpuPct: 45, memUsed: 38 * GiB, memTotal: 64 * GiB, ts: now },
      ],
    };
    const second: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: "studio-mac", cpuPct: 14, memUsed: 10 * GiB, memTotal: 32 * GiB, ts: now + 30_000 },
        { machine: "linuxbox", cpuPct: 140, memUsed: 38 * GiB, memTotal: 64 * GiB, ts: now + 30_000 },
      ],
    };
    act(() => root.render(
      <PlansBar report={report()} failure={null} refreshError={null} machines={first} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} peers={peers} machineList={machineList} />,
    ));
    act(() => root.render(
      <PlansBar report={report()} failure={null} refreshError={null} machines={second} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} peers={peers} machineList={machineList} />,
    ));

    const signBtn = host.querySelector<HTMLButtonElement>('[data-bar-machine="linuxbox"]');
    act(() => signBtn?.click());
    const pop = host.querySelector('[data-popover="machines"]');
    expect(pop).not.toBeNull();
    const rowIds = [...pop!.querySelectorAll("[data-machine-row]")].map(el => el.getAttribute("data-machine-row"));
    expect(rowIds).toEqual(["linuxbox", "studio-mac"]);

    const linuxBtn = pop!.querySelector<HTMLButtonElement>('[data-machine-row="linuxbox"] button');
    expect(linuxBtn?.getAttribute("aria-expanded")).toBe("false");
    act(() => linuxBtn?.click());
    expect(linuxBtn?.getAttribute("aria-expanded")).toBe("true");
    const detail = pop!.querySelector('[data-machine-detail="linuxbox"]');
    expect(detail?.querySelector("polyline")?.getAttribute("points")?.split(" ")).toHaveLength(2);
    expect(detail?.textContent).toContain("38.0 of 64.0 GiB");
    expect(detail?.textContent).toContain("codex-9, glm-7");
    expect(detail?.textContent).toContain("trantor 0.18.201 · herdr 0.9.5");

    act(() => linuxBtn?.click());
    expect(linuxBtn?.getAttribute("aria-expanded")).toBe("false");

    act(() => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(host.querySelector('[data-popover="machines"]')).toBeNull();

    act(() => host.querySelector<HTMLButtonElement>('[data-bar-machine="studio-mac"]')?.click());
    expect(host.querySelector('[data-popover="machines"]')).not.toBeNull();
    act(() => host.querySelector<HTMLElement>('[data-popover-backdrop="machines"]')?.click());
    expect(host.querySelector('[data-popover="machines"]')).toBeNull();
  });

  it("lists the machine that is away last, however busy it was", () => {
    const now = Date.now();
    const beat = (machine: string, cpuPct: number, ts: number) => ({ machine, cpuPct, memUsed: 10 * GiB, memTotal: 32 * GiB, ts });
    const machines: MachinesHealthReport = { staleAfterMs: 90_000,
      machines: [beat("old-mac", 99, now - 600_000), beat("studio-mac", 12, now), beat("linuxbox", 45, now)] };
    act(() => root.render(<PlansBar report={report()} failure={null} refreshError={null} machines={machines} spinning={false} onRefresh={() => {}} onOpenUsage={() => {}} />));
    act(() => host.querySelector<HTMLButtonElement>("[data-bar-machine]")?.click());
    expect([...host.querySelectorAll("[data-machine-row]")].map(el => el.getAttribute("data-machine-row"))).toEqual(["linuxbox", "studio-mac", "old-mac"]);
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
    expect(host.querySelector<HTMLElement>("[data-chip]")?.getAttribute("title")).toContain("as of 35m ago");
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

  it("greys windows older than 30 minutes on Claude and says how old they are (#15114)", () => {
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
    const claudeChip = host.querySelector<HTMLElement>('[data-chip="claude"]');
    const weekly = claudeChip?.querySelector<HTMLElement>('[data-window="7d"]');
    const fable = claudeChip?.querySelector<HTMLElement>('[data-window="Fable"]');
    expect(weekly?.textContent).toBe("49% 5d");
    expect(weekly?.hasAttribute("data-stale")).toBe(false);
    expect(fable?.textContent).toBe("40% Fable · 45m ago");
    expect(fable?.getAttribute("data-stale")).toBe("true");
    expect(fable?.style.opacity).toBe("0.55");
    expect(claudeChip?.getAttribute("title")).toContain("45m ago, stale");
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
      if (command === "machine_id") return "studio-mac";
      if (command !== "hub_request") return null;
      // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
      const { path } = args as { path: string };
      paths.push(path);
      if (path === "/machines/health") return { status: 200, body: JSON.stringify(oneMachine()) };
      if (path === "/peers") return { status: 200, body: JSON.stringify({ peers: [] }) };
      return { status: 200, body: JSON.stringify(report()) };
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    expect(paths).toContain("/balances?machine=studio-mac");
    expect(paths).toContain("/machines/health");
    expect(host.querySelector('[data-chip="deepseek"]')?.textContent).toContain("$14");
    expect(host.querySelector('[data-bar-machine="linuxbox"]')?.textContent).toContain("linuxbox");
  });

  it("keeps the balances_refresh failure and shows it when the mount refetch fails", async () => {
    const staleOnArrival = { ...report(), ts: Date.now() - 20 * 60 * 1000 };
    mockIPC((command, args) => {
      if (command === "machine_id") return "studio-mac";
      if (command === "balances_refresh") throw new Error("trantor balances: Kimi 401 unauthorized");
      if (command === "hub_request") {
        // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
        const { path } = args as { path: string };
        if (path === "/machines/health") return { status: 200, body: JSON.stringify(oneMachine()) };
        if (path === "/peers") return { status: 200, body: JSON.stringify({ peers: [] }) };
        return { status: 200, body: JSON.stringify(staleOnArrival) };
      }
      return null;
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toContain("refresh failed: trantor balances: Kimi 401 unauthorized");
    expect(why?.textContent).not.toContain("as of");
  });
});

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
      if (command === "machine_id") return "studio-mac";
      if (command === "app_log") {
        // SAFETY: the app_log branch receives balances logging calls, which always supply a string line.
        lines.push((args as { line: string }).line);
        return null;
      }
      if (command === "balances_refresh") return refresh?.() ?? null;
      if (command !== "hub_request") return null;
      // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
      const { path } = args as { path: string };
      if (path === "/peers") return { status: 200, body: JSON.stringify({ peers: [] }) };
      return hub(path);
    });
    await act(async () => { root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} />); });
    return lines.filter(l => l.startsWith("balances refresh:"));
  }

  it("writes one line per read even when the snapshot is fresh and no CLI refetch runs", async () => {
    const lines = await tracedLines(path => ({ status: 200, body: JSON.stringify(path === "/machines/health" ? oneMachine() : report()) }));
    expect(lines).toEqual(["balances refresh: read ok age=0m entries=1"]);
  });

  it("traces a stale read and shows how old the numbers are beside the chips and in the tooltip", async () => {
    const old = { ...report(), ts: Date.now() - 45 * 60_000 };
    const lines = await tracedLines(path => ({ status: 200, body: JSON.stringify(path === "/machines/health" ? oneMachine() : old) }),
      () => { throw new Error("trantor balances: Kimi 401 unauthorized"); });
    expect(lines[0]).toBe("balances refresh: read stale age=45m entries=1");
    const why = host.querySelector<HTMLElement>("[data-bar-why]");
    expect(why?.textContent).toBe("refresh failed: trantor balances: Kimi 401 unauthorized");
    expect(why?.getAttribute("title")).toContain("Kimi 401 unauthorized");
    expect(why?.getAttribute("title")).toContain("as of 45m ago");
  });

  it("traces a failed read and the bar names the error", async () => {
    const lines = await tracedLines(path => path === "/machines/health"
      ? { status: 200, body: JSON.stringify(oneMachine()) }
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

describe("waiting item in bottom bar (#16258)", () => {
  const seat = (project: string, label: string, ts: number, isOrchestrator = false): RankedSeat => ({
    session: isOrchestrator ? `workstation:${project}` : `${label}:${project}`,
    seatKey: isOrchestrator ? "__orchestrator__" : `${label}:${project}`,
    label,
    project,
    online: true,
    isOrchestrator,
    attention: { rank: "needs-you", order: 0, reason: "pending-ask", ts },
  });

  it("hides the waiting item when no seat needs the operator", () => {
    act(() => root.render(
      <PlansBar
        report={report()}
        failure={null}
        refreshError={null}
        machines={oneMachine()}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={() => {}}
        waiting={[]}
      />,
    ));
    expect(host.querySelector("[data-bar-waiting]")).toBeNull();
  });

  it("shows 'N waiting' in amber with an icon before hosts and focuses the most urgent seat on click", () => {
    const onFocusSeat = vi.fn();
    const waiting = [seat("proj-b", "codex-8", 200), seat("proj-a", "glm-5", 100)];
    act(() => root.render(
      <PlansBar
        report={report()}
        failure={null}
        refreshError={null}
        machines={oneMachine()}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={() => {}}
        waiting={waiting}
        onFocusSeat={onFocusSeat}
      />,
    ));
    const btn = host.querySelector<HTMLButtonElement>("[data-bar-waiting]");
    const sign = host.querySelector<HTMLButtonElement>("[data-bar-machine]");
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toBe("2 waiting");
    expect(btn?.querySelector("svg")).not.toBeNull();
    expect(btn?.style.color).toBe("var(--v2-warn)");
    expect(sign).not.toBeNull();
    expect(Boolean(btn && sign && (btn.compareDocumentPosition(sign) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);

    act(() => btn?.click());
    expect(onFocusSeat).toHaveBeenCalledWith("proj-b", "codex-8:proj-b");
  });

  it("counts Inbox needs-you items and focuses a known blocked seat on click", async () => {
    const now = Date.now();
    const onFocusSeat = vi.fn();
    const peers: Peer[] = [
      { session: "kimi-9:proj-a", project: "proj-a", online: true, lastSeen: now - 1_000, status: "idle", kind: "agent" },
      { session: "glm-5:proj-a", project: "proj-a", online: true, lastSeen: now - 2_000, status: "done", kind: "agent" },
      { session: "codex-8:proj-b", project: "proj-b", online: true, lastSeen: now - 3_000, status: "blocked: needs approval", kind: "agent" },
    ];
    mockIPC((command, args) => {
      if (command === "machine_id") return "studio-mac";
      if (command === "identity_name") return "owner";
      if (command !== "hub_request") return null;
      // SAFETY: the hub_request branch receives HubClient requests, which always carry a string path.
      const { path } = args as { path: string };
      if (path === "/machines/health") return { status: 200, body: JSON.stringify(oneMachine()) };
      if (path === "/peers") return { status: 200, body: JSON.stringify({ peers }) };
      if (path.startsWith("/holds")) return { status: 200, body: JSON.stringify({ holds: [] }) };
      if (path.startsWith("/proposals")) return { status: 200, body: JSON.stringify({ proposals: [] }) };
      if (path.startsWith("/tasks")) return { status: 200, body: JSON.stringify({ tasks: [] }) };
      if (path.startsWith("/inbox")) return { status: 200, body: JSON.stringify({ messages: [{ id: 162660, from: "codex-8:proj-b", to: "owner", kind: "ask", project: "proj-b", text: "Approval required", ts: now }], cursor: 0 }) };
      return { status: 200, body: JSON.stringify(report()) };
    });
    await act(async () => {
      root.render(<BottomBar client={new HubClient("http://127.0.0.1:4477")} onOpenUsage={() => {}} onFocusSeat={onFocusSeat} />);
    });
    const btn = host.querySelector<HTMLButtonElement>("[data-bar-waiting]");
    expect(btn?.textContent).toBe("1 waiting");
    act(() => btn?.click());
    expect(onFocusSeat).toHaveBeenCalledWith("proj-b", "codex-8:proj-b");
  });
});


describe("fleet Inbox waiting source (#16266)", () => {
  it.each(["question", "proposal"])("counts an inbox-only %s across projects and opens its Inbox item", async kind => {
    const now = Date.now();
    const onOpenInbox = vi.fn();
    const onFocusSeat = vi.fn();
    const client = new HubClient("http://test");
    mockIPC((command) => command === "identity_name" ? "owner" : command === "machine_id" ? "studio-mac" : null);
    vi.spyOn(client, "peers").mockResolvedValue([]);
    vi.spyOn(client, "tasks").mockResolvedValue([]);
    vi.spyOn(client, "holds").mockResolvedValue({ holds: [] });
    vi.spyOn(client, "inbox").mockResolvedValue({ messages: kind === "question" ? [
      // #17577: the hub routes owner and person asks here under their stored addressee; a broadcast is still nobody's.
      { id: 162661, from: "trantor-duty", to: "person:sasha", kind: "ask", project: "trantor-duty", text: "Please choose the next step", ts: now - 13 * 3600_000 },
      { id: 162662, from: "other", to: "all", kind: "status", project: "other", text: "Not your question", ts: now },
    ] : [], cursor: 0 });
    vi.spyOn(client, "proposals").mockResolvedValue({ proposals: kind === "proposal" ? [
      { id: 162663, session: "external-tool", project: "other-project", scope: "restart", condition: "dead", exclusions: "live", status: "pending", ts: now },
    ] : [], pendingCount: kind === "proposal" ? 1 : 0 });
    await act(async () => root.render(<BottomBar client={client} onOpenUsage={() => {}} onOpenInbox={onOpenInbox} onFocusSeat={onFocusSeat} />));
    const button = host.querySelector<HTMLButtonElement>("[data-bar-waiting]");
    expect(button?.textContent).toBe("1 waiting");
    act(() => button?.click());
    expect(onFocusSeat).not.toHaveBeenCalled();
    expect(onOpenInbox).toHaveBeenCalledWith(kind === "question" ? "message-162661" : "proposal-other-project-162663");
  });
});

describe("long machine and rented project names in bottom bar (#19203)", () => {
  it("truncates long computer and rented project names without cutting metrics and plans from shortened widths", () => {
    const now = Date.now();
    const longMachine = "linuxbox-with-a-machine-name-that-overflows-the-available-popover-width";
    const longProject = "trantor-desktop-with-a-project-name-that-overflows-the-available-rail-width";
    const machines: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        { machine: longMachine, cpuPct: 140, memUsed: 16 * GiB, memTotal: 32 * GiB, ts: now },
        { machine: "quiet-box", cpuPct: 18, memUsed: 8 * GiB, memTotal: 32 * GiB, ts: now },
      ],
    };
    const rented = {
      ...SAMPLE_RENTED_MACHINE,
      id: "rented-long-1",
      type: "L40S",
      project: longProject,
      minutes: 12,
      spentUsd: 0.22,
      todayUsd: 0.22,
      limitUsd: 5,
    };

    // Simulate a 1100px bar where the raw text elements report full untruncated widths (440px / 420px):
    // BottomBar must measure the shortened widths (140px / 120px cap) so neither sign collapses needlessly.
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      let width = 0;
      if (this.tagName === "FOOTER") width = 1100;
      else if (this.hasAttribute("data-bar-chips")) width = 460;
      else if (this.getAttribute("aria-label") === "Refresh plans and balances") width = 18;
      else if (this.hasAttribute("data-bar-hub")) width = 42;
      else if (this.hasAttribute("data-bar-rented-project")) width = 420;
      else if (this.hasAttribute("data-bar-rented")) width = this.getAttribute("data-bar-mode") === "dot" ? 14 : 580;
      else if (this.hasAttribute("data-bar-machine-name")) {
        width = this.textContent === longMachine ? 440 : 58;
      } else if (this.hasAttribute("data-bar-machine-bars")) width = 26;
      else if (this.hasAttribute("data-bar-machine")) {
        const id = this.getAttribute("data-bar-machine");
        const mode = this.getAttribute("data-bar-mode");
        if (mode === "dot") width = 14;
        else if (id === longMachine) width = mode === "compact" ? 500 : 532;
        else width = mode === "compact" ? 72 : 104;
      }
      // SAFETY: partial DOMRect fields are sufficient for width measurement in happy-dom.
      return { width, height: 26, top: 0, left: 0, right: width, bottom: 26, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    act(() => root.render(
      <PlansBar
        report={report()}
        failure={null}
        refreshError={null}
        machines={machines}
        rentedMachines={[rented]}
        spinning={false}
        onRefresh={() => {}}
        onOpenUsage={() => {}}
      />,
    ));

    // With shortened widths (rented 280px + longMachine compact 200px + quiet-box dot 14px + 12px gaps = 506px <= 516px budget),
    // both the rented sign and the long-name busy sign stay expanded with their numbers intact.
    const rentedBtn = host.querySelector<HTMLElement>('[data-bar-rented="rented-long-1"]');
    const expectedRentedTitle = `Rented L40S, ${longProject}, 12 minutes, $0.22 so far, today $0.22 of $5`;
    expect(rentedBtn?.getAttribute("data-bar-mode")).toBe("wide");
    expect(rentedBtn?.getAttribute("title")).toBe(expectedRentedTitle);
    expect(rentedBtn?.getAttribute("aria-label")).toBe(expectedRentedTitle);
    const rentedProj = rentedBtn?.querySelector<HTMLElement>("[data-bar-rented-project]");
    expect(rentedProj?.className).toContain("truncate");
    expect(rentedProj?.className).toContain("max-w-[120px]");
    expect(rentedProj?.getAttribute("title")).toBe(expectedRentedTitle);
    expect(rentedBtn?.textContent).toContain("12 min");
    expect(rentedBtn?.textContent).toContain("$0.22");

    const machineBtn = host.querySelector<HTMLElement>(`[data-bar-machine="${longMachine}"]`);
    const expectedMachineTitle = `${longMachine}, very busy, load 140 percent, memory 50 percent`;
    expect(machineBtn?.getAttribute("data-bar-mode")).toBe("compact");
    expect(machineBtn?.getAttribute("title")).toBe(expectedMachineTitle);
    expect(machineBtn?.getAttribute("aria-label")).toBe(expectedMachineTitle);
    const nameEl = machineBtn?.querySelector<HTMLElement>("[data-bar-machine-name]");
    expect(nameEl?.className).toContain("truncate");
    expect(nameEl?.className).toContain("max-w-[140px]");
    expect(nameEl?.getAttribute("title")).toBe(expectedMachineTitle);
    const metricEl = machineBtn?.querySelector<HTMLElement>("[data-bar-machine-metric]");
    expect(metricEl?.textContent).toBe("140%");
    expect(metricEl?.className).toContain("shrink-0");

    expect(host.querySelector('[data-bar-machine="quiet-box"]')?.getAttribute("data-bar-machine-dot")).toBe("true");
    rectSpy.mockRestore();
  });
});
