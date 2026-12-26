// The long work on a machine added earlier (#18436): copying projects, updating, finishing setup.
// One task per machine, kept here so it goes on when the page is closed.
import { useSyncExternalStore } from "react";
import { machineStream } from "./onboardingTransport";
import { stepId, type Row, type Step, type Stream } from "./onboardingTypes";

export type CopyState = "waiting" | "running" | "ok" | "failed" | "skipped";
export type Copy = { project: string; state: CopyState; reason?: string };
export type MachineTask = {
  label: string; kind: "add" | "update" | "setup"; busy: boolean;
  copies: Copy[]; at?: number; of?: number; steps: Step[]; error?: string;
};

const UNCONFIRMED = "Trantor did not confirm the result. Update the CLI, then try again.";
const isCopyState = (value: string | undefined): value is CopyState => value === "running" || value === "ok" || value === "failed" || value === "skipped";

function apply(task: MachineTask, row: Row): MachineTask {
  const next = { ...task };
  const { project, state } = row;
  if (row.id === "projects" && project && isCopyState(state)) {
    const copy: Copy = { project, state, reason: row.reason };
    next.copies = next.copies.some(saved => saved.project === project)
      ? next.copies.map(saved => saved.project === project ? copy : saved)
      : [...next.copies, copy];
    next.at = row.at ?? next.at;
    next.of = row.of ?? next.of;
  } else if (stepId(row.id) && state !== undefined) {
    const step = { id: row.id, state, reason: row.reason, next: row.next };
    next.steps = next.steps.some(saved => saved.id === step.id) ? next.steps.map(saved => saved.id === step.id ? step : saved) : [...next.steps, step];
    if (state === "failed") next.error = row.reason || "This step could not finish.";
  }
  if (row.failed) next.copies = next.copies.map(copy => row.failed?.includes(copy.project) && copy.state !== "failed" ? { ...copy, state: "failed", reason: copy.reason ?? row.reason } : copy);
  if (row.ok === false) next.error = row.reason || next.error || (row.failed?.length ? undefined : "This task could not finish.");
  return next;
}

export function createMachineTasks(stream: Stream) {
  let tasks: readonly MachineTask[] = [];
  const subscribers = new Set<() => void>();
  const get = (label: string) => tasks.find(task => task.label === label);
  const put = (task: MachineTask) => {
    tasks = [...tasks.filter(saved => saved.label !== task.label), task];
    subscribers.forEach(fn => fn());
  };
  const run = async (task: MachineTask, args: string[]) => {
    const { label } = task;
    put(task);
    let answered = false;
    let failure: string | undefined;
    try {
      await stream(args, row => {
        if (row.ok !== undefined) answered = true;
        const current = get(label);
        if (current) put(apply(current, row));
      }).done;
      if (!answered) failure = UNCONFIRMED;
    } catch (error) { failure = error instanceof Error ? error.message : "The connection failed. Check the machine and try again."; }
    const current = get(label);
    if (!current) return;
    const unfinished = (copy: Copy) => copy.state === "waiting" || copy.state === "running";
    const hit = current.copies.some(unfinished) || current.copies.some(copy => copy.state === "failed");
    put({
      ...current, busy: false,
      copies: current.copies.map(copy => unfinished(copy) ? { ...copy, state: "failed", reason: copy.reason ?? failure ?? current.error ?? UNCONFIRMED } : copy),
      // A failure that a project already carries is not said twice.
      error: current.error ?? (hit ? undefined : failure),
    });
  };
  const start = (label: string, kind: MachineTask["kind"], args: string[], copies: Copy[] = []) => {
    if (get(label)?.busy) return Promise.resolve();
    return run({ label, kind, busy: true, copies, steps: [], of: kind === "add" ? args.filter(arg => arg === "--project").length : undefined }, args);
  };
  const flags = (projects: string[]) => projects.flatMap(project => ["--project", project]);
  return {
    get, snapshot: () => tasks,
    subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    add: (label: string, projects: string[]) => {
      if (!projects.length) return Promise.resolve();
      const saved = get(label)?.copies ?? [];
      const fresh = (project: string): Copy => ({ project, state: "waiting" });
      // Trying one again keeps its place and leaves the others as they are.
      const copies = [...saved.map(copy => projects.includes(copy.project) ? fresh(copy.project) : copy),
        ...projects.filter(project => !saved.some(copy => copy.project === project)).map(fresh)];
      return start(label, "add", ["add-projects", label, ...flags(projects)], copies);
    },
    update: (label: string) => start(label, "update", ["update", label], get(label)?.copies),
    setup: (label: string, projects: string[]) => start(label, "setup", ["setup", label, ...flags(projects)], get(label)?.copies),
    forget: (label: string) => { tasks = tasks.filter(task => task.label !== label || task.busy); subscribers.forEach(fn => fn()); },
  };
}
export const machineTasks = createMachineTasks(machineStream);
export type MachineTasks = ReturnType<typeof createMachineTasks>;
export function useMachineTasks(store: MachineTasks) { return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot); }
