import { SetupHint } from "../../features/setup-check/SetupCheck";
import { MACHINE_LOAD_WARN_PCT, machineLoad } from "../../features/fleet/machineLoad";
import { Icon as UIIcon } from "../ui/Icon";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Bell, RefreshCw, Server } from "lucide-react";
import type { HubClient, MachinesHealthReport, Peer } from "../../shared/api/client";
import { rankFleetSeats } from "../../shared/attention";
import { inboxItemSession, rankInboxItems } from "../screens/Inbox/model";
import { usePeers } from "../../shared/presence";
import { useTasks } from "../../shared/tasks";
import { useDecisionItems } from "./decisions";
import { agoLabel, chipFrom, isStale, type BalanceChip } from "../../features/fleet/balanceChips";
import { BrandMark } from "../../features/fleet/BrandMark";
import { machineStale, useMachinesHealth } from "../../features/fleet/MachineHealth";
import { MACHINE_MEM_WARN_PCT, machineDisk, machinesOfToday } from "../../features/fleet/machineCondition";
import {
  BAR_MACHINE_NAME_MAX_PX,
  BAR_RENTED_PROJECT_MAX_PX,
  buildComputerEntries,
  cappedBarSignWidth,
  computerBarUrgency,
  planBarMachineSigns,
  rentedDisplay,
  type BarSignMode,
  type BarSignsPlan,
  type ComputerEntry,
  type RentedMachine,
} from "../../features/fleet/machinesViewModel";
import { useRentedMachines } from "../../features/fleet/rentedMachines";
import { machineApi, type Machine } from "../../features/machines/api";
import { Button } from "../ui/Button";
import { useOwnMachineId } from "../ui/useMachineId";
import {
  onMachinesPopoverRequest,
  setMachinesPlacement,
  useMachinesPlacement,
  useWorkspaceMachinesVisible,
} from "./machinesPlacement";
import { useBalances, visibleBalanceRows, type PlansReport } from "./useBalances";
import type { LocalHub } from "./useLocalHub";
import type { OrchestratorState } from "./useShellData";
import { UsagePopover } from "./UsagePopover";
import { MachinesPopover, type LoadSample } from "./MachinesPopover";

export { MACHINE_LOAD_WARN_PCT } from "../../features/fleet/machineLoad";
export { MACHINE_MEM_WARN_PCT } from "../../features/fleet/machineCondition";

const CLIP = 100;
function clipLine(s: string): string {
  const one = s.trim().split("\n")[0] ?? "";
  return one.length > CLIP ? `${one.slice(0, CLIP - 1)}…` : one;
}

function compactText(text: string): string {
  return text.replace(/% used\b/g, "%").replace(/\s*·\s*\d+[smhd]\s+ago$/, "");
}

function shortMachineName(name: string): string {
  if (/^MacBook/i.test(name)) return "Mac";
  return name.replace(/\.local$/i, "");
}

export function machineWarning(
  report: MachinesHealthReport | null,
  now = Date.now(),
): { label: string; title: string; full?: boolean } | null {
  const rows = machinesOfToday(report, now);
  if (!rows.length) return null;
  const flagged: Array<{ name: string; short: string; reason: string; detail: string }> = [];
  const fullDisks: typeof flagged = [];
  for (const m of rows) {
    const disk = machineDisk(m);
    if (disk?.level === "full") {
      const name = shortMachineName(m.machine);
      fullDisks.push({ name: m.machine, short: name, reason: `disk ${disk.freePct}% free`, detail: `${m.machine} disk: ${disk.text}` });
    }
    const stale = machineStale(m, report?.staleAfterMs, now);
    if (stale) {
      flagged.push({
        name: m.machine,
        short: shortMachineName(m.machine),
        reason: "offline",
        detail: `${m.machine} offline`,
      });
      continue;
    }
    const cpuHot = Number.isFinite(m.cpuPct) && m.cpuPct > MACHINE_LOAD_WARN_PCT;
    const memPct = Number.isFinite(m.memUsed) && Number.isFinite(m.memTotal) && m.memTotal > 0 && m.memUsed >= 0
      ? Math.round((m.memUsed / m.memTotal) * 100)
      : null;
    const memHot = memPct != null && memPct > MACHINE_MEM_WARN_PCT;
    if (cpuHot) {
      const pct = machineLoad(m.cpuPct).text;
      flagged.push({ name: m.machine, short: shortMachineName(m.machine), reason: pct, detail: `${m.machine} load ${pct}` });
    } else if (memHot && memPct != null) {
      flagged.push({ name: m.machine, short: shortMachineName(m.machine), reason: `${memPct}% mem`, detail: `${m.machine} memory ${memPct}%` });
    }
  }
  // A disk that runs out stops all work on that machine, so it is named before anything else.
  if (fullDisks.length) {
    const [first] = fullDisks;
    return { full: true, label: fullDisks.length === 1 ? `${first.short} ${first.reason}` : `${fullDisks.length} disks almost full`,
      title: [...fullDisks, ...flagged].map(f => f.detail).join(", ") };
  }
  if (!flagged.length) return null;
  if (flagged.length === 1) {
    const only = flagged[0];
    return { label: `${only.short} ${only.reason}`, title: only.detail };
  }
  return { label: `${flagged.length} busy`, title: flagged.map(f => f.detail).join(", ") };
}

function localHubLine(hub: LocalHub | undefined): { text: string; title?: string; action?: "retry" | "setup" } | null {
  if (!hub) return null;
  if (hub.starting) return { text: "Starting local hub…" };
  switch (hub.state?.state) {
    case "running":
    case "started": return { text: "Local hub running" };
    case "no_cli": return { text: "Local hub needs the trantor CLI", action: "setup" };
    case "failed": return {
      text: `Local hub failed to start. Log: ${hub.state.logPath}`,
      title: hub.state.detail ?? undefined, action: "retry",
    };
    default: return null;
  }
}

function barFillColor(tone: BalanceChip["tone"]): string {
  if (tone === "fail") return "var(--v2-bad)";
  if (tone === "warn") return "var(--v2-warn)";
  return "var(--v2-text-2)";
}

type WaitingItem = { label: string; project: string; seatKey?: string; inboxKey?: string };

function waitingTitle(waiting: readonly WaitingItem[]): string {
  const top = waiting[0];
  if (!top) return "";
  const where = top.project ? `${top.label} in ${top.project}` : top.label;
  return waiting.length === 1
    ? `${where} waiting on you — click to focus`
    : `${where} (+${waiting.length - 1} more) waiting on you — click to focus`;
}

export type PlansBarProps = {
  report: PlansReport | null;
  failure: string | null;
  refreshError: string | null;
  machines: MachinesHealthReport | null;
  spinning: boolean;
  onRefresh: () => void;
  onOpenUsage: () => void;
  localHub?: LocalHub;
  onSetup?: () => void;
  onOpenSetup?: () => void;
  peers?: Peer[];
  machineList?: Machine[];
  waiting?: WaitingItem[];
  onFocusSeat?: (project: string, seat: string) => void;
  onOpenInbox?: (key: string) => void;
  /** #19203: true when the workspace left panel is already displaying the Machines block. */
  machinesInPanel?: boolean;
  rentedMachines?: readonly RentedMachine[];
  justEnded?: readonly RentedMachine[];
  onStopRented?: (rented: RentedMachine) => Promise<void>;
  onCheckedRented?: (rented: RentedMachine, off: boolean) => Promise<void>;
  onShowInWorkspace?: () => void;
  /** Optional override for narrow-window sign shrinking (otherwise measured from the footer width). */
  narrowBar?: boolean;
};

const BAR_WIDE_GAP_PX = 10;
const BAR_NARROW_GAP_PX = 6;
const BAR_DOT_PX = 14;
const BAR_SIGN_INNER_GAP_PX = 6;

type MeasuredSign = {
  sig: string;
  wide: number;
  compact: number;
  dot: number;
  hasWide: boolean;
};

const BAR_MINIMETERS_DELTA_PX = 32; // 26px bars + 6px gap-1.5

function measureWidth(el: Element | null): number {
  if (!el) return 0;
  const rect = el.getBoundingClientRect().width;
  if (rect > 0) return rect;
  return el instanceof HTMLElement ? el.offsetWidth : 0;
}

function plansEqual(a: BarSignsPlan | null, b: BarSignsPlan | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.compactGap !== b.compactGap) return false;
  const aR = Object.keys(a.rentedModes);
  const bR = Object.keys(b.rentedModes);
  if (aR.length !== bR.length || aR.some(k => a.rentedModes[k] !== b.rentedModes[k])) return false;
  const aC = Object.keys(a.computerModes);
  const bC = Object.keys(b.computerModes);
  return aC.length === bC.length && aC.every(k => a.computerModes[k] === b.computerModes[k]);
}

function rentedSignature(rented: RentedMachine): string {
  const d = rentedDisplay(rented);
  return `r:${rented.type}|${rented.project}|${d.minutesText}|${d.spentShort}`;
}

function computerSignature(computer: ComputerEntry): string {
  return `c:${computer.shortName}|${computer.barMetric ?? ""}|${computer.state !== "away" ? 1 : 0}`;
}

function BarMiniMeters({ computer }: { computer: ComputerEntry }) {
  const loadColor = computer.loadAlert ? "var(--v2-warn)" : "var(--v2-text-2)";
  const memColor = computer.memAlert
    ? (computer.state === "full" ? "var(--v2-bad)" : "var(--v2-warn)")
    : "var(--v2-text-2)";
  return (
    <span aria-hidden data-bar-machine-bars className="inline-flex w-[26px] shrink-0 flex-col gap-[2px]">
      <span className="block h-[2.5px] w-full overflow-hidden rounded-full bg-[var(--v2-track)]">
        <span
          data-bar-load-fill
          className="block h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
          style={{
            width: `${computer.loadFill}%`,
            minWidth: computer.loadFill > 0 ? "2px" : undefined,
            background: loadColor,
          }}
        />
      </span>
      <span className="block h-[2.5px] w-full overflow-hidden rounded-full bg-[var(--v2-track)]">
        <span
          data-bar-mem-fill
          className="block h-full rounded-full transition-[width] duration-200 ease-out motion-reduce:transition-none"
          style={{
            width: `${computer.memFill}%`,
            minWidth: computer.memFill > 0 ? "2px" : undefined,
            background: memColor,
          }}
        />
      </span>
    </span>
  );
}

export function PlansBar({
  report,
  failure,
  refreshError,
  machines,
  spinning,
  onRefresh,
  onOpenUsage,
  localHub,
  onSetup,
  onOpenSetup,
  peers = [],
  machineList = [],
  waiting = [],
  onFocusSeat,
  onOpenInbox,
  machinesInPanel = false,
  rentedMachines = [],
  justEnded,
  onStopRented,
  onCheckedRented,
  onShowInWorkspace,
  narrowBar,
}: PlansBarProps) {
  const [open, setOpen] = useState<"" | "usage" | "machines">("");
  const [expandedMachine, setExpandedMachine] = useState<string | undefined>(undefined);
  const [history, setHistory] = useState<Record<string, LoadSample[]>>({});
  const footerRef = useRef<HTMLElement | null>(null);
  const chipsRef = useRef<HTMLButtonElement | null>(null);
  const refreshRef = useRef<HTMLButtonElement | null>(null);
  const whyRef = useRef<HTMLSpanElement | null>(null);
  const rightRef = useRef<HTMLSpanElement | null>(null);
  const signsRef = useRef<HTMLSpanElement | null>(null);
  const measuredRef = useRef<Map<string, MeasuredSign>>(new Map());
  const [signPlan, setSignPlan] = useState<BarSignsPlan | null>(null);

  useEffect(() => onMachinesPopoverRequest(machine => {
    setExpandedMachine(machine);
    setOpen("machines");
  }), []);

  useEffect(() => {
    const rows = machines?.machines ?? [];
    if (!rows.length) return;
    const now = Date.now();
    setHistory(prev => {
      let changed = false;
      const next = { ...prev };
      for (const m of rows) {
        if (machineStale(m, machines?.staleAfterMs, now) || !Number.isFinite(m.cpuPct) || m.cpuPct < 0) continue;
        const list = prev[m.machine] ?? [];
        if (list.length && m.ts <= list[list.length - 1].ts) continue;
        next[m.machine] = [...list, { ts: m.ts, pct: m.cpuPct }].slice(-30);
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [machines]);

  const rows = visibleBalanceRows(report);
  const ts = report?.ts ?? 0;
  const chips = rows
    .map(e => ({ row: e, chip: chipFrom(e, { snapshotTs: ts }) }))
    .filter((x): x is { row: typeof rows[number]; chip: BalanceChip } => x.chip != null);

  const dim = failure !== null || (report != null && isStale(report.ts));
  const asOf = report != null && isStale(report.ts) ? `as of ${agoLabel(Date.now() - report.ts)} ago` : null;
  const why = refreshError != null
    ? {
        text: `refresh failed: ${clipLine(refreshError)}`,
        title: `Last provider refresh failed: ${refreshError}${asOf ? `\nPlans snapshot ${asOf}.` : ""}`,
      }
    : asOf != null
      ? { text: asOf, title: `Plans snapshot ${asOf} — the chips stay dim until a fresh refresh lands.` }
      : null;

  const computers = buildComputerEntries(machines, machineList);
  const hubLine = localHubLine(localHub);
  const hub = failure !== null
    ? { color: "var(--v2-bad)", text: "hub unreachable", dim: false }
    : report
      ? { color: "var(--v2-ok)", text: "hub", dim: true }
      : { color: "var(--v2-track)", text: "connecting", dim: true };

  const rentedSigs = rentedMachines.map(r => ({ id: r.id, sig: rentedSignature(r) }));
  const computerSigs = computers.map(c => ({ id: c.id, sig: computerSignature(c) }));
  const chipsKey = chips
    .map(({ chip }) => `${chip.key}:${chip.segments?.map(s => s.text).join(",") ?? chip.value}`)
    .join("|");
  const layoutKey = [
    machinesInPanel ? "1" : "0",
    narrowBar === undefined ? "auto" : narrowBar ? "narrow" : "wide",
    waiting.length,
    onOpenSetup ? "1" : "0",
    why?.text ?? "",
    hubLine?.text ?? "",
    hub.text,
    chipsKey,
    rentedSigs.map(r => `${r.id}=${r.sig}`).join(";"),
    computerSigs.map(c => `${c.id}=${c.sig}`).join(";"),
  ].join("\n");

  useLayoutEffect(() => {
    if (machinesInPanel || (!computers.length && !rentedMachines.length)) {
      setSignPlan(prev => (prev === null ? prev : null));
      return;
    }

    const compute = () => {
      const footerEl = footerRef.current;
      const rightEl = rightRef.current;
      const signsEl = signsRef.current;
      if (!footerEl || !rightEl || !signsEl) return;

      const footerWidth = measureWidth(footerEl);
      if (footerWidth <= 0) {
        setSignPlan(prev => (prev === null ? prev : null));
        return;
      }

      const rentedButtons = new Map<string, HTMLElement>();
      for (const el of Array.from(signsEl.querySelectorAll<HTMLElement>("[data-bar-rented]"))) {
        const id = el.getAttribute("data-bar-rented");
        if (id) rentedButtons.set(id, el);
      }
      const machineButtons = new Map<string, HTMLElement>();
      for (const el of Array.from(signsEl.querySelectorAll<HTMLElement>("[data-bar-machine]"))) {
        const id = el.getAttribute("data-bar-machine");
        if (id) machineButtons.set(id, el);
      }

      const activeKeys = new Set<string>();
      for (const { id, sig } of rentedSigs) {
        const key = `rented:${id}`;
        activeKeys.add(key);
        const btn = rentedButtons.get(id);
        if (btn && btn.getAttribute("data-bar-mode") === "wide") {
          const projEl = btn.querySelector<HTMLElement>("[data-bar-rented-project]");
          const wide = cappedBarSignWidth(measureWidth(btn), measureWidth(projEl), BAR_RENTED_PROJECT_MAX_PX, BAR_DOT_PX);
          if (wide > 0) measuredRef.current.set(key, { sig, wide, compact: wide, dot: BAR_DOT_PX, hasWide: true });
        }
      }
      for (const { id, sig } of computerSigs) {
        const key = `computer:${id}`;
        activeKeys.add(key);
        const btn = machineButtons.get(id);
        const renderedMode = btn?.getAttribute("data-bar-mode");
        const nameEl = btn?.querySelector<HTMLElement>("[data-bar-machine-name]") ?? null;
        if (btn && renderedMode === "wide") {
          const wide = cappedBarSignWidth(measureWidth(btn), measureWidth(nameEl), BAR_MACHINE_NAME_MAX_PX, BAR_DOT_PX);
          if (wide > 0) {
            const barsEl = btn.querySelector<HTMLElement>("[data-bar-machine-bars]");
            const barsW = barsEl ? Math.ceil(measureWidth(barsEl)) : 0;
            const barsDelta = barsW > 0 ? barsW + BAR_SIGN_INNER_GAP_PX : 0;
            measuredRef.current.set(key, {
              sig,
              wide,
              compact: Math.max(BAR_DOT_PX, wide - barsDelta),
              dot: BAR_DOT_PX,
              hasWide: true,
            });
          }
        } else if (btn && renderedMode === "compact") {
          const compact = cappedBarSignWidth(measureWidth(btn), measureWidth(nameEl), BAR_MACHINE_NAME_MAX_PX, BAR_DOT_PX);
          const prev = measuredRef.current.get(key);
          if (compact > 0 && (prev?.sig !== sig || !prev.hasWide)) {
            const hasBars = sig.endsWith("|1");
            measuredRef.current.set(key, {
              sig,
              wide: compact + (hasBars ? BAR_MINIMETERS_DELTA_PX : 0),
              compact,
              dot: BAR_DOT_PX,
              hasWide: false,
            });
          }
        }
      }
      for (const key of Array.from(measuredRef.current.keys())) {
        if (!activeKeys.has(key)) measuredRef.current.delete(key);
      }

      const footerStyle = getComputedStyle(footerEl);
      const padX = (parseFloat(footerStyle.paddingLeft) || 0) + (parseFloat(footerStyle.paddingRight) || 0);
      const footerGap = parseFloat(footerStyle.columnGap) || 18;
      const rightStyle = getComputedStyle(rightEl);
      const rightGap = parseFloat(rightStyle.columnGap) || 18;
      const signsStyle = getComputedStyle(signsEl);
      const signsExtra = (parseFloat(signsStyle.paddingLeft) || 0)
        + (parseFloat(signsStyle.paddingRight) || 0)
        + (parseFloat(signsStyle.borderLeftWidth) || 0)
        + (parseFloat(signsStyle.borderRightWidth) || 0);

      const fixedFooter = Math.max(0, footerEl.children.length - 1) * footerGap
        + measureWidth(refreshRef.current)
        + measureWidth(whyRef.current);

      let otherRightWidth = 0;
      for (const child of Array.from(rightEl.children)) {
        if (child !== signsEl) otherRightWidth += measureWidth(child);
      }
      const fixedRight = Math.max(0, rightEl.children.length - 1) * rightGap + otherRightWidth + signsExtra;
      const shared = Math.max(0, Math.floor(footerWidth - padX - fixedFooter - fixedRight - 2));

      const chipsEl = chipsRef.current;
      const chipsNatural = chipsEl ? Math.ceil(Math.max(chipsEl.scrollWidth, measureWidth(chipsEl))) : 0;

      const rentedInputs = rentedMachines.map(r => {
        const m = measuredRef.current.get(`rented:${r.id}`);
        return { id: r.id, wideWidth: m?.wide ?? 180, dotWidth: m?.dot ?? BAR_DOT_PX };
      });
      const computerInputs = computers.map(c => {
        const m = measuredRef.current.get(`computer:${c.id}`);
        return {
          id: c.id,
          needsEye: c.needsEye,
          urgency: computerBarUrgency(c),
          wideWidth: m?.wide ?? 90,
          compactWidth: m?.compact ?? 60,
          dotWidth: m?.dot ?? BAR_DOT_PX,
        };
      });

      const totalItems = rentedInputs.length + computerInputs.length;
      const wideTotal = (totalItems > 1 ? (totalItems - 1) * BAR_WIDE_GAP_PX : 0)
        + rentedInputs.reduce((sum, r) => sum + r.wideWidth, 0)
        + computerInputs.reduce((sum, c) => sum + c.wideWidth, 0);

      const reservedChips = chipsNatural + wideTotal <= shared
        ? chipsNatural
        : Math.min(chipsNatural, Math.floor(shared * 0.52));
      const budgetPx = Math.max(0, shared - reservedChips);

      const nextPlan = planBarMachineSigns({
        rented: rentedInputs,
        computers: computerInputs,
        budgetPx,
        wideGapPx: BAR_WIDE_GAP_PX,
        narrowGapPx: BAR_NARROW_GAP_PX,
        forceNarrow: narrowBar === true,
      });

      const domMatches = rentedMachines.every(r => rentedButtons.get(r.id)?.getAttribute("data-bar-mode") === nextPlan.rentedModes[r.id])
        && computers.every(c => machineButtons.get(c.id)?.getAttribute("data-bar-mode") === nextPlan.computerModes[c.id]);

      setSignPlan(prev => (plansEqual(prev, nextPlan) && domMatches ? prev : { ...nextPlan }));
    };

    compute();
    window.addEventListener("resize", compute);
    let observer: ResizeObserver | undefined;
    if (footerRef.current && "ResizeObserver" in globalThis) {
      observer = new ResizeObserver(compute);
      observer.observe(footerRef.current);
    }
    return () => {
      window.removeEventListener("resize", compute);
      observer?.disconnect();
    };
  }, [layoutKey]);

  const fallbackNarrow = narrowBar === true;
  const compactGap = signPlan ? signPlan.compactGap : fallbackNarrow;
  const rentedModeFor = (rented: RentedMachine, sig: string): "wide" | "dot" => {
    if (measuredRef.current.get(`rented:${rented.id}`)?.sig !== sig) return "wide";
    return signPlan?.rentedModes[rented.id] ?? "wide";
  };
  const computerModeFor = (computer: ComputerEntry, sig: string): BarSignMode => {
    const cached = measuredRef.current.get(`computer:${computer.id}`);
    if (signPlan && cached?.sig === sig && (fallbackNarrow || cached.hasWide)) {
      return signPlan.computerModes[computer.id] ?? "wide";
    }
    return fallbackNarrow ? (computer.needsEye ? "compact" : "dot") : "wide";
  };

  const toggle = (which: "usage" | "machines", machine?: string) => {
    if (which === "machines") {
      if (open === "machines" && (!machine || expandedMachine === machine)) {
        setOpen("");
        setExpandedMachine(undefined);
        return;
      }
      setExpandedMachine(undefined);
      setOpen("machines");
      return;
    }
    setOpen(cur => (cur === which ? "" : which));
  };

  return (
    <>
      {open === "usage" && (
        <UsagePopover
          rows={rows}
          snapshotTs={ts}
          onOpenUsage={onOpenUsage}
          onClose={() => setOpen("")}
        />
      )}
      {open === "machines" && (
        <MachinesPopover
          report={machines}
          history={history}
          peers={peers}
          machineList={machineList}
          loadWarnPct={MACHINE_LOAD_WARN_PCT}
          memWarnPct={MACHINE_MEM_WARN_PCT}
          rentedMachines={rentedMachines}
          justEnded={justEnded}
          onStopRented={onStopRented}
          onCheckedRented={onCheckedRented}
          key={rentedMachines.some(rented => rented.id === expandedMachine) ? expandedMachine : "machines"}
          initialExpanded={expandedMachine}
          onShowInWorkspace={onShowInWorkspace}
          onClose={() => { setOpen(""); setExpandedMachine(undefined); }}
        />
      )}
      <footer
        ref={footerRef}
        aria-label="Plans and balances"
        className="flex h-[26px] shrink-0 flex-nowrap items-center gap-[18px] overflow-hidden whitespace-nowrap border-t border-[var(--v2-edge)] bg-[var(--v2-sunken)] px-[14px] text-v2-small text-[var(--v2-text-2)]"
      >
        <button
          ref={chipsRef}
          type="button"
          data-bar-chips
          data-stale={dim || undefined}
          aria-expanded={open === "usage"}
          title="Usage for all agents"
          onClick={() => toggle("usage")}
          className="v2-no-scrollbar inline-flex min-w-0 shrink items-center gap-[18px] overflow-x-auto whitespace-nowrap rounded border-0 bg-transparent px-[3px] py-[2px] text-left font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
          style={{ opacity: dim ? 0.55 : undefined, scrollbarWidth: "none" }}
        >
          {failure !== null && <span role="status" className="shrink-0 whitespace-nowrap">usage unavailable: {failure}</span>}
          {!chips.length && failure === null && (
            <span className="shrink-0 text-[var(--v2-muted)]">{report ? "No plans reported yet" : "Reading plans"}</span>
          )}
          {chips.map(({ chip }) => (
            <span
              key={chip.key}
              data-chip={chip.key}
              data-stale={chip.stale || undefined}
              title={chip.tooltip}
              className="inline-flex shrink-0 items-center gap-[7px]"
            >
              <BrandMark size={12} icon={chip.icon} mono={chip.mono} hue={chip.hue} fg={chip.fg} />
              {chip.barPct != null && (
                <span
                  aria-hidden
                  data-bar-meter={chip.key}
                  className="block h-[3px] w-12 shrink-0 overflow-hidden rounded-sm bg-[var(--v2-track)]"
                >
                  <span
                    className="block h-full"
                    style={{ width: `${Math.min(100, Math.max(0, chip.barPct))}%`, background: barFillColor(chip.tone) }}
                  />
                </span>
              )}
              {chip.segments?.length ? (
                <span className="whitespace-nowrap tabular-nums">
                  {chip.segments.map((seg, i) => (
                    <span key={`${seg.name}-${i}`}>
                      {i > 0 && <span aria-hidden style={{ color: "var(--v2-faint)" }}>{" · "}</span>}
                      <span
                        data-window={seg.name}
                        data-stale={seg.stale || undefined}
                        style={seg.stale ? { color: "var(--v2-faint)", opacity: 0.55 } : undefined}
                      >
                        {compactText(seg.text)}{seg.stale && seg.age ? ` · ${seg.age}` : ""}
                      </span>
                    </span>
                  ))}
                </span>
              ) : (
                <span className="whitespace-nowrap tabular-nums" style={chip.tone === "warn" ? { color: "var(--v2-warn)" } : chip.tone === "fail" ? { color: "var(--v2-bad)" } : undefined}>
                  {compactText(chip.value)}
                </span>
              )}
            </span>
          ))}
        </button>

        <button
          ref={refreshRef}
          type="button"
          aria-label="Refresh plans and balances"
          title="Re-query every provider now"
          disabled={spinning}
          onClick={onRefresh}
          className="inline-flex shrink-0 items-center justify-center rounded border-0 bg-transparent p-[3px] text-[var(--v2-muted)] hover:bg-[var(--v2-row-hover)] hover:text-[var(--v2-text)] disabled:opacity-50"
        >
          <UIIcon icon={RefreshCw} size={12} aria-hidden className={spinning ? "animate-spin" : undefined} />
        </button>

        {why != null && (
          <span
            ref={whyRef}
            data-bar-why
            className="shrink-0 whitespace-nowrap"
            style={{ color: "var(--v2-warn)" }}
            title={why.title}
          >
            {why.text}
          </span>
        )}

        <span ref={rightRef} data-bar-machines className="ml-auto flex shrink-0 flex-nowrap items-center gap-[18px] whitespace-nowrap">
          {onOpenSetup && <SetupHint onOpen={onOpenSetup} />}
          {waiting.length > 0 && (
            <button
              type="button"
              data-bar-waiting
              title={waitingTitle(waiting)}
              onClick={() => {
                const top = waiting[0];
                if (top?.project && top.seatKey) onFocusSeat?.(top.project, top.seatKey);
                else if (top?.inboxKey) onOpenInbox?.(top.inboxKey);
              }}
              className="inline-flex shrink-0 items-center gap-[6px] rounded border-0 bg-transparent px-[3px] py-[2px] font-inherit hover:bg-[var(--v2-row-hover)]"
              style={{ color: "var(--v2-warn)" }}
            >
              <UIIcon icon={Bell} size={12} aria-hidden />
              <span data-count className="shrink-0 tabular-nums">{waiting.length}</span> waiting
            </button>
          )}

          {!machinesInPanel && (
            <span
              ref={signsRef}
              data-bar-machine-signs
              className={`inline-flex shrink-0 flex-nowrap items-center whitespace-nowrap ${compactGap ? "gap-1.5" : "gap-2.5"}`}
            >
              {rentedMachines.map((rented, idx) => {
                const d = rentedDisplay(rented);
                const mode = rentedModeFor(rented, rentedSigs[idx].sig);
                const dotOnly = mode === "dot";
                return (
                  <button
                    key={rented.id}
                    type="button"
                    data-bar-rented={rented.id}
                    data-bar-mode={mode}
                    data-bar-rented-dot={dotOnly ? "true" : undefined}
                    aria-expanded={open === "machines"}
                    aria-label={d.ariaLabel}
                    title={d.ariaLabel}
                    onClick={() => {
                      if (open === "machines" && expandedMachine === rented.id) { toggle("machines"); return; }
                      setExpandedMachine(rented.id);
                      setOpen("machines");
                    }}
                    className={dotOnly
                      ? "inline-flex shrink-0 items-center rounded-sm border-0 bg-transparent px-1 py-[2px] font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
                      : "inline-flex shrink-0 items-center gap-1.5 rounded-sm border px-1.5 py-[1px] font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"}
                    style={dotOnly ? undefined : {
                      background: "color-mix(in srgb, var(--v2-project-hue-8) 12%, var(--v2-panel-2))",
                      borderColor: "color-mix(in srgb, var(--v2-project-hue-8) 42%, var(--v2-edge))",
                    }}
                  >
                    <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: d.color }} />
                    {dotOnly ? (
                      <span className="sr-only">{d.title}</span>
                    ) : (
                      <>
                        <span className="shrink-0 font-semibold text-[var(--v2-text)]">{d.title}</span>
                        <span
                          data-bar-rented-project
                          title={d.ariaLabel}
                          className="min-w-0 max-w-[120px] truncate text-[var(--v2-muted)]"
                        >
                          {rented.project}
                        </span>
                        <span className="min-w-[6ch] shrink-0 text-right tabular-nums" style={{ color: rented.end ? d.color : "var(--v2-text-2)" }}>{d.minutesText}</span>
                        <span className="min-w-[5ch] shrink-0 text-right tabular-nums font-medium text-[var(--v2-text)]">{d.spentShort}</span>
                      </>
                    )}
                  </button>
                );
              })}

              {computers.map((computer, idx) => {
                const mode = computerModeFor(computer, computerSigs[idx].sig);
                const dotOnly = mode === "dot";
                return (
                  <button
                    key={computer.id}
                    type="button"
                    data-bar-machine={computer.id}
                    data-machine-state={computer.state}
                    data-bar-mode={mode}
                    data-bar-machine-dot={dotOnly ? "true" : undefined}
                    aria-expanded={open === "machines"}
                    aria-label={computer.ariaLabel}
                    title={computer.ariaLabel}
                    onClick={() => toggle("machines", computer.id)}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-sm border-0 bg-transparent px-1 py-[2px] font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
                  >
                    <span aria-hidden className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: computer.dotColor }} />
                    {dotOnly ? (
                      <span className="sr-only">{computer.shortName}</span>
                    ) : (
                      <>
                        <span
                          data-bar-machine-name
                          title={computer.ariaLabel}
                          className="min-w-0 max-w-[140px] truncate font-medium text-[var(--v2-text)]"
                        >
                          {computer.shortName}
                        </span>
                        {mode === "wide" && computer.state !== "away" && <BarMiniMeters computer={computer} />}
                        {computer.barMetric && (
                          <span
                            data-bar-machine-metric
                            className="shrink-0 tabular-nums font-medium"
                            style={{ color: computer.barMetricColor ?? "var(--v2-warn)" }}
                          >
                            {computer.barMetric}
                          </span>
                        )}
                      </>
                    )}
                  </button>
                );
              })}

              {!computers.length && !rentedMachines.length && (
                <button
                  type="button"
                  data-bar-hosts
                  aria-expanded={open === "machines"}
                  title="Machine telemetry unavailable"
                  onClick={() => toggle("machines")}
                  className="inline-flex shrink-0 items-center gap-[6px] rounded border-0 bg-transparent px-[3px] py-[2px] font-inherit text-inherit hover:bg-[var(--v2-row-hover)]"
                >
                  <UIIcon icon={Server} size={12} aria-hidden />
                  0 hosts
                </button>
              )}
            </span>
          )}

          {hubLine && (
            <span
              data-local-hub
              className="inline-flex shrink-0 items-center gap-1.5"
              title={hubLine.title}
              style={{ color: localHub?.state?.state === "failed" ? "var(--v2-bad)" : undefined }}
            >
              {hubLine.text}
              {hubLine.action === "retry" && (
                <Button size="sm" onClick={localHub?.retry}>Retry</Button>
              )}
              {hubLine.action === "setup" && (
                <Button size="sm" onClick={onSetup}>Set up</Button>
              )}
            </span>
          )}

          <span
            data-bar-hub
            className="inline-flex shrink-0 items-center gap-[6px]"
            title={failure ?? (report ? "Hub connected" : "Connecting to hub")}
          >
            <span aria-hidden className="h-[6px] w-[6px] rounded-full" style={{ background: hub.color }} />
            <span style={{ color: hub.dim ? "var(--v2-muted)" : "var(--v2-bad)" }}>{hub.text}</span>
          </span>
        </span>
      </footer>
    </>
  );
}

export function BottomBar({
  client,
  onOpenUsage,
  localHub,
  onSetup,
  onOpenSetup,
  orchestratorStates,
  onFocusSeat,
  onOpenInbox,
}: {
  client: HubClient;
  onOpenUsage: () => void;
  localHub?: LocalHub;
  onSetup?: () => void;
  onOpenSetup?: () => void;
  orchestratorStates?: Readonly<Record<string, OrchestratorState>>;
  onFocusSeat?: (project: string, seat: string) => void;
  onOpenInbox?: (key: string) => void;
}) {
  const { report, failure, refreshError, spinning, refetch } = useBalances(client);
  const machines = useMachinesHealth(client);
  const rented = useRentedMachines(client);
  const placement = useMachinesPlacement();
  const machinesInPanel = useWorkspaceMachinesVisible();
  const ownMachine = useOwnMachineId();
  const { peers: peerReading } = usePeers(client);
  const peers = peerReading ?? [];
  const cards = useTasks(client);
  const items = useDecisionItems(client);
  const [machineList, setMachineList] = useState<Machine[]>([]);
  useEffect(() => {
    let alive = true;
    machineApi.list().then(r => { if (alive && r?.machines) setMachineList(r.machines); }).catch(() => {});
    return () => { alive = false; };
  }, []);

  const waiting = useMemo(
    () => {
      const seats = rankFleetSeats({ peers, orchestratorStates, ownMachine });
      return rankInboxItems(items, "ranked", peers, cards).map(item => {
        const session = inboxItemSession(item);
        const seat = seats.find(candidate => candidate.session === session
          && (!item.project || candidate.project === item.project));
        return { label: seat?.label ?? item.from, project: item.project || seat?.project || "",
          seatKey: seat?.seatKey, inboxKey: item.key };
      });
    },
    [items, peers, cards, orchestratorStates, ownMachine],
  );

  return (
    <PlansBar
      report={report}
      failure={failure}
      refreshError={refreshError}
      machines={machines}
      spinning={spinning}
      onRefresh={refetch}
      onOpenUsage={onOpenUsage}
      localHub={localHub}
      onSetup={onSetup}
      onOpenSetup={onOpenSetup}
      peers={peers}
      machineList={machineList}
      waiting={waiting}
      onFocusSeat={onFocusSeat}
      onOpenInbox={onOpenInbox}
      machinesInPanel={machinesInPanel}
      rentedMachines={rented.shown}
      justEnded={rented.justEnded}
      onStopRented={rented.stop}
      onCheckedRented={rented.checked}
      onShowInWorkspace={placement === "bar" ? () => { setMachinesPlacement("workspace"); } : undefined}
    />
  );
}
