// Settings, Machines (#18436): the list of computers, and a page for each one.
import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import type { HubClient } from "../../../shared/api/client";
import { machineApi, type Machine } from "../../../features/machines/api";
import { refreshMachineNames } from "../../../features/machines/MachineName";
import { machineStates } from "../../../features/machines/machineState";
import { onboardingStore, useMachineFlows, type OnboardingStore } from "../../../features/machines/onboardingStore";
import { machineTasks, useMachineTasks, type MachineTasks } from "../../../features/machines/taskStore";
import { standing, testProjects, type MachineShow } from "../../../features/machines/pageModel";
import { useMachineDetails } from "../../../features/machines/useMachineDetails";
import { useMachineReports, type MachinesClient } from "../../../features/machines/useMachineReports";
import { useSignedInHere } from "../../../features/machines/useSignedInHere";
import type { AgentId } from "../../../features/machines/onboardingTypes";
import { Button } from "../../ui/Button";
import { ErrorState } from "../../ui/ErrorState";
import { Icon } from "../../ui/Icon";
import { PageHeader } from "../../ui/PageHeader";
import { MachineAdd, MachineProgress } from "./MachineAdd";
import { StandingChip } from "./MachineBits";
import { MachineDetail } from "./MachineDetail";
import { MachineHere } from "./MachineHere";
import { HERE_PAGE, MachineList } from "./MachineList";
import { MachineRemove } from "./MachineRemove";
import { NewAgentMachine } from "./NewAgentMachine";
import { LocalMachineSettings, MACHINE_WORDS } from "./OperatorSettings";
import { RentPlaces } from "./RentPlaces";
import { RentedMachines } from "./RentedMachines";
import { rowMatches } from "./sections";

export type { MachinesClient };
type Props = { client: MachinesClient; hub?: HubClient; query?: string; project: string; projects: string[]; tasks?: MachineTasks; onboarding?: OnboardingStore; onNotReady?: (count: number) => void };

export function MachinesPage({ client, hub, query = "", project, projects, tasks = machineTasks, onboarding = onboardingStore, onNotReady }: Props) {
  const [machines, setMachines] = useState<Machine[]>([]);
  const [local, setLocal] = useState("");
  const [adding, setAdding] = useState(false);
  const [selected, setSelected] = useState<string>();
  const [open, setOpen] = useState<string>();
  const [removing, setRemoving] = useState<Machine | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const flows = useMachineFlows(onboarding);
  const running = useMachineTasks(tasks);
  const { reports, error: reportError } = useMachineReports(client);
  const signedIn = useSignedInHere();
  const added = machines.filter(row => row.label !== local);
  const { details, refresh } = useMachineDetails(added.map(row => row.label));

  const reload = useCallback(async () => {
    setError(null);
    try { const listed = await machineApi.list(); setMachines(listed.machines); setLocal(listed.local); }
    catch (e) { setError(String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void reload(); }, [reload]);
  const joined = flows.map(flow => flow.label ?? "").join("|");
  useEffect(() => { if (joined) void reload(); }, [joined, reload]);
  const changed = () => { void reload(); void refreshMachineNames().catch(() => {}); };

  // A machine is read again when a task on it ends.
  const working = [...new Set([...running.filter(task => task.busy).map(task => task.label), ...flows.flatMap(flow => flow.busy && flow.label ? [flow.label] : [])])].sort().join("|");
  const wasWorking = useRef(working);
  useEffect(() => {
    const now = working.split("|");
    for (const label of wasWorking.current.split("|")) if (label && !now.includes(label)) void refresh(label);
    wasWorking.current = working;
  }, [working, refresh]);

  // Back on the list, focus returns to the button that opened the page.
  const from = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (open || !from.current) return;
    document.querySelector<HTMLElement>(`[data-open="${CSS.escape(from.current)}"]`)?.focus();
    from.current = undefined;
  }, [open]);
  const openPage = (page: string) => { from.current = page; setOpen(page); };
  const back = () => setOpen(undefined);

  const settingUp = (label: string) => running.some(task => task.label === label && task.busy)
    || flows.some(flow => flow.label === label && flow.busy && (flow.phase === "invite" || flow.phase === "setup"));
  const allRead = !loading && !error && added.every(row => details[row.label] && !details[row.label].loading);
  const notReady = added.filter(row => standing(details[row.label]?.show, settingUp(row.label)) === "not-ready").length;
  useEffect(() => { if (allRead) onNotReady?.(notReady); }, [allRead, notReady, onNotReady]);
  const busy = (label: string) => working.split("|").includes(label);
  // This Mac is listed even when the machine list can't be read: its settings live on its page.
  const states = loading ? [] : machineStates(machines, local || HERE_PAGE, reports ?? []);
  const shown = added.find(row => row.label === open);
  const here = open === HERE_PAGE;
  const test = (show: MachineShow, name: string, target: string, agent: AgentId) => {
    const device = onboarding.adopt({ label: show.label, ssh: show.ssh, name, projects: [...new Set([...testProjects(show), target])], agents: show.agents });
    void onboarding.test(device, target, agent);
  };
  const reportFor = (label: string) => states.find(state => state.label.toLowerCase() === label.toLowerCase())?.report;
  const addMachine = (device?: string) => { setSelected(device); setAdding(true); };
  const unlisted = flows.filter(flow => !machines.some(machine => machine.label === flow.label));
  const localSearch = !!query.trim() && Object.values(MACHINE_WORDS).some(words => rowMatches(query, words));

  return <>
    {here && <MachineHere report={states.find(state => state.here)?.report} signedIn={signedIn} query={query} onBack={back} />}
    {shown && <MachineDetail key={shown.label} machine={shown} detail={details[shown.label]} report={reportFor(shown.label)}
      task={running.find(task => task.label === shown.label)} flow={flows.find(flow => flow.label === shown.label)}
      busy={busy(shown.label)} settingUp={settingUp(shown.label)} onBack={back}
      onCheck={() => void refresh(shown.label)} onRemove={() => setRemoving(shown)} onRenamed={() => { changed(); void refresh(shown.label); }}
      onAdd={names => void tasks.add(shown.label, names)}
      onFinish={show => void tasks.setup(shown.label, show.projects.map(row => row.project))}
      onUpdate={() => void tasks.update(shown.label)}
      onTest={(show, target, agent) => test(show, shown.name || shown.label, target, agent)}
      onStop={() => void tasks.stop(shown.label)} onAddMachine={() => addMachine()}
      onStopTest={() => { const flow = flows.find(row => row.label === shown.label); if (flow) void onboarding.cancel(flow.device); }} />}
    {!here && !shown && <>
      <PageHeader title="Machines" subtitle="The computers your agents work on."
        actions={<Button variant="primary" icon={<Icon icon={Plus} size={14} />} onClick={() => addMachine()}>Add a machine</Button>} />
      {loading && <p role="status">Reading machines…</p>}
      {error && !removing && <ErrorState title="Machines could not be updated" detail={error} onRetry={() => void reload()} />}
      {reportError && <p role="status" className="m-0 text-v2-body text-[var(--v2-warn)]">Can't read how the machines are doing: {reportError}</p>}
      {!loading && !error && !added.length && !unlisted.length && <p className="m-0 text-v2-body text-[var(--v2-muted)]">No other machines added yet.</p>}
      {!loading && <MachineList machines={machines} signedIn={signedIn} onOpen={openPage} onRetry={label => void refresh(label)}
        rows={states.map(state => ({ state, detail: details[state.label], busy: settingUp(state.label), task: running.find(task => task.label === state.label) }))} />}
      {unlisted.map(flow => <div key={flow.device} className="flex flex-col gap-1 rounded-xl border border-[var(--v2-edge)] bg-[var(--v2-panel)] p-[14px]">
        <div className="flex items-center gap-2"><strong className="text-v2-base">{flow.name}</strong><StandingChip standing="busy" /></div>
        <MachineProgress flow={flow} store={onboarding} onOpen={() => addMachine(flow.device)} />
      </div>)}
      {hub && <RentedMachines client={hub} />}
      {hub && <RentPlaces client={hub} />}
      {!loading && <NewAgentMachine query={query} machines={machines} local={local} project={project} projects={projects} />}
      {localSearch && <LocalMachineSettings query={query} />}
    </>}
    {adding && <MachineAdd project={project} projects={[...new Set([...projects, ...(project ? [project] : [])])]} device={selected} store={onboarding} onClose={() => { setAdding(false); changed(); }} />}
    {removing && <MachineRemove machine={removing} onClose={() => setRemoving(null)}
      onRemoved={() => { onboarding.forget(removing.label); tasks.forget(removing.label); setOpen(undefined); changed(); }} />}
  </>;
}
