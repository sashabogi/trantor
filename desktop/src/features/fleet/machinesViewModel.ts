// Shared model for live machines in the workspace left panel and bottom bar (#19203).
import type { MachineHealthRow, MachinesHealthReport } from "../../shared/api/client";
import type { MoneyUnit } from "../../shared/api/rentals";
import type { Machine } from "../machines/api";
import { machineStale } from "./MachineHealth";
import { MACHINE_MEM_WARN_PCT, machineDisk, machineMemoryPct, machineState, machinesOfToday, STATE_COLOR, type DiskReading, type MachineState } from "./machineCondition";
import { MACHINE_LOAD_WARN_PCT, machineLoad } from "./machineLoad";

export type RentedMachine = {
  id: string;
  type: string;
  project: string;
  /** #19232: spent, today, limit and price are dollars, or credits of a service that has no fixed price in dollars. */
  unit: "dollars" | "credits";
  bySession: boolean;
  ownStop: boolean;
  minutes: number;
  spentUsd: number;
  todayUsd: number;
  limitUsd: number;
  /** #19230: what the details say. */
  card: number;
  title: string;
  by: string;
  provider: string;
  priceHour: number;
  latestEnd: number;
  /** Where the service has its page. */
  site: string;
  /** Whole minutes since the computer that rented it last spoke, or null while it does. */
  silentMin: number | null;
  /** Whole minutes since somebody asked to switch it off. */
  stopAskedMin: number | null;
  /** Null while it runs. `checked`: a person looked and said that it is off, though nobody saw it go. */
  end: { at: number; confirmed: boolean; why: string; checked: { by: string; at: number } | null;
    /** Who took that back last: they saw it still running. */ back: { by: string; at: number } | null } | null;
};

/** Nobody saw it go and nobody has looked, so it may still cost money. It is shown until one of both happens. */
export const mayStillCost = (rented: RentedMachine): boolean => !!rented.end && !rented.end.confirmed && !rented.end.checked;
/** The hub ended it for the money, not because its job was done. */
export const endedByMoney = (rented: RentedMachine): boolean => !!rented.end?.confirmed && /money limit|costs more an hour/.test(rented.end.why);

/** Fixture for tests and previews. */
export const SAMPLE_RENTED_MACHINE: RentedMachine = {
  id: "rented-l40s-1",
  type: "L40S",
  project: "asher",
  unit: "dollars",
  bySession: false,
  ownStop: true,
  minutes: 12,
  spentUsd: 0.22,
  todayUsd: 0.22,
  limitUsd: 5,
  card: 7,
  title: "Hair for the figure",
  by: "claude-1:asher",
  provider: "RunPod",
  priceHour: 1.1,
  latestEnd: 1_800_000_000_000,
  site: "runpod.io",
  silentMin: null,
  stopAskedMin: null,
  end: null,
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

/** Accounts on the same computer (e.g. linuxbox and linuxbox-agents) in one group each. The one place that decides it (#19270). */
export function joinAccounts<T>(items: readonly T[], labelOf: (item: T) => string, machineList: readonly Machine[] = []): T[][] {
  const allLabels = new Set(items.map(item => labelOf(item).toLowerCase()));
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

  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyFor(labelOf(item));
    const list = groups.get(key);
    if (list) list.push(item);
    else groups.set(key, [item]);
  }
  return [...groups.values()];
}

/** The account the computer goes by: not the agents' own one, else the shortest name. */
export function mainAccount<T>(group: readonly T[], labelOf: (item: T) => string): T {
  return [...group].sort((a, b) => {
    const aAgents = stripAgentsSuffix(labelOf(a)) ? 1 : 0;
    const bAgents = stripAgentsSuffix(labelOf(b)) ? 1 : 0;
    if (aAgents !== bAgents) return aAgents - bAgents;
    return labelOf(a).length - labelOf(b).length;
  })[0];
}

/** What the computer said last, over whichever account; the disk from another one if the last didn't measure it. */
export function latestReading<T extends { ts: number | null; diskFree?: number | null; diskTotal?: number | null }>(
  rows: readonly T[],
  staleAfterMs?: number,
  now = Date.now(),
): T {
  const sorted = [...rows].sort((a, b) => {
    const aStale = machineStale({ ts: a.ts ?? 0 }, staleAfterMs, now) ? 1 : 0;
    const bStale = machineStale({ ts: b.ts ?? 0 }, staleAfterMs, now) ? 1 : 0;
    if (aStale !== bStale) return aStale - bStale;
    return (b.ts ?? 0) - (a.ts ?? 0);
  });
  const best = sorted[0];
  const withDisk = best.diskFree != null && best.diskTotal ? best : sorted.find(r => r.diskFree != null && r.diskTotal);
  return withDisk && withDisk !== best ? { ...best, diskFree: withDisk.diskFree, diskTotal: withDisk.diskTotal } : best;
}

/** Merge multiple accounts on the same physical computer (e.g. linuxbox and linuxbox-agents) into one entry. */
export function deduplicateMachineRows(
  rows: readonly MachineHealthRow[],
  machineList: readonly Machine[] = [],
  staleAfterMs?: number,
  now = Date.now(),
): { primaryName: string; aliases: string[]; row: MachineHealthRow }[] {
  return joinAccounts(rows, row => row.machine, machineList).map(group => {
    const primaryRow = mainAccount(group, row => row.machine);
    const meta = findMachineMeta(primaryRow.machine, machineList);
    return {
      primaryName: meta?.name?.trim() || primaryRow.machine,
      aliases: group.map(r => r.machine),
      row: { ...latestReading(group, staleAfterMs, now), machine: primaryRow.machine },
    };
  });
}

export function formatUsd(value: number): string {
  return `$${Math.max(0, value).toFixed(2)}`;
}

/** Whole dollars where a line is short, but the cents where they decide. */
export function formatShortUsd(value: number): string {
  return value < 10 ? formatUsd(value) : `$${Math.floor(value)}`;
}

export function formatLimitUsd(value: number): string {
  const safe = Math.max(0, value);
  return Number.isInteger(safe) ? `$${safe}` : `$${safe.toFixed(2)}`;
}

export function formatAmount(value: number, unit: MoneyUnit): string {
  if (unit === "dollars") return formatUsd(value);
  const safe = Math.max(0, value), number = safe.toLocaleString("en-US", { maximumFractionDigits: safe < 100 ? 1 : 0 });
  return `${number} ${unit === "credits" ? "credits" : "compute units"}`;
}

export function rentedDisplay(rented: RentedMachine) {
  const minutes = Math.max(0, Math.floor(rented.minutes));
  const spent = formatAmount(rented.spentUsd, rented.unit);
  const today = formatAmount(rented.todayUsd, rented.unit);
  const limit = rented.unit === "dollars" ? formatLimitUsd(rented.limitUsd) : formatAmount(rented.limitUsd, rented.unit);
  // One word for the unit is enough, and the line has to fit beside its bar in the narrow panel.
  const ofLimit = (value: number) => `Today ${rented.unit === "dollars" ? formatUsd(value) : formatAmount(value, rented.unit).split(" ")[0]} of ${limit}`;
  const fillPct = rented.limitUsd > 0 ? Math.min(100, Math.max(0, (rented.todayUsd / rented.limitUsd) * 100)) : 0;
  const unsure = mayStillCost(rented), off = !!rented.end && !unsure;
  const minutesText = unsure ? "May still cost" : off ? (endedByMoney(rented) ? "Off, money limit" : "Off") : `${minutes} min`;
  const spentText = unsure ? spent : off ? `cost ${spent}` : `${spent} so far`;
  return {
    title: `Rented ${rented.type}`,
    minutesText, spentText,
    color: unsure ? "var(--v2-warn)" : off ? "var(--v2-muted)" : "var(--v2-project-hue-8)",
    spentShort: spent,
    todayText: ofLimit(rented.todayUsd),
    /** Room for the longest text of the day, in digits, so nothing beside it moves while it grows. */
    todayRoom: `${Math.max(ofLimit(rented.limitUsd).length - 3, 0)}ch`,
    fillPct,
    ariaLabel: `Rented ${rented.type}, ${rented.project}, ${rented.end ? minutesText : `${minutes} minutes`}, ${spentText}, today ${today} of ${limit}`,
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
    // #19370: every machine that reports disk gets a Disk row, also when there is enough left;
    // a machine away or without a disk reading keeps none.
    const showDisk = !stale && disk !== null;
    const effectiveState: MachineState = rawState === "free" && disk?.level === "low" ? "busy" : rawState;

    const load = machineLoad(row.cpuPct);
    const loadPct = stale ? null : load.value;
    const loadAlert = !stale && loadPct !== null && loadPct > MACHINE_LOAD_WARN_PCT;

    const memKnown = !stale;
    const memPct = memKnown ? machineMemoryPct(row) : null;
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
