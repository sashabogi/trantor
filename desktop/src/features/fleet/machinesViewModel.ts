// Shared model for live machines in the workspace left panel and bottom bar (#19203).
import type { MachineHealthRow, MachinesHealthReport } from "../../shared/api/client";
import type { Machine } from "../machines/api";
import { machineStale } from "./MachineHealth";
import { MACHINE_MEM_WARN_PCT, machineDisk, machineState, machinesOfToday, STATE_COLOR, type DiskReading, type MachineState } from "./machineCondition";
import { MACHINE_LOAD_WARN_PCT, machineLoad } from "./machineLoad";

export type RentedMachine = {
  id: string;
  type: string;
  project: string;
  minutes: number;
  spentUsd: number;
  todayUsd: number;
  limitUsd: number;
};

/** Fixture matching the upcoming #19194 rented-machine contract, for tests and previews. */
export const SAMPLE_RENTED_MACHINE: RentedMachine = {
  id: "rented-l40s-1",
  type: "L40S",
  project: "asher",
  minutes: 12,
  spentUsd: 0.22,
  todayUsd: 0.22,
  limitUsd: 5,
};

export type MachineReasonTone = "warn" | "bad" | "muted";

export type ComputerEntry = {
  id: string;
  shortName: string;
  aliases: string[];
  row: MachineHealthRow;
  state: MachineState;
  dotColor: string;
  needsEye: boolean;
  reason: string | null;
  reasonTone: MachineReasonTone | null;
  loadPct: number | null;
  loadFill: number;
  loadText: string;
  loadAlert: boolean;
  memPct: number | null;
  memFill: number;
  memText: string;
  memAlert: boolean;
  disk: DiskReading | null;
  showDisk: boolean;
  barMetric: string | null;
  barMetricColor: string | null;
  ariaLabel: string;
};

export function shortComputerName(name: string): string {
  if (/^MacBook/i.test(name)) return "Mac";
  return name.replace(/\.local$/i, "");
}

function normalizeSshHost(ssh: string | undefined): string | null {
  const raw = (ssh ?? "").trim();
  if (!raw) return null;
  const afterAt = raw.includes("@") ? raw.slice(raw.lastIndexOf("@") + 1) : raw;
  const host = afterAt.split(":")[0]?.replace(/\.local$/i, "").trim().toLowerCase() ?? "";
  return host || null;
}

function stripAgentsSuffix(label: string): string | null {
  const match = /^(.+)-agents$/i.exec(label.trim());
  return match ? match[1] : null;
}

function findMachineMeta(label: string, machineList: readonly Machine[]): Machine | undefined {
  const lower = label.toLowerCase();
  return machineList.find(m => m.label.toLowerCase() === lower || m.name.toLowerCase() === lower);
}

/** Merge multiple accounts on the same physical computer (e.g. linuxbox and linuxbox-agents) into one entry. */
export function deduplicateMachineRows(
  rows: readonly MachineHealthRow[],
  machineList: readonly Machine[] = [],
  staleAfterMs?: number,
  now = Date.now(),
): { primaryName: string; aliases: string[]; row: MachineHealthRow }[] {
  const allLabels = new Set(rows.map(r => r.machine.toLowerCase()));
  for (const m of machineList) allLabels.add(m.label.toLowerCase());

  const keyFor = (label: string): string => {
    const meta = findMachineMeta(label, machineList);
    if (meta?.device?.trim()) return `device:${meta.device.trim().toLowerCase()}`;
    const host = normalizeSshHost(meta?.ssh);
    if (host) return `host:${host}`;
    const base = stripAgentsSuffix(label);
    if (base && allLabels.has(base.toLowerCase())) return `label:${base.toLowerCase()}`;
    return `label:${label.toLowerCase()}`;
  };

  const groups = new Map<string, MachineHealthRow[]>();
  for (const row of rows) {
    const key = keyFor(row.machine);
    const list = groups.get(key);
    if (list) list.push(row);
    else groups.set(key, [row]);
  }

  return [...groups.values()].map(group => {
    const sortedForPick = [...group].sort((a, b) => {
      const aStale = machineStale(a, staleAfterMs, now) ? 1 : 0;
      const bStale = machineStale(b, staleAfterMs, now) ? 1 : 0;
      if (aStale !== bStale) return aStale - bStale;
      return b.ts - a.ts;
    });
    const best = sortedForPick[0];
    const withDisk = best.diskFree != null && best.diskTotal ? best : sortedForPick.find(r => r.diskFree != null && r.diskTotal);
    const merged: MachineHealthRow = withDisk && withDisk !== best
      ? { ...best, diskFree: withDisk.diskFree, diskTotal: withDisk.diskTotal }
      : best;

    const primaryRow = [...group].sort((a, b) => {
      const aAgents = stripAgentsSuffix(a.machine) ? 1 : 0;
      const bAgents = stripAgentsSuffix(b.machine) ? 1 : 0;
      if (aAgents !== bAgents) return aAgents - bAgents;
      return a.machine.length - b.machine.length;
    })[0];
    const meta = findMachineMeta(primaryRow.machine, machineList);
    const primaryName = meta?.name?.trim() || primaryRow.machine;
    return {
      primaryName,
      aliases: group.map(r => r.machine),
      row: { ...merged, machine: primaryRow.machine },
    };
  });
}

function formatUsd(value: number): string {
  return `$${Math.max(0, value).toFixed(2)}`;
}

function formatLimitUsd(value: number): string {
  const safe = Math.max(0, value);
  return Number.isInteger(safe) ? `$${safe}` : `$${safe.toFixed(2)}`;
}

export function rentedDisplay(rented: RentedMachine) {
  const minutes = Math.max(0, Math.round(rented.minutes));
  const spent = formatUsd(rented.spentUsd);
  const today = formatUsd(rented.todayUsd);
  const limit = formatLimitUsd(rented.limitUsd);
  const fillPct = rented.limitUsd > 0 ? Math.min(100, Math.max(0, (rented.todayUsd / rented.limitUsd) * 100)) : 0;
  return {
    title: `Rented ${rented.type}`,
    minutesText: `${minutes} min`,
    spentText: `${spent} so far`,
    spentShort: spent,
    todayText: `Today ${today} of ${limit}`,
    fillPct,
    ariaLabel: `Rented ${rented.type}, ${rented.project}, ${minutes} minutes, ${spent} so far, today ${today} of ${limit}`,
  };
}

export function buildComputerEntries(
  report: MachinesHealthReport | null,
  machineList: readonly Machine[] = [],
  now = Date.now(),
): ComputerEntry[] {
  const todayRows = machinesOfToday(report, now);
  const deduped = deduplicateMachineRows(todayRows, machineList, report?.staleAfterMs, now);

  return deduped.map(({ primaryName, aliases, row }) => {
    const stale = machineStale(row, report?.staleAfterMs, now);
    const rawState = machineState(row, report?.staleAfterMs, now);
    const disk = machineDisk(row);
    const showDisk = !stale && (disk?.level === "low" || disk?.level === "full");
    const effectiveState: MachineState = rawState === "free" && disk?.level === "low" ? "busy" : rawState;

    const load = machineLoad(row.cpuPct);
    const loadPct = stale ? null : load.value;
    const loadAlert = !stale && loadPct !== null && loadPct > MACHINE_LOAD_WARN_PCT;

    const memKnown = !stale && Number.isFinite(row.memUsed) && Number.isFinite(row.memTotal) && row.memTotal > 0 && row.memUsed >= 0;
    const memPct = memKnown ? Math.round((row.memUsed / row.memTotal) * 100) : null;
    const memAlert = memPct !== null && memPct > MACHINE_MEM_WARN_PCT;

    let reason: string | null = null;
    let reasonTone: MachineReasonTone | null = null;
    let barMetric: string | null = null;
    let barMetricColor: string | null = null;

    if (stale || effectiveState === "away") {
      reason = "offline";
      reasonTone = "muted";
      barMetric = "offline";
      barMetricColor = "var(--v2-muted)";
    } else if (disk?.level === "full") {
      reason = "disk full";
      reasonTone = "bad";
      barMetric = `${disk.freePct}% disk`;
      barMetricColor = "var(--v2-bad)";
    } else if (disk?.level === "low") {
      reason = "disk short";
      reasonTone = "warn";
      barMetric = `${disk.freePct}% disk`;
      barMetricColor = "var(--v2-warn)";
    } else if (loadAlert) {
      reason = "very busy";
      reasonTone = "warn";
      barMetric = `${loadPct}%`;
      barMetricColor = "var(--v2-warn)";
    } else if (memAlert || effectiveState === "full") {
      reason = "memory short";
      reasonTone = effectiveState === "full" ? "bad" : "warn";
      barMetric = memPct !== null ? `${memPct}% memory` : "memory short";
      barMetricColor = effectiveState === "full" ? "var(--v2-bad)" : "var(--v2-warn)";
    } else if (effectiveState === "busy") {
      reason = "very busy";
      reasonTone = "warn";
      barMetric = loadPct !== null ? `${loadPct}%` : "busy";
      barMetricColor = "var(--v2-warn)";
    }

    const shortName = shortComputerName(primaryName);
    const needsEye = reason !== null;
    const parts = [shortName];
    if (reason) parts.push(reason);
    if (!stale) {
      if (loadPct !== null) parts.push(`load ${loadPct} percent`);
      if (memPct !== null) parts.push(`memory ${memPct} percent`);
      if (showDisk && disk) parts.push(`disk ${disk.freePct} percent free`);
    }

    return {
      id: row.machine,
      shortName,
      aliases,
      row,
      state: effectiveState,
      dotColor: STATE_COLOR[effectiveState],
      needsEye,
      reason,
      reasonTone,
      loadPct,
      loadFill: loadPct !== null ? Math.min(100, loadPct) : 0,
      loadText: loadPct !== null ? `${loadPct}%` : "—",
      loadAlert,
      memPct,
      memFill: memPct !== null ? Math.min(100, memPct) : 0,
      memText: memPct !== null ? `${memPct}%` : "—",
      memAlert,
      disk,
      showDisk,
      barMetric,
      barMetricColor,
      ariaLabel: parts.join(", "),
    };
  });
}

export function machinesSummaryText(computerCount: number, rentedCount: number): string {
  if (computerCount > 0 && rentedCount > 0) return `${computerCount} and ${rentedCount} rented`;
  if (rentedCount > 0) return `${rentedCount} rented`;
  return String(computerCount);
}

const HEADER_PX = 36;
const RENTED_CARD_PX = 76;
const COMPUTER_ROW_PX = 54;
const DISK_ROW_EXTRA_PX = 16;
const PADDING_PX = 12;

export type WorkspaceMachinesLayout = {
  compact: boolean;
  shownComputers: ComputerEntry[];
  quietCount: number;
};

/** Keep at least half the left panel for files/changes/search; when tight, fold quiet computers into "N quiet". */
export function planWorkspaceMachinesLayout(
  computers: readonly ComputerEntry[],
  rentedCount: number,
  panelHeightPx: number,
): WorkspaceMachinesLayout {
  if (panelHeightPx <= 0) {
    return { compact: false, shownComputers: [...computers], quietCount: 0 };
  }
  const budgetPx = panelHeightPx / 2;
  const fullHeight = HEADER_PX + PADDING_PX + rentedCount * RENTED_CARD_PX
    + computers.reduce((sum, c) => sum + COMPUTER_ROW_PX + (c.showDisk ? DISK_ROW_EXTRA_PX : 0), 0);

  if (fullHeight <= budgetPx) {
    return { compact: false, shownComputers: [...computers], quietCount: 0 };
  }
  const attention = computers.filter(c => c.needsEye);
  const quietCount = computers.length - attention.length;
  return { compact: true, shownComputers: attention, quietCount };
}

export type BarSignMode = "wide" | "compact" | "dot";

/** Maximum rendered width of a machine name inside a bottom-bar sign before ellipsis (#19203). */
export const BAR_MACHINE_NAME_MAX_PX = 140;
/** Maximum rendered width of a project name inside a rented bottom-bar sign before ellipsis (#19203). */
export const BAR_RENTED_PROJECT_MAX_PX = 120;

/** Cap a measured bar-sign width to its truncated text bound so the planner uses the shortened width. */
export function cappedBarSignWidth(
  buttonWidth: number,
  textWidth: number,
  maxTextPx: number,
  minWidth = 14,
): number {
  if (buttonWidth <= 0) return 0;
  const excess = textWidth > maxTextPx ? textWidth - maxTextPx : 0;
  return Math.max(minWidth, Math.ceil(buttonWidth - excess));
}

export type BarRentedMetricInput = {
  id: string;
  wideWidth: number;
  dotWidth: number;
};

export type BarSignMetricInput = {
  id: string;
  needsEye: boolean;
  /** Higher urgency stays expanded longer when space runs short. */
  urgency: number;
  wideWidth: number;
  compactWidth: number;
  dotWidth: number;
};

export type BarSignsPlan = {
  rentedModes: Record<string, "wide" | "dot">;
  computerModes: Record<string, BarSignMode>;
  compactGap: boolean;
};

export function computerBarUrgency(entry: ComputerEntry): number {
  if (!entry.needsEye) return -1;
  if (entry.disk?.level === "full") return 4;
  if (entry.state === "full") return 3;
  if (entry.loadAlert || entry.disk?.level === "low") return 2;
  if (entry.memAlert || entry.state === "busy") return 1;
  return 0;
}

/** Fit bottom-bar machine signs into budgetPx as whole signs or dots, never clipped (#19203). */
export function planBarMachineSigns(input: {
  rented: readonly BarRentedMetricInput[];
  computers: readonly BarSignMetricInput[];
  budgetPx: number;
  wideGapPx?: number;
  narrowGapPx?: number;
  forceNarrow?: boolean;
}): BarSignsPlan {
  const {
    rented,
    computers,
    budgetPx,
    wideGapPx = 10,
    narrowGapPx = 6,
    forceNarrow = false,
  } = input;

  const rentedModes: Record<string, "wide" | "dot"> = {};
  const computerModes: Record<string, BarSignMode> = {};
  for (const r of rented) rentedModes[r.id] = "wide";
  for (const c of computers) computerModes[c.id] = "wide";

  const totalCount = rented.length + computers.length;
  if (totalCount === 0) {
    return { rentedModes, computerModes, compactGap: forceNarrow };
  }

  const totalWidth = (gapPx: number): number => {
    let sum = (totalCount - 1) * gapPx;
    for (const r of rented) sum += rentedModes[r.id] === "dot" ? r.dotWidth : r.wideWidth;
    for (const c of computers) {
      const mode = computerModes[c.id];
      sum += mode === "dot" ? c.dotWidth : mode === "compact" ? c.compactWidth : c.wideWidth;
    }
    return sum;
  };

  if (!forceNarrow && totalWidth(wideGapPx) <= budgetPx) {
    return { rentedModes, computerModes, compactGap: false };
  }

  for (const c of computers) {
    computerModes[c.id] = c.needsEye ? "compact" : "dot";
  }
  if (totalWidth(narrowGapPx) <= budgetPx) {
    return { rentedModes, computerModes, compactGap: true };
  }

  const shrinkOrder = computers
    .map((c, index) => ({ c, index }))
    .filter(item => item.c.needsEye)
    .sort((a, b) => (a.c.urgency - b.c.urgency) || (b.index - a.index));

  for (const { c } of shrinkOrder) {
    computerModes[c.id] = "dot";
    if (totalWidth(narrowGapPx) <= budgetPx) {
      return { rentedModes, computerModes, compactGap: true };
    }
  }

  for (let i = rented.length - 1; i >= 0; i--) {
    rentedModes[rented[i].id] = "dot";
    if (totalWidth(narrowGapPx) <= budgetPx) {
      return { rentedModes, computerModes, compactGap: true };
    }
  }

  return { rentedModes, computerModes, compactGap: true };
}
