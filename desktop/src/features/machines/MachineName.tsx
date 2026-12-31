import { useEffect, useState } from "react";
import { machineApi, type Machine } from "./api";

let saved: Machine[] = [];
let pending: Promise<void> | null = null;
const listeners = new Set<() => void>();
export function refreshMachineNames() {
  pending ??= machineApi.list().then(result => { saved = result.machines; listeners.forEach(listener => listener()); })
    .finally(() => { pending = null; });
  return pending;
}
/** The saved machine list, one copy for every screen. */
export function useMachineList(): Machine[] {
  const [machines, setMachines] = useState(saved);
  useEffect(() => {
    const update = () => setMachines(saved);
    listeners.add(update);
    // A missing registry leaves the routing ID visible, so seats never lose their location.
    void refreshMachineNames().catch(() => {});
    return () => { listeners.delete(update); };
  }, []);
  return machines;
}
export function useMachineNames() {
  const machines = useMachineList();
  return (label: string) => machines.find(row => row.label === label)?.name ?? label;
}
export function MachineName({ label }: { label: string }) {
  const name = useMachineNames();
  return <>{name(label)}</>;
}
