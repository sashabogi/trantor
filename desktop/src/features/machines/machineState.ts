// What Settings, Machines says about each computer: its last heartbeat in a few plain lines (#18233).
import type { CapacityMachine } from "../../shared/api/capacity";
import { seenToday } from "../fleet/machineCondition";
import type { Machine } from "./api";

export type MachineState = { label: string; name: string; here: boolean; added?: Machine; report?: CapacityMachine };

/** This machine first, then the added ones, then any other that reported to the hub within a day. */
export function machineStates(added: Machine[], local: string, reports: readonly CapacityMachine[], now = Date.now()): MachineState[] {
  const rows = new Map<string, MachineState>();
  if (local) rows.set(local.toLowerCase(), { label: local, name: "This machine", here: true });
  for (const machine of added) {
    const key = machine.label.toLowerCase();
    rows.set(key, { ...(rows.get(key) ?? { label: machine.label, name: machine.name || machine.label, here: false }), added: machine });
  }
  for (const report of reports) {
    const key = report.machine.toLowerCase();
    if (!rows.has(key) && !seenToday(report, now)) continue;
    rows.set(key, { ...(rows.get(key) ?? { label: report.machine, name: report.machine, here: false }), report });
  }
  return [...rows.values()];
}

const MiB = 1024 ** 2, GiB = 1024 ** 3;
const size = (bytes: number) => bytes >= GiB ? `${(bytes / GiB).toFixed(1)} GB` : `${Math.round(bytes / MiB)} MB`;

export function memoryLine({ memUsed, memTotal }: CapacityMachine): string {
  return memUsed === null || !memTotal ? "not reported" : `${Math.round(memUsed / GiB)} of ${Math.round(memTotal / GiB)} GB`;
}

export function workingLine(report: CapacityMachine | undefined): string {
  const seats = report?.seatsOnline ?? 0;
  return `${seats} ${seats === 1 ? "agent" : "agents"} working`;
}

export function leftoversLine({ guardian }: CapacityMachine): string {
  if (!guardian || guardian.mode === "off" || guardian.mode === "stale") return "not watched";
  const { leftovers, leftoverBytes, stopped24h, named = [] } = guardian;
  // Each name is a group of the largest ones with its own count: "node ×3 (1.2 GiB, session)".
  const names = named.length ? `: ${named.join("; ").replace(/ GiB/g, " GB")}` : "";
  const now = leftovers ? `${leftovers} ${leftovers === 1 ? "process" : "processes"} using ${size(leftoverBytes)}${names}.` : "none.";
  return guardian.mode === "dry-run" ? `${now} Only reported, nothing is stopped.` : `${now} ${stopped24h || "None"} stopped in the last day.`;
}

function lasting(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} h` : `${Math.round(hours / 24)} days`;
}

export function reportLine(report: CapacityMachine | undefined, now = Date.now()): string {
  if (!report?.ts) return "No health report from this machine.";
  return report.stale ? `No report for ${lasting(now - report.ts)}. These are the last known numbers.` : "";
}
