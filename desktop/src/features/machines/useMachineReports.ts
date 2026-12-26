// What each machine last told the hub. This is the hub's copy, so reading it often costs no SSH.
import { useEffect, useState } from "react";
import { useMachineHealthRefreshMs } from "../fleet/machineHealthStore";
import type { CapacityMachine } from "../../shared/api/capacity";
import type { HubClient } from "../../shared/api/client";

export type MachinesClient = Pick<HubClient, "capacity">;

export function useMachineReports(client: MachinesClient) {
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
