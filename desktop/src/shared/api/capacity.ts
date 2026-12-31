// What GET /capacity answers: provider budgets, and each machine's last heartbeat.
export type SwitchCapacityProvider = {
  provider: string; machine: string; ageMs: number | null; ok: boolean;
  kind?: string; error?: string | null; via?: string | null; low?: boolean;
  remaining?: number | null; remainingPct?: number | null; currency?: string | null;
  unlimited?: boolean; resetTime?: number | null;
  windows?: { name: string; usedPct?: number | null; resetsAt?: number | null;
    locked?: string | boolean | null; scoped?: boolean; stale?: boolean; ageMs?: number | null }[];
};
/** #17965: what the process guardian of a machine reports. "off" carries no numbers; an older hub sends no guardian at all. */
export type GuardianState = { mode: "off" }
  | { mode: "dry-run" | "enforcing" | "stale"; leftovers: number; leftoverBytes: number; stopped24h: number; named?: string[] };
export type CapacityMachine = {
  machine: string; cpuPct: number | null; memUsed: number | null; memTotal: number | null;
  diskFree?: number | null; diskTotal?: number | null; memPressurePct?: number | null; state?: string;
  ts: number | null; stale: boolean; seatsOnline: number; guardian?: GuardianState | null;
};
export type SwitchCapacityReport = { ts: number; budgets: { providers: SwitchCapacityProvider[] }; machines?: CapacityMachine[] };
