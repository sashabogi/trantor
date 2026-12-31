import { machineState, STATE_COLOR, type MachineNumbers } from "../../features/fleet/machineCondition";

export function MachineStateWord({ machine, staleAfterMs }: { machine: MachineNumbers; staleAfterMs?: number }) {
  const state = machineState(machine, staleAfterMs);
  return <span data-machine-state={state} className="shrink-0 text-v2-small font-medium" style={{ color: STATE_COLOR[state] }}>{state}</span>;
}
