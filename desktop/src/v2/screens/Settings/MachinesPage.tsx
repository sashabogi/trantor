import { useCallback, useEffect, useState } from "react";
import { machineApi, type Machine } from "../../../features/machines/api";
import { refreshMachineNames } from "../../../features/machines/MachineName";
import { Button } from "../../ui/Button";
import { Dialog } from "../../ui/Dialog";
import { ErrorState } from "../../ui/ErrorState";
import { Section } from "../../ui/Section";

import { MachineCards, type MachinesClient } from "./MachineCards";
import { LocalMachineSettings } from "./OperatorSettings";
import { onboardingStore, useMachineFlows } from "../../../features/machines/onboardingStore";
import { MachineAdd, MachineProgress } from "./MachineAdd";
import { NewAgentMachine } from "./NewAgentMachine";

export function MachinesPage({ client, query = "", project, projects }: { client: MachinesClient; query?: string; project: string; projects: string[] }) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [local, setLocal] = useState("");
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string>();
  const flows = useMachineFlows();
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    setLoading(true); setError(null);
    try { const listed = await machineApi.list(); setMachines(listed.machines); setLocal(listed.local); }
    catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const joined = flows.map(flow => flow.label ?? "").join("|");
  useEffect(() => { if (joined) void reload(); }, [joined, reload]);
  const changed = () => { void reload(); void refreshMachineNames().catch(() => {}); };
  const remove = async () => {
    if (!removing || busy) return;
    setBusy(true); setError(null);
    try { await machineApi.remove(removing.label); onboardingStore.forget(removing.label); setRemoving(null); changed(); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  };
  return <><Section title="Machines" sub="The computers where your seats run. Leftovers are programs an agent started that kept running after it ended.">
    <div className="flex flex-col gap-3">
      <div><Button variant="primary" onClick={() => { setSelected(undefined); setAdding(true); }}>Add a machine</Button></div>
      {loading && <p role="status">Reading machines…</p>}
      {error && !removing && <ErrorState title="Machines could not be updated" detail={error} onRetry={() => void reload()} />}
      {!loading && !error && !machines.length && <p>No other machines added yet.</p>}
      {flows.filter(flow => !machines.some(machine => machine.label === flow.label)).map(flow => <div key={flow.device} className="rounded-lg border border-[var(--v2-edge)] p-3"><strong>{flow.name}</strong><MachineProgress flow={flow} onOpen={() => { setSelected(flow.device); setAdding(true); }} /></div>)}
      {!loading && <MachineCards client={client} machines={machines} local={local} progress={row => { const flow = flows.find(flow => flow.label === row.label); return flow && <MachineProgress flow={flow} onOpen={() => { setSelected(flow.device); setAdding(true); }} />; }} action={row => <Button variant="danger" disabledReason={flows.some(flow => flow.label === row.label && flow.busy) ? "Wait for setup to finish" : null} onClick={() => { setError(null); setRemoving(row); }}>Remove {row.name}</Button>} />}
    </div>
    {adding && <MachineAdd projects={[...new Set([...projects, ...(project ? [project] : [])])]} device={selected} onClose={() => { setAdding(false); changed(); }} />}
    {removing && <Dialog title={`Remove ${removing.name}?`} destructive onClose={() => { if (!busy) setRemoving(null); }} footer={<><Button disabledReason={busy ? "Removing the saved route" : null} onClick={() => setRemoving(null)}>Cancel</Button><Button variant="danger-confirm" busy={busy} onClick={() => void remove()}>Remove machine</Button></>}><p>This removes its saved SSH route from this app. Running seats keep running; their remote controls need the route. Stop those seats first if you no longer need them.</p>{error && <ErrorState title="Machine could not be removed" detail={error} />}</Dialog>}
  </Section>
  {!loading && <NewAgentMachine query={query} machines={machines} local={local} project={project} projects={projects} />}
  <LocalMachineSettings query={query} /></>;
}
