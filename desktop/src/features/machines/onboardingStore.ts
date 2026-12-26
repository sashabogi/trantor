import { useSyncExternalStore } from "react";
import { machineStream } from "./onboardingTransport";
import { readAgents, readyResult, stepId, type AgentId, type Choice, type Flow, type Operation, type Row, type Stream } from "./onboardingTypes";

function progress(flow: Flow, operation: Operation, row: Row): Flow {
  const next = { ...flow };
  if (row.label) next.label = row.label;
  if (row.ssh) next.ssh = row.ssh;
  const agents = readAgents(row.report ?? row);
  if (agents) next.agents = agents;
  if (operation === "invite") {
    if (row.state === "waiting") { next.command = row.command; next.expiresAt = row.expiresAt; }
    if (row.state === "expired") { next.expired = true; next.command = undefined; }
    if (row.state === "joined" || row.state === "checked") next.command = undefined;
  }
  if (operation === "setup" && stepId(row.id) && row.state !== undefined) {
    const step = { id: row.id, state: row.state, reason: row.reason, next: row.next };
    const exists = next.steps.some(saved => saved.id === row.id);
    next.steps = exists ? next.steps.map(saved => saved.id === row.id ? step : saved) : [...next.steps, step];
  }
  if (operation === "test" && row.state) next.testState = row.state;
  if (row.state === "failed" || row.ok === false) next.error = row.reason || "This step could not finish. Check the machine and try again.";
  return next;
}
function projects(flow: Flow): string[] { return flow.projects.flatMap(project => ["--project", project]); }
export function createOnboardingStore(stream: Stream) {
  let flows: Flow[] = [];
  const subscribers = new Set<() => void>();
  const running = new Map<string, { cancel: () => Promise<void>; done: Promise<void> }>();
  const get = (device: string) => flows.find(row => row.device === device);
  const set = (device: string, change: Partial<Flow>) => {
    flows = flows.map(row => row.device === device ? { ...row, ...change } : row);
    subscribers.forEach(fn => fn());
  };
  const execute = async (device: string, operation: Operation, args: string[]) => {
    if (running.has(device)) return;
    set(device, { busy: true, error: undefined });
    let last: Row = {};
    const run = stream(args, row => {
      last = row;
      const flow = get(device);
      if (flow && !(operation === "invite" && (flow.cancelling || flow.cancelled))) set(device, progress(flow, operation, row));
    });
    running.set(device, run);
    try {
      await run.done;
      const complete = operation === "invite" ? ["checked", "expired", "failed"].includes(last.state ?? "") : last.ok !== undefined;
      if (!complete && !get(device)?.cancelling && !get(device)?.cancelled) set(device, { error: "Trantor did not confirm the result. Update the CLI, then check this step again." });
    }
    catch (error) { if (!get(device)?.cancelling && !get(device)?.cancelled) set(device, { error: get(device)?.error || (error instanceof Error ? error.message : "The connection failed. Check the machine and try again.") }); }
    finally { running.delete(device); set(device, { busy: false }); }
    return last;
  };
  const setup = async (device: string, step?: string) => {
    const flow = get(device);
    if (!flow?.label || running.has(device)) return;
    set(device, { phase: "setup" });
    const result = await execute(device, "setup", ["setup", flow.label, ...projects(flow), ...(step ? ["--step", step] : [])]);
    if (result?.ok === true && !get(device)?.steps.some(row => row.state === "failed") && !get(device)?.error) set(device, { phase: "agents" });
  };
  const invite = async (choice: Choice) => {
    if (running.has(choice.device) || get(choice.device)?.label) return;
    flows = [...flows.filter(row => row.device !== choice.device), { device: choice.device, name: choice.name, projects: choice.projects, account: choice.account, phase: "invite", busy: false, steps: [], agents: [] }];
    const result = await execute(choice.device, "invite", ["invite", "--device", choice.device, "--name", choice.name, ...(choice.account ? ["--account", choice.account] : [])]);
    if (result?.state === "checked" && !get(choice.device)?.error && !get(choice.device)?.cancelled && !get(choice.device)?.cancelling) await setup(choice.device);
  };
  const check = async (device: string) => {
    const flow = get(device);
    if (flow?.ssh) await execute(device, "check", ["check", "--ssh", flow.ssh, ...projects(flow)]);
  };
  const test = async (device: string, project: string, agent: AgentId) => {
    const flow = get(device);
    if (!flow?.label || !flow.projects.includes(project) || running.has(device)) return;
    if (!flow.agents.some(row => row.id === agent && row.installed === true && row.signedIn !== false)) return;
    set(device, { phase: "test", testState: "starting", stopping: false, commit: undefined, branch: undefined });
    const result = await execute(device, "test", ["test", flow.label, "--project", project, "--agent", agent]);
    if (get(device)?.stopping && !(result && readyResult(result))) set(device, { phase: "agents", stopping: false, error: "Stopped." });
    else if (result && readyResult(result) && !get(device)?.error) set(device, { phase: "ready", stopping: false, commit: result.commit, branch: result.branch });
    else set(device, { phase: "agents", error: get(device)?.error || "The test did not confirm a commit and a stopped agent. Check the machine before trying again." });
  };
  const cancel = async (device: string) => {
    const flow = get(device);
    const invitation = flow?.phase === "invite" && !flow.label;
    if (invitation) set(device, { cancelling: true, command: undefined, expiresAt: undefined, error: undefined });
    if (flow?.phase === "test" && flow.busy) set(device, { stopping: true });
    try {
      await running.get(device)?.cancel();
      if (invitation) set(device, { cancelling: false, cancelled: true });
      return true;
    } catch {
      set(device, { cancelling: false, stopping: false, error: "Could not stop the task. Keep Trantor open and wait for it to finish." });
      return false;
    }
  };
  const renew = async (device: string) => {
    const flow = get(device), run = running.get(device);
    if (!flow || flow.label) return;
    if (run) { if (!await cancel(device)) return; await run.done.catch(() => {}); }
    await invite(flow);
  };
  /** A machine added earlier has no flow after a restart: make one from what it just answered, so it can be tested. */
  const adopt = (machine: Pick<Flow, "name" | "projects" | "agents"> & { label: string; ssh: string }) => {
    const saved = flows.find(row => row.label === machine.label);
    if (saved && (saved.busy || running.has(saved.device))) return saved.device;
    const device = saved?.device ?? `machine:${machine.label}`;
    const flow: Flow = { ...machine, device, phase: "agents", busy: false, steps: saved?.steps ?? [] };
    flows = [...flows.filter(row => row.device !== device), flow];
    subscribers.forEach(fn => fn());
    return device;
  };
  const forget = (label: string) => {
    flows = flows.filter(flow => flow.label !== label || flow.busy);
    subscribers.forEach(fn => fn());
  };
  return { get, snapshot: () => flows, subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; }, invite, setup, check, test, cancel, renew, adopt, forget };
}
export const onboardingStore = createOnboardingStore(machineStream);
export type OnboardingStore = ReturnType<typeof createOnboardingStore>;
export function useMachineFlows(store = onboardingStore) { return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot); }
