import { MACHINE_LOAD_DESCRIPTION, machineLoad } from "../../features/fleet/machineLoad";

/** All machine surfaces retain the actual load number, even when the track is full. */
export function MachineLoad({ pct }: { pct: number }) {
  const load = machineLoad(pct);
  return <div data-machine-load title={MACHINE_LOAD_DESCRIPTION} className="flex items-center gap-2 text-v2-small text-[var(--v2-muted)]">
    <span className="w-12 shrink-0">Load</span>
    <span role={load.value === null ? undefined : "meter"} aria-label="Load per core" aria-valuenow={load.value ?? undefined}
      aria-valuemin={0} aria-valuemax={Math.max(100, load.value ?? 0)} aria-valuetext={load.text}
      className="h-1.5 min-w-4 flex-1 overflow-hidden rounded-full bg-[var(--v2-track)]">
      <span className="block h-full" style={{ width: `${load.fill}%`, background: load.color }} />
    </span>
    <span className="shrink-0 tabular-nums" style={{ color: load.color }}>{load.text}</span>
  </div>;
}
