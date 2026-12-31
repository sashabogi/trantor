import { machineLoad } from "./machineLoad";
// #13920: live CPU/memory per seat-hosting machine, in the fleet bar beside the seat counts.
// Monitoring doctrine — STATE, not events: the hub keeps the latest beat per machine, and the
// greyed "stale" mark IS the honest "unreachable" signal (no alerts). No reporting machine, no
// segment. Memory renders as GB = GiB-rounded used/total, like every system monitor.
import { useMachineHealthValue } from "./machineHealthStore";
import { HubClient, type MachineHealthRow, type MachinesHealthReport } from "../../shared/api/client";

const GiB = 2 ** 30;
const gb = (bytes: number) => Math.round(bytes / GiB);

export function machineStale(m: Pick<MachineHealthRow, "ts">, staleAfterMs: number | undefined, now = Date.now()): boolean {
  return now - m.ts > (staleAfterMs || 90_000);
}

export function machineHealthLine(m: MachineHealthRow): string {
  return `Load ${machineLoad(m.cpuPct).text} · ${gb(m.memUsed)}/${gb(m.memTotal)} GB`;
}

/** The bar segment: one greyed, marked row per machine. Pure — the tests feed rows directly. */
export function MachineHealthRows({ report }: { report: MachinesHealthReport | null }) {
  const rows = report?.machines ?? [];
  if (!rows.length) return null;
  return (
    <>
      {rows.map(m => {
        const stale = machineStale(m, report?.staleAfterMs);
        const age = Math.max(0, Math.round((Date.now() - m.ts) / 1000));
        return (
          <span key={m.machine} data-machine={m.machine}
            title={stale
              ? `${m.machine} unreachable — no heartbeat for ${age}s (stale past ${Math.round((report?.staleAfterMs || 90_000) / 1000)}s)`
              : `${m.machine} — 1-min load over cores; memory used of total`}
            className={`flex shrink-0 items-center gap-1.5 text-[10.5px] ${stale ? "opacity-45" : ""}`}>
            <span className="shrink-0 whitespace-nowrap text-[var(--color-tr-muted)]">{m.machine}</span>
            <span className="tr-mono whitespace-nowrap">{machineHealthLine(m)}{stale ? " · stale" : ""}</span>
          </span>
        );
      })}
    </>
  );
}

/** All screens share the latest beat and the refresh interval chosen in Machines Settings.
 * Failed reads retain the report; polling ticks still age it into the stale state. */
export function useMachinesHealth(client: HubClient): MachinesHealthReport | null {
  return useMachineHealthValue(client);
}
