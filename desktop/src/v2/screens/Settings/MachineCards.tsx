import { useEffect, useState, type ReactNode } from "react";
import { useMachineHealthRefreshMs } from "../../../features/fleet/machineHealthStore";
import type { Machine } from "../../../features/machines/api";
import { leftoversLine, machineStates, memoryLine, reportLine, seatsLine, type MachineState } from "../../../features/machines/machineState";
import type { CapacityMachine } from "../../../shared/api/capacity";
import type { HubClient } from "../../../shared/api/client";
import { MachineLoad } from "../../ui/MachineLoad";

export type MachinesClient = Pick<HubClient, "capacity">;

function useReports(client: MachinesClient) {
  const refreshMs = useMachineHealthRefreshMs();
  const [reports, setReports] = useState<CapacityMachine[] | null>(null);
  const [error, setError] = useState("");
  useEffect(() => { setReports(null); setError(""); }, [client]);
  useEffect(() => {
    let alive = true;
    let reading = false;
    const read = async () => {
      if (reading) return;
      reading = true;
      try { const next = await client.capacity(); if (alive) { setReports(next.machines ?? []); setError(""); } }
      catch (cause) { if (alive) setError(cause instanceof Error ? cause.message : String(cause)); }
      finally { reading = false; }
    };
    void read();
    const timer = setInterval(() => void read(), refreshMs);
    return () => { alive = false; clearInterval(timer); };
  }, [client, refreshMs]);
  return { reports, error };
}

function Health({ report }: { report?: CapacityMachine }) {
  const silent = reportLine(report);
  const measured = report?.ts ? report : undefined;
  return <div className="flex flex-col gap-1 text-v2-body text-[var(--v2-text-2)]">
    {silent && <p className="m-0 text-[var(--v2-muted)]">{silent}</p>}
    {measured && measured.cpuPct !== null && <div className="max-w-[320px]"><MachineLoad pct={measured.cpuPct} /></div>}
    <p className="m-0">{measured ? `Memory ${memoryLine(measured)} · ` : ""}{seatsLine(report)}</p>
    {measured && <p className="m-0 break-words">Leftovers: {leftoversLine(measured)}</p>}
  </div>;
}

function Card({ state, known, action, progress }: { state: MachineState; known: boolean; action?: ReactNode; progress?: ReactNode }) {
  return <div data-machine={state.label} className="flex items-start gap-3 rounded-lg border border-[var(--v2-edge)] p-3">
    <div className="flex min-w-0 flex-1 flex-col gap-1.5">
      <div>
        <strong className="text-v2-base">{state.name}</strong>
        <div className="text-v2-body text-[var(--v2-muted)]">{state.added?.ssh ?? state.label}</div>
        {state.added?.versions && <div className="text-v2-small text-[var(--v2-muted)]">{state.added.versions}</div>}
      </div>
      {known && <Health report={state.report} />}
      {progress}
    </div>
    {action}
  </div>;
}

/** Every computer with how it is doing. State only: a silent machine says for how long, and nothing alerts. */
export function MachineCards({ client, machines, local, action, progress }: { client: MachinesClient; machines: Machine[]; local: string; action: (machine: Machine) => ReactNode; progress?: (machine: Machine) => ReactNode }) {
  const { reports, error } = useReports(client);
  return <>
    {error && <p role="status" className="m-0 text-v2-body text-[var(--v2-warn)]">Can't read how the machines are doing: {error}</p>}
    {machineStates(machines, local, reports ?? []).map(state => <Card key={state.label} state={state} known={reports !== null} progress={state.added && progress?.(state.added)} action={state.added && action(state.added)} />)}
  </>;
}
