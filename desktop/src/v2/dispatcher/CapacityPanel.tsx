// #14675 (Dispatcher B8): what the planner sees, read from a B0 Snapshot. Unknown stays
// unknown: a missing observation never renders as zero or as full.

type Observation<T> = { value: T | null; status: "ok" | "unknown" | "stale" | "error"; reason: string | null };
export type CapacityWindow = {
  id: string; kind: "quota" | "prepaid" | "daily"; unit: "quotaMillionths" | "usdMicros";
  resetsAtMs: number | null; capacity: number | null; remaining: Observation<number>; reserve: number; heldLiability: number;
};
export type CapacityAccount = { id: string; provider: string; status: "verified" | "unmapped"; windows: CapacityWindow[] };
export type CapacityMachine = { id: string; maxSeats: number; activeSeats: number; health: Observation<{ cpuPct: number | null; memPressurePct: number | null }> };
export type CapacityBreaker = { id: string; state: "closed" | "open" | "half-open"; lastCause: string | null; retryAtMs: number | null };
/** The B0 SnapshotSchema fields this panel reads. */
export type CapacitySnapshot = {
  asOfMs: number; accounts: CapacityAccount[]; machines: CapacityMachine[];
  breakers: CapacityBreaker[]; degraded: string[];
};

export function formatUnit(unit: CapacityWindow["unit"], v: number): string {
  return unit === "usdMicros" ? `$${(v / 1_000_000).toFixed(2)}` : `${(v / 10_000).toFixed(1)}%`;
}

export function windowLine(w: CapacityWindow): string {
  if (w.remaining.value === null) return `${w.kind}: unknown (${w.remaining.reason ?? w.remaining.status})`;
  const left = formatUnit(w.unit, w.remaining.value);
  const held = w.heldLiability > 0 ? `, ${formatUnit(w.unit, w.heldLiability)} held` : "";
  const stale = w.remaining.status === "ok" ? "" : ` (${w.remaining.status})`;
  return `${w.kind}: ${left} left${held}${stale}`;
}

type Props = { snapshot: CapacitySnapshot | null; nowMs: number };

export function CapacityPanel({ snapshot, nowMs }: Props) {
  if (!snapshot) return <section aria-label="Capacity" className="px-2 py-1.5 text-v2-small text-[var(--v2-muted)]">No capacity snapshot yet.</section>;
  const ageS = Math.max(0, Math.round((nowMs - snapshot.asOfMs) / 1000));
  const open = snapshot.breakers.filter(b => b.state !== "closed");
  return (
    <section aria-label="Capacity" className="flex flex-col gap-1 px-2 py-1.5 text-v2-small">
      <div className="text-[var(--v2-muted)]">Snapshot {ageS}s old</div>
      {snapshot.accounts.map(a => (
        <div key={a.id}>
          <div className="font-medium text-[var(--v2-text)]">{a.provider} · {a.id}{a.status === "unmapped" && <span className="text-[var(--v2-warn)]"> (unmapped)</span>}</div>
          {a.windows.map(w => <div key={w.id} className="v2-mono truncate text-[var(--v2-muted)]">{windowLine(w)}</div>)}
        </div>
      ))}
      {snapshot.machines.map(m => (
        <div key={m.id} className="v2-mono truncate text-[var(--v2-muted)]">
          {m.id}: {m.activeSeats}/{m.maxSeats} seats{m.health.value?.cpuPct != null ? `, cpu ${Math.round(m.health.value.cpuPct)}%` : m.health.value ? "" : ", health unknown"}
        </div>
      ))}
      {open.map(b => <div key={b.id} className="text-[var(--v2-bad)]">Breaker {b.id} {b.state}{b.lastCause ? `: ${b.lastCause}` : ""}</div>)}
      {snapshot.degraded.length > 0 && <div className="text-[var(--v2-warn)]">Degraded: {snapshot.degraded.join(", ")}</div>}
    </section>
  );
}
