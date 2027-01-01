// #19119: how full a machine's disk is and the one word for its state, the same on every screen.
import type { MachineHealthRow, MachinesHealthReport } from "../../shared/api/client";
import { machineStale } from "./MachineHealth";
import { MACHINE_LOAD_WARN_PCT } from "./machineLoad";

export const DISK_LOW_PCT = 15;
export const DISK_FULL_PCT = 7;
export const MACHINE_MEM_WARN_PCT = 85;
const MEMORY_FULL_PCT = 95;
const DAY_MS = 24 * 60 * 60 * 1000;
const GiB = 2 ** 30;

/** What both hub reports (/machines/health and /capacity) say about a machine. */
export type MachineNumbers = {
  cpuPct: number | null; memUsed: number | null; memTotal: number | null; ts: number | null;
  diskFree?: number | null; diskTotal?: number | null; memPressurePct?: number | null; state?: string;
};

export type DiskLevel = "ok" | "low" | "full";
export const DISK_COLOR = { ok: "var(--v2-text-2)", low: "var(--v2-warn)", full: "var(--v2-bad)" } as const satisfies Record<DiskLevel, string>;

export type DiskReading = { freePct: number; usedPct: number; level: DiskLevel; text: string };
export function machineDisk({ diskFree, diskTotal }: Pick<MachineNumbers, "diskFree" | "diskTotal">): DiskReading | null {
  if (diskFree == null || !diskTotal || diskFree < 0 || diskFree > diskTotal) return null;
  const free = (diskFree / diskTotal) * 100;
  const level = free < DISK_FULL_PCT ? "full" : free < DISK_LOW_PCT ? "low" : "ok";
  // Rounded down, so the number shown never says 7% while the colour already says less.
  const freePct = Math.floor(free);
  const gb = diskFree / GiB;
  return { freePct, usedPct: 100 - free, level, text: `${gb < 10 ? gb.toFixed(1) : Math.floor(gb)} GB free, ${freePct}%` };
}

/** Used share of memory for meters: pressure when measured, else raw used/total pages. A pressure
 * of exactly 100 is an old Mac CLI's placeholder (#19370), not a measurement — fall back. */
export function machineMemoryPct(m: Pick<MachineNumbers, "memUsed" | "memTotal" | "memPressurePct">): number | null {
  const pressure = m.memPressurePct;
  if (pressure != null && Number.isFinite(pressure) && pressure >= 0 && pressure < 100) return Math.round(pressure);
  const { memUsed, memTotal } = m;
  if (memUsed != null && memTotal != null && Number.isFinite(memUsed) && Number.isFinite(memTotal) && memTotal > 0 && memUsed >= 0)
    return Math.round((memUsed / memTotal) * 100);
  return null;
}

export const MACHINE_STATES = ["free", "busy", "full", "away"] as const;
export type MachineState = (typeof MACHINE_STATES)[number];
export const STATE_COLOR = {
  free: "var(--v2-ok)", busy: "var(--v2-warn)", full: "var(--v2-bad)", away: "var(--v2-muted)",
} as const satisfies Record<MachineState, string>;

/** The hub's word when it sends one (#19113), else the numbers. A heartbeat that stopped is away whatever was said last. */
export function machineState(m: MachineNumbers, staleAfterMs: number | undefined, now = Date.now()): MachineState {
  if (!m.ts || machineStale({ ts: m.ts }, staleAfterMs, now)) return "away";
  const word = MACHINE_STATES.find(state => state === m.state);
  if (word) return word;
  // A current Mac measures pressure via `memory_pressure`, but an older CLI there always sends 100
  // as a placeholder: that must not read as full.
  const pressure = m.memPressurePct ?? 100;
  if (machineDisk(m)?.level === "full" || (pressure >= MEMORY_FULL_PCT && pressure < 100)) return "full";
  const memory = machineMemoryPct(m) ?? 0;
  return (m.cpuPct ?? 0) > MACHINE_LOAD_WARN_PCT || memory > MACHINE_MEM_WARN_PCT ? "busy" : "free";
}

/** False once a machine has sent nothing for a day. */
export function seenToday(m: Pick<MachineNumbers, "ts">, now = Date.now()): boolean {
  return !!m.ts && now - m.ts < DAY_MS;
}
export function machinesOfToday(report: MachinesHealthReport | null, now = Date.now()): MachineHealthRow[] {
  return (report?.machines ?? []).filter(m => seenToday(m, now));
}
