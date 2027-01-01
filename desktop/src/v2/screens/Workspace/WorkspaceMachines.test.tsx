// @vitest-environment happy-dom
// #19203: Machines block in the Workspace left panel, bar signs when minimized or panel absent,
// deduplication of two accounts on one computer, 293x600 height budget, persistence, and Settings.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { HubClient, type MachinesHealthReport, type Peer } from "../../../shared/api/client";
import { SAMPLE_RENTED_MACHINE } from "../../../features/fleet/machinesViewModel";
import { stubMemoryStorage } from "../../ui/memoryStorage.testkit";
import { BottomBar, PlansBar } from "../../shell/BottomBar";
import { MACHINES_PLACEMENT_KEY, readMachinesPlacement, setMachinesPlacement } from "../../shell/machinesPlacement";
import { GeneralPage } from "../Settings/GeneralPages";
import { FilesColumn } from "./FilesColumn";
import { WorkspaceMachinesBlock } from "./WorkspaceMachinesBlock";

// SAFETY: React reads this optional test-environment flag on the global object.
(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const GiB = 2 ** 30;
const noop = () => {};
const PANEL_SNAP = JSON.stringify({
  branch: "main", upstream: "origin/main", ahead: 0, behind: 0,
  status: [{ path: "src/app.ts", x: " ", y: "M" }],
  counts: [{ path: "src/app.ts", plus: 2, minus: 1 }],
  log: [{ sha: "abc1234", author: "dev", when: "1 hour ago", subject: "Init" }],
});

const frame = (placement: "open" | "rail" | "drawer" = "open", width = 293) => ({
  placement,
  width,
  min: 200,
  max: 420,
  onLive: noop,
  onCommit: noop,
  onReset: noop,
  onExpand: noop,
});

const beat = (
  machine: string,
  now: number,
  over: Partial<MachinesHealthReport["machines"][number]> = {},
): MachinesHealthReport["machines"][number] => ({
  machine,
  cpuPct: 21,
  memUsed: 20.5 * GiB,
  memTotal: 32 * GiB,
  diskFree: 120 * GiB,
  diskTotal: 250 * GiB,
  ts: now,
  ...over,
});

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  stubMemoryStorage();
  mockIPC(command => {
    if (command === "git_worktrees") return "[]";
    if (command === "git_panel") return PANEL_SNAP;
    if (command === "project_files") return JSON.stringify([{ name: "README.md", path: "README.md", dir: false }]);
    if (command === "machine_id") return "studio-mac";
    if (command === "identity_name") return "operator";
    if (command === "machine_cli") return JSON.stringify({ ok: true, machines: [], local: "studio-mac" });
    if (command === "plugin:event|listen") return 1;
    return null;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  clearMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Workspace Machines block and bar signs (#19203)", () => {
  it("renders every state, VoiceOver labels, rented first in blue (and absent when none), and width-only reduced-motion bars", () => {
    const now = Date.now();
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", now, { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", now, { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("linuxbox-agents", now, { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("mini", now, { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
        beat("storage-low", now, { cpuPct: 18, memUsed: 8 * GiB, memTotal: 32 * GiB, diskFree: 20 * GiB, diskTotal: 200 * GiB }),
        beat("storage-full", now, { cpuPct: 18, memUsed: 8 * GiB, memTotal: 32 * GiB, diskFree: 8 * GiB, diskTotal: 200 * GiB }),
        beat("away-box", now - 200_000, { cpuPct: 50 }),
      ],
    };

    act(() => root.render(
      <WorkspaceMachinesBlock
        report={report}
        rented={[SAMPLE_RENTED_MACHINE]}
        panelHeightPx={1120}
        onMinimize={noop}
        onOpenDetails={noop}
        now={now}
      />,
    ));

    // Rented stands first, blue, with type, project, minutes, spent, today of limit.
    const list = host.querySelector("[data-workspace-machines-list]");
    expect(list?.firstElementChild?.getAttribute("data-rented-machine")).toBe(SAMPLE_RENTED_MACHINE.id);
    const rentedEl = host.querySelector(`[data-rented-machine="${SAMPLE_RENTED_MACHINE.id}"]`);
    expect(rentedEl?.textContent).toContain("Rented L40S");
    expect(rentedEl?.textContent).toContain("asher");
    expect(rentedEl?.textContent).toContain("12 min");
    expect(rentedEl?.textContent).toContain("$0.22 so far");
    expect(rentedEl?.textContent).toContain("Today $0.22 of $5");

    // Two accounts (linuxbox + linuxbox-agents) merge into ONE computer (6 total, not 7).
    const rows = [...host.querySelectorAll("[data-workspace-machine]")];
    expect(rows.map(r => r.getAttribute("data-workspace-machine"))).toEqual([
      "MacBook-Pro", "linuxbox", "mini", "storage-low", "storage-full", "away-box",
    ]);
    expect(host.querySelector("[data-machines-summary]")?.textContent).toBe("6 and 1 rented");

    // Exact VoiceOver label and reason rules.
    const mac = host.querySelector('[data-workspace-machine="MacBook-Pro"]');
    expect(mac?.getAttribute("aria-label")).toBe("Mac, very busy, load 180 percent, memory 80 percent, disk 48 percent free");
    expect(mac?.querySelector("[data-machine-reason]")?.textContent).toBe("very busy");
    // #19370: every machine that reports disk shows the row, also when there is enough left.
    expect(mac?.querySelector('[data-machine-meter="disk"]')).not.toBeNull();

    const linux = host.querySelector('[data-workspace-machine="linuxbox"]');
    expect(linux?.querySelector("[data-machine-reason]")).toBeNull();
    expect(linux?.querySelector('[data-machine-meter="disk"]')).not.toBeNull();

    const mini = host.querySelector('[data-workspace-machine="mini"]');
    expect(mini?.querySelector("[data-machine-reason]")?.textContent).toBe("memory short");

    const diskLow = host.querySelector('[data-workspace-machine="storage-low"]');
    expect(diskLow?.querySelector("[data-machine-reason]")?.textContent).toBe("disk short");
    expect(diskLow?.querySelector('[data-machine-meter="disk"]')).not.toBeNull();

    const diskFull = host.querySelector('[data-workspace-machine="storage-full"]');
    expect(diskFull?.querySelector("[data-machine-reason]")?.textContent).toBe("disk full");
    expect(diskFull?.querySelector('[data-machine-meter="disk"]')).not.toBeNull();

    const away = host.querySelector('[data-workspace-machine="away-box"]');
    expect(away?.querySelector("[data-machine-reason]")?.textContent).toBe("offline");
    expect(away?.querySelector("[data-machine-meter]")).toBeNull();

    // Only meter width transitions exist, and reduced motion disables them.
    const fills = [...host.querySelectorAll("[data-meter-fill]")];
    expect(fills.length).toBeGreaterThan(0);
    for (const fill of fills) {
      expect(fill.className).toContain("transition-[width]");
      expect(fill.className).toContain("motion-reduce:transition-none");
    }

    // No rented machines => rented section omitted cleanly.
    act(() => root.render(
      <WorkspaceMachinesBlock report={report} rented={[]} panelHeightPx={960} onMinimize={noop} onOpenDetails={noop} now={now} />,
    ));
    expect(host.querySelector("[data-rented-machine]")).toBeNull();
    expect(host.querySelector("[data-machines-summary]")?.textContent).toBe("6");
  });

  it("stays pinned under Changes, Files, and Search, and folds quiet computers at 293x600 so files keep at least half", async () => {
    const now = Date.now();
    const fivePlusRented: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", now, { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", now, { cpuPct: 45, memUsed: 20 * GiB, memTotal: 64 * GiB }),
        beat("studio-two", now, { cpuPct: 21, memUsed: 20 * GiB, memTotal: 32 * GiB }),
        beat("mini", now, { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
        beat("spare-box", now, { cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB }),
      ],
    };

    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute("data-files-column-body")) {
        // SAFETY: partial DOMRect fields are sufficient for width/height measurement in happy-dom.
        return { width: 293, height: 600, top: 0, left: 0, right: 293, bottom: 600, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      }
      // SAFETY: partial DOMRect fields are sufficient for layout checks in happy-dom.
      return { width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    for (const view of ["changes", "files", "search"] as const) {
      await act(async () => {
        root.render(
          <FilesColumn
            frame={frame("open", 293)}
            project="demo"
            scope={null}
            scopeName="main"
            seats={[]}
            onPickScope={noop}
            onOpenFile={noop}
            onOpenChange={noop}
            onOpenCommit={noop}
            view={view}
            machines={fivePlusRented}
            rentedMachines={[SAMPLE_RENTED_MACHINE]}
          />,
        );
      });
      const block = host.querySelector<HTMLElement>("[data-workspace-machines]");
      expect(block, `block missing under ${view}`).not.toBeNull();
      expect(block?.style.maxHeight).toBe("50%");
      expect(block?.getAttribute("data-compact")).toBe("true");
      expect(host.querySelector(`[data-rented-machine="${SAMPLE_RENTED_MACHINE.id}"]`)).not.toBeNull();
      expect([...host.querySelectorAll("[data-workspace-machine]")].map(el => el.getAttribute("data-workspace-machine")))
        .toEqual(["MacBook-Pro", "mini"]);
      expect(host.querySelector("[data-machines-quiet]")?.textContent).toContain("3 quiet");
      expect(host.querySelector("[data-files-list-region]")?.className).toContain("flex-1");
    }
    rectSpy.mockRestore();
  });

  it("never shows machines in both places, persists minimize and Show in the workspace across restart, and uses one shared poll", async () => {
    const now = Date.now();
    const healthCalls: string[] = [];
    const peers: Peer[] = [
      { session: "codex-1", machine: "linuxbox", kind: "agent" },
      { session: "gemini-2", machine: "linuxbox-agents", kind: "agent" },
    ];
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", now, { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", now, { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("linuxbox-agents", now, { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
      ],
    };
    const client = new HubClient("http://127.0.0.1:4499", async ({ path }) => {
      if (path === "/machines/health") { healthCalls.push(path); return { status: 200, body: JSON.stringify(report) }; }
      if (path === "/peers") return { status: 200, body: JSON.stringify({ peers }) };
      if (path.startsWith("/balances")) return { status: 200, body: JSON.stringify({ ts: now, lowCount: 0, stale: false, entries: [] }) };
      return { status: 200, body: JSON.stringify({ tasks: [], holds: [], messages: [], proposals: [] }) };
    });

    const renderBoth = async (panelPlacement: "open" | "rail" | "absent") => {
      await act(async () => {
        root.render(
          <>
            {panelPlacement !== "absent" && (
              <FilesColumn
                frame={frame(panelPlacement)}
                project="demo"
                scope={null}
                scopeName="main"
                seats={[]}
                onPickScope={noop}
                onOpenFile={noop}
                onOpenChange={noop}
                onOpenCommit={noop}
                client={client}
              />
            )}
            <BottomBar client={client} onOpenUsage={noop} />
          </>,
        );
      });
    };

    // Default: workspace open => in panel ONLY, never in bar.
    expect(readMachinesPlacement()).toBe("workspace");
    await renderBoth("open");
    expect(host.querySelector("[data-workspace-machines]")).not.toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).toBeNull();
    // Both FilesColumn and BottomBar subscribed to useMachinesHealth: only ONE /machines/health fetch ran.
    expect(healthCalls).toHaveLength(1);

    // Panel closed to rail => automatically appears in bar ONLY, never both.
    await renderBoth("rail");
    expect(host.querySelector("[data-workspace-machines]")).toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).not.toBeNull();
    expect([...host.querySelectorAll("[data-bar-machine]")].map(el => el.getAttribute("data-bar-machine")))
      .toEqual(["MacBook-Pro", "linuxbox"]);

    // Non-workspace screen (panel absent, e.g. Dashboard/Inbox/Board) => bar ONLY.
    await renderBoth("absent");
    expect(host.querySelector("[data-workspace-machines]")).toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).not.toBeNull();

    // Back to workspace open => back in panel ONLY.
    await renderBoth("open");
    expect(host.querySelector("[data-workspace-machines]")).not.toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).toBeNull();

    // Click Minimize => moves to bar and persists in localStorage.
    act(() => host.querySelector<HTMLButtonElement>("[data-machines-minimize]")?.click());
    expect(localStorage.getItem(MACHINES_PLACEMENT_KEY)).toBe("bar");
    expect(host.querySelector("[data-workspace-machines]")).toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).not.toBeNull();

    // Simulate app restart (unmount and remount cleanly with same localStorage): stays in bar.
    act(() => root.unmount());
    root = createRoot(host);
    await renderBoth("open");
    expect(host.querySelector("[data-workspace-machines]")).toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).not.toBeNull();

    // Click a sign in the bar => popover opens with deduplicated host + seats from both accounts + Show in the workspace.
    act(() => host.querySelector<HTMLButtonElement>('[data-bar-machine="linuxbox"]')?.click());
    expect(host.querySelector('[data-popover="machines"]')).not.toBeNull();
    expect([...host.querySelectorAll("[data-machine-row]")].map(el => el.getAttribute("data-machine-row")))
      .toEqual(["MacBook-Pro", "linuxbox"]);
    act(() => host.querySelector<HTMLButtonElement>('[data-machine-row="linuxbox"] button')?.click());
    expect(host.querySelector('[data-machine-detail="linuxbox"]')?.textContent).toContain("codex-1, gemini-2");

    const restoreBtn = host.querySelector<HTMLButtonElement>("[data-show-in-workspace]");
    expect(restoreBtn?.textContent).toContain("Show in the workspace");
    act(() => restoreBtn?.click());
    expect(localStorage.getItem(MACHINES_PLACEMENT_KEY)).toBe("workspace");
    expect(host.querySelector('[data-popover="machines"]')).toBeNull();
    expect(host.querySelector("[data-workspace-machines]")).not.toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).toBeNull();

    // Simulate restart after restoring: stays in workspace.
    act(() => root.unmount());
    root = createRoot(host);
    await renderBoth("open");
    expect(host.querySelector("[data-workspace-machines]")).not.toBeNull();
    expect(host.querySelector("[data-bar-machine-signs]")).toBeNull();
  });

  it("shrinks quiet machines to dots in a narrow bar while keeping rented and attention words", () => {
    const now = Date.now();
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", now, { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", now, { cpuPct: 40, memUsed: 20 * GiB, memTotal: 64 * GiB }),
        beat("mini", now, { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
      ],
    };

    act(() => root.render(
      <PlansBar
        report={null}
        failure={null}
        refreshError={null}
        machines={report}
        rentedMachines={[SAMPLE_RENTED_MACHINE]}
        narrowBar
        spinning={false}
        onRefresh={noop}
        onOpenUsage={noop}
      />,
    ));

    // Rented keeps its words.
    const rented = host.querySelector(`[data-bar-rented="${SAMPLE_RENTED_MACHINE.id}"]`);
    expect(rented?.textContent).toContain("Rented L40S");
    expect(rented?.textContent).toContain("$0.22");

    // Busy and memory-short machines keep their words.
    const mac = host.querySelector('[data-bar-machine="MacBook-Pro"]');
    expect(mac?.getAttribute("data-bar-machine-dot")).toBeNull();
    expect(mac?.textContent).toContain("Mac");
    expect(mac?.textContent).toContain("180%");

    const mini = host.querySelector('[data-bar-machine="mini"]');
    expect(mini?.getAttribute("data-bar-machine-dot")).toBeNull();
    expect(mini?.textContent).toContain("90% memory");

    // Quiet computer shrinks to a dot (name kept only for screen readers).
    const linux = host.querySelector('[data-bar-machine="linuxbox"]');
    expect(linux?.getAttribute("data-bar-machine-dot")).toBe("true");
    expect(linux?.querySelector(".sr-only")?.textContent).toBe("linuxbox");
  });

  it("shows two short load/memory lines when wide (1700px) and shrinks overflowing attention signs to dots with reason in title when narrow (1100px)", () => {
    const now = Date.now();
    const report: MachinesHealthReport = {
      staleAfterMs: 90_000,
      machines: [
        beat("MacBook-Pro", now, { cpuPct: 180, memUsed: 25.6 * GiB, memTotal: 32 * GiB }),
        beat("linuxbox", now, { cpuPct: 77, memUsed: 37.8 * GiB, memTotal: 64 * GiB }),
        beat("studio-two", now, { cpuPct: 21, memUsed: 20.5 * GiB, memTotal: 32 * GiB }),
        beat("mini", now, { cpuPct: 13, memUsed: 14.4 * GiB, memTotal: 16 * GiB }),
        beat("old-box", now - 200_000, { cpuPct: 45 }),
      ],
    };
    const manyChips = {
      ts: now,
      lowCount: 0,
      stale: false,
      entries: [
        { provider: "claude", label: "Claude", kind: "windows" as const, ok: true, low: false, windows: [{ name: "7d", usedPct: 3 }] },
        { provider: "codex", label: "Codex", kind: "windows" as const, ok: true, low: false, windows: [{ name: "7d", usedPct: 66 }] },
        { provider: "deepseek", label: "DeepSeek", kind: "prepaid" as const, ok: true, low: false, remaining: 17.2 },
      ],
    };

    let footerWidth = 1700;
    const rectSpy = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      let width = 0;
      if (this.tagName === "FOOTER") width = footerWidth;
      else if (this.hasAttribute("data-bar-chips")) width = 760;
      else if (this.getAttribute("aria-label") === "Refresh plans and balances") width = 18;
      else if (this.hasAttribute("data-bar-hub")) width = 42;
      else if (this.hasAttribute("data-bar-rented")) width = this.getAttribute("data-bar-mode") === "dot" ? 14 : 205;
      else if (this.hasAttribute("data-bar-machine-bars")) width = 26;
      else if (this.hasAttribute("data-bar-machine")) {
        const id = this.getAttribute("data-bar-machine");
        const mode = this.getAttribute("data-bar-mode");
        const wideMap = new Map<string, number>([
          ["MacBook-Pro", 106],
          ["linuxbox", 84],
          ["studio-two", 102],
          ["mini", 148],
          ["old-box", 92],
        ]);
        const compactMap = new Map<string, number>([
          ["MacBook-Pro", 74],
          ["linuxbox", 52],
          ["studio-two", 70],
          ["mini", 116],
          ["old-box", 92],
        ]);
        width = mode === "dot" ? 14 : mode === "compact" ? (compactMap.get(id ?? "") ?? 70) : (wideMap.get(id ?? "") ?? 100);
      }
      // SAFETY: partial DOMRect fields are sufficient for width measurement in happy-dom.
      return { width, height: 26, top: 0, left: 0, right: width, bottom: 26, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    });

    const renderBar = () => act(() => root.render(
      <PlansBar
        report={manyChips}
        failure={null}
        refreshError={null}
        machines={report}
        rentedMachines={[SAMPLE_RENTED_MACHINE]}
        spinning={false}
        onRefresh={noop}
        onOpenUsage={noop}
      />,
    ));

    // At 1700 px: every sign fits whole, and every online machine (including quiet signs) has the two short lines.
    footerWidth = 1700;
    renderBar();

    for (const id of ["MacBook-Pro", "linuxbox", "studio-two", "mini"]) {
      const btn = host.querySelector(`[data-bar-machine="${id}"]`);
      expect(btn?.getAttribute("data-bar-mode"), `${id} wide at 1700px`).toBe("wide");
      expect(btn?.querySelector("[data-bar-machine-bars]"), `${id} has two lines`).not.toBeNull();
      const loadFill = btn?.querySelector<HTMLElement>("[data-bar-load-fill]");
      const memFill = btn?.querySelector<HTMLElement>("[data-bar-mem-fill]");
      expect(loadFill?.className).toContain("transition-[width]");
      expect(loadFill?.className).toContain("motion-reduce:transition-none");
      expect(memFill?.className).toContain("transition-[width]");
    }
    // Quiet sign uses neutral bars; busy load uses warn top bar; short memory uses warn bottom bar.
    expect(host.querySelector<HTMLElement>('[data-bar-machine="linuxbox"] [data-bar-load-fill]')?.style.background).toBe("var(--v2-text-2)");
    expect(host.querySelector<HTMLElement>('[data-bar-machine="linuxbox"] [data-bar-mem-fill]')?.style.background).toBe("var(--v2-text-2)");
    expect(host.querySelector<HTMLElement>('[data-bar-machine="MacBook-Pro"] [data-bar-load-fill]')?.style.background).toBe("var(--v2-warn)");
    expect(host.querySelector<HTMLElement>('[data-bar-machine="mini"] [data-bar-mem-fill]')?.style.background).toBe("var(--v2-warn)");
    // Offline machine does not show live load/memory bars.
    expect(host.querySelector('[data-bar-machine="old-box"] [data-bar-machine-bars]')).toBeNull();

    // At 1100 px with realistic footer padding and chips: quiet signs shrink to dots, and overflowing
    // attention signs (old-box offline, then mini 90% memory) shrink to their dots with reason in title — never cut.
    const footerEl = host.querySelector<HTMLElement>("footer");
    if (footerEl) {
      footerEl.style.paddingLeft = "14px";
      footerEl.style.paddingRight = "14px";
    }
    footerWidth = 1100;
    act(() => { window.dispatchEvent(new Event("resize")); });

    expect(host.querySelector('[data-bar-machine="linuxbox"]')?.getAttribute("data-bar-machine-dot")).toBe("true");
    expect(host.querySelector('[data-bar-machine="studio-two"]')?.getAttribute("data-bar-machine-dot")).toBe("true");
    expect(host.querySelector('[data-bar-machine="old-box"]')?.getAttribute("data-bar-machine-dot")).toBe("true");
    expect(host.querySelector('[data-bar-machine="old-box"]')?.getAttribute("title")).toContain("offline");

    // Mac 180% stays whole (compact, no mini-bars), while mini shrinks cleanly to its amber dot with reason in title.
    const mac1100 = host.querySelector('[data-bar-machine="MacBook-Pro"]');
    expect(mac1100?.getAttribute("data-bar-mode")).toBe("compact");
    expect(mac1100?.textContent).toContain("180%");
    expect(mac1100?.querySelector("[data-bar-machine-bars]")).toBeNull();

    const mini1100 = host.querySelector('[data-bar-machine="mini"]');
    expect(mini1100?.getAttribute("data-bar-machine-dot")).toBe("true");
    expect(mini1100?.getAttribute("title")).toBe("mini, memory short, load 13 percent, memory 90 percent, disk 48 percent free");
    expect(mini1100?.querySelector("[data-bar-machine-metric]")).toBeNull();

    // Growing back to 1700 px restores wide mode with the two short lines on quiet and attention signs.
    footerWidth = 1700;
    act(() => { window.dispatchEvent(new Event("resize")); });
    expect(host.querySelector('[data-bar-machine="linuxbox"]')?.getAttribute("data-bar-mode")).toBe("wide");
    expect(host.querySelector('[data-bar-machine="linuxbox"] [data-bar-machine-bars]')).not.toBeNull();
    expect(host.querySelector('[data-bar-machine="mini"]')?.getAttribute("data-bar-mode")).toBe("wide");
    expect(host.querySelector('[data-bar-machine="mini"]')?.textContent).toContain("90% memory");

    rectSpy.mockRestore();
  });

  it("exposes Machines placement in Settings General with workspace default", () => {
    setMachinesPlacement("workspace");
    act(() => root.render(<GeneralPage />));
    const control = host.querySelector('[data-settings-control="Machines"]');
    expect(control).not.toBeNull();
    const buttons = [...(control?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    const wsBtn = buttons.find(b => b.textContent === "In the workspace");
    const barBtn = buttons.find(b => b.textContent === "In the bar at the bottom");
    expect(wsBtn?.getAttribute("aria-pressed")).toBe("true");
    expect(barBtn?.getAttribute("aria-pressed")).toBe("false");

    act(() => barBtn?.click());
    expect(readMachinesPlacement()).toBe("bar");
    expect(barBtn?.getAttribute("aria-pressed")).toBe("true");
  });
});
