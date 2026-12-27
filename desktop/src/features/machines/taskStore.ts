// The long work on a machine added earlier (#18436): copying projects, updating, finishing setup.
// One task per machine, kept here so it goes on when the page is closed.
import { useSyncExternalStore } from "react";
import { machineStream } from "./onboardingTransport";
import { stepId, type Row, type Step, type Stream } from "./onboardingTypes";

/** present: asked for, but the machine had it already. */
export type CopyState = "waiting" | "running" | "ok" | "present" | "failed" | "skipped" | "stopped";
export type Copy = { project: string; state: CopyState; reason?: string };
export type MachineTask = {
  label: string; kind: "add" | "update" | "setup"; busy: boolean;
  copies: Copy[]; at?: number; of?: number; steps: Step[]; error?: string;
  stopping?: boolean;
  /** The stop itself did not go through; over once the run ends. */
  stopError?: string;
  /** The person stopped this run before the command answered. */
  stopped?: boolean;
  /** Why add-projects would not start at all: said once, not once per project. */
  refused?: string;
  /** A step after copying failed in this run. */
  broke?: string;
  /** Setup did not finish: kept through later runs until a setup succeeds, so copies are not called done.
   *  An empty reason means the person stopped it. */
  unfinished?: { reason: string; projects: string[] };
};

const UNCONFIRMED = "Trantor did not confirm the result. Update the CLI, then try again.";
const isCopyState = (value: string | undefined): value is CopyState => value === "running" || value === "ok" || value === "failed" || value === "skipped";

/** `later` holds the projects asked for again while this run goes on: this run's last row is not about them. */
function apply(task: MachineTask, row: Row, later: ReadonlySet<string> | undefined): MachineTask {
  const next = { ...task };
  const { project, state } = row;
  if (row.id === "projects" && project && isCopyState(state)) {
    // The CLI skips what the machine has; that is the outcome asked for, not a problem.
    const copy: Copy = state === "skipped" && row.reason === "already on the machine" ? { project, state: "present" } : { project, state, reason: row.reason };
    next.copies = next.copies.some(saved => saved.project === project)
      ? next.copies.map(saved => saved.project === project ? copy : saved)
      : [...next.copies, copy];
    next.at = row.at ?? next.at;
    next.of = row.of ?? next.of;
  } else if (stepId(row.id) && state !== undefined) {
    const step = { id: row.id, state, reason: row.reason, next: row.next };
    next.steps = next.steps.some(saved => saved.id === step.id) ? next.steps.map(saved => saved.id === step.id ? step : saved) : [...next.steps, step];
    if (state === "failed") {
      next.error = row.reason || "This step could not finish.";
      if (step.id !== "projects") next.broke = next.error;
    }
  }
  if (row.failed) next.copies = next.copies.map(copy => row.failed?.includes(copy.project) && !later?.has(copy.project) && copy.state !== "failed" ? { ...copy, state: "failed", reason: copy.reason ?? row.reason } : copy);
  if (row.ok === false) next.error = row.reason || next.error || (row.failed?.length ? undefined : "This task could not finish.");
  return next;
}

/** What still needs a setup after a run: `arrived` were copied by it, `lost` says the command never answered. */
function setupLeft(task: MachineTask, arrived: string[], lost: string | undefined, passed: boolean): MachineTask["unfinished"] {
  const saved = task.unfinished;
  if (task.kind === "update") return saved;
  if (task.kind === "setup" && passed && !task.broke) return undefined;
  const reason = task.broke ?? (task.kind === "setup" || arrived.length ? lost ?? (task.kind === "setup" ? task.error : undefined) : undefined);
  if (!reason) return saved;
  return { reason, projects: [...new Set([...(saved?.projects ?? []), ...arrived])] };
}

export function createMachineTasks(stream: Stream) {
  let tasks: readonly MachineTask[] = [];
  const subscribers = new Set<() => void>();
  // One task per machine at a time: projects asked for while one copies wait here for their turn.
  const queued = new Map<string, Set<string>>();
  const running = new Map<string, ReturnType<Stream>>();
  const stops = new Set<string>();
  const get = (label: string) => tasks.find(task => task.label === label);
  const put = (task: MachineTask) => {
    tasks = [...tasks.filter(saved => saved.label !== task.label), task];
    subscribers.forEach(fn => fn());
  };
  const run = async (task: MachineTask, args: string[]) => {
    const { label } = task;
    put(task);
    let answered = false;
    let passed = false;
    let failure: string | undefined;
    try {
      const flow = stream(args, row => {
        if (row.ok !== undefined) { answered = true; passed = row.ok; }
        const current = get(label);
        if (current) put(apply(current, row, queued.get(label)));
      });
      running.set(label, flow);
      await flow.done;
      if (!answered) failure = UNCONFIRMED;
    } catch (error) { failure = error instanceof Error ? error.message : "The connection failed. Check the machine and try again."; }
    running.delete(label);
    // A stop that lost the race with the last row changes nothing: the command did finish.
    const stopped = stops.delete(label) && !answered;
    const current = get(label);
    if (!current) return;
    const next = queued.get(label);
    queued.delete(label);
    if (stopped) {
      const copies = current.copies.map((copy): Copy => copy.state === "waiting" || copy.state === "running" ? { project: copy.project, state: "stopped" } : copy);
      const arrived = copies.filter(copy => copy.state === "ok" && args.includes(copy.project)).map(copy => copy.project);
      const unfinished = current.kind === "setup" || arrived.length
        ? { reason: current.broke ?? "", projects: [...new Set([...(current.unfinished?.projects ?? []), ...arrived])] }
        : current.unfinished;
      put({ ...current, busy: false, stopping: false, stopError: undefined, stopped: true, copies, unfinished, error: current.broke });
      return;
    }
    const sharedFailure = current.steps.some(step => step.id === "git" && step.state === "failed");
    const began = !sharedFailure && current.steps.length > 0 || current.copies.some(copy => args.includes(copy.project) && ["running", "ok", "failed"].includes(copy.state));
    if (current.kind === "add" && answered && !passed && !began) {
      // Nothing was copied and the queued ones would hear the same answer.
      const dropped = current.copies.filter(copy => copy.state !== "waiting");
      put({ ...current, busy: false, copies: dropped, error: undefined, refused: current.error });
      return;
    }
    const unfinished = (copy: Copy) => !next?.has(copy.project) && (copy.state === "waiting" || copy.state === "running");
    // Only what this run left unfinished carries its failure: an old failed copy says nothing about it.
    const carried = current.copies.some(unfinished);
    const copies = current.copies.map(copy => unfinished(copy) ? { ...copy, state: "failed" as const, reason: copy.reason ?? failure ?? current.error ?? UNCONFIRMED } : copy);
    const left = setupLeft(current, copies.filter(copy => copy.state === "ok" && args.includes(copy.project)).map(copy => copy.project),
      answered ? undefined : failure, passed);
    if (next) {
      put({ ...current, copies, unfinished: left });
      await start(label, "add", addArgs(label, [...next]), copies, false);
      return;
    }
    // With a last row the command answered, and its failed exit adds nothing to what the rows said.
    const listed = answered && copies.some(copy => args.includes(copy.project) && copy.state === "failed");
    put({ ...current, busy: false, stopping: false, stopError: undefined, copies, unfinished: left, error: current.error ?? (carried || listed ? undefined : failure) });
  };
  const flags = (projects: string[]) => projects.flatMap(project => ["--project", project]);
  const addArgs = (label: string, projects: string[]) => ["add-projects", label, ...flags(projects)];
  const start = (label: string, kind: MachineTask["kind"], args: string[], copies: Copy[] = [], idle = true): Promise<void> => {
    if (idle && get(label)?.busy) return Promise.resolve();
    return run({ label, kind, busy: true, copies, steps: [], unfinished: get(label)?.unfinished, of: kind === "add" ? args.filter(arg => arg === "--project").length : undefined }, args);
  };
  return {
    get, snapshot: () => tasks,
    subscribe: (fn: () => void) => { subscribers.add(fn); return () => { subscribers.delete(fn); }; },
    add: (label: string, projects: string[]) => {
      const current = get(label);
      if (current?.busy && (current.kind !== "add" || current.stopping)) return Promise.resolve();
      const saved = current?.copies ?? [];
      // One that is waiting or copying already is not asked for twice.
      const wanted = projects.filter(project => !current?.busy || !saved.some(copy => copy.project === project && (copy.state === "waiting" || copy.state === "running")));
      if (!wanted.length) return Promise.resolve();
      const fresh = (project: string): Copy => ({ project, state: "waiting" });
      // Trying one again keeps its place and leaves the others as they are.
      const copies = [...saved.map(copy => wanted.includes(copy.project) ? fresh(copy.project) : copy),
        ...wanted.filter(project => !saved.some(copy => copy.project === project)).map(fresh)];
      if (current?.busy) {
        queued.set(label, new Set([...(queued.get(label) ?? []), ...wanted]));
        put({ ...current, copies });
        return Promise.resolve();
      }
      return start(label, "add", addArgs(label, wanted), copies);
    },
    stop: async (label: string) => {
      const task = get(label), flow = running.get(label);
      if (!task?.busy || task.stopping || !flow) return;
      stops.add(label);
      put({ ...task, stopping: true, stopError: undefined });
      try { await flow.cancel(); }
      catch {
        stops.delete(label);
        const current = get(label);
        if (current?.busy) put({ ...current, stopping: false, stopError: "Could not stop the task. Keep Trantor open and wait for it to finish." });
      }
    },
    update: (label: string) => start(label, "update", ["update", label], get(label)?.copies),
    setup: (label: string, projects: string[]) => start(label, "setup", ["setup", label, ...flags(projects)], get(label)?.copies),
    forget: (label: string) => { tasks = tasks.filter(task => task.label !== label || task.busy); subscribers.forEach(fn => fn()); },
  };
}
export const machineTasks = createMachineTasks(machineStream);
export type MachineTasks = ReturnType<typeof createMachineTasks>;
export function useMachineTasks(store: MachineTasks) { return useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot); }
