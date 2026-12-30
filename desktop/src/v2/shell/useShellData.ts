// The shell's data, built exactly the way classic AppShell builds it: known projects, the active
// project's hub, the signed identity, and the same peek-only inbox count (#v2-F).
import type { Retry } from "../../shared/retry";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { knownProjects, type HubClient } from "../../shared/api/client";
import { useShellDecisions } from "./decisions";
import { useNotifications } from "./useNotifications";
import { keepSame } from "../../shared/keepSame";
import { TOO_SLOW } from "../../shared/tooSlow";
import { hubPacingSource } from "../dispatcher/alerts";
import { PROJECT_KEY } from "./hangRecovery";
import { useAppUpdate } from "./useAppUpdate";
import { useProjectHub } from "./useProjectHub";

function savedProject(): string {
  try { return localStorage.getItem(PROJECT_KEY) ?? ""; } catch { return ""; }
}

export function useProjects(pinnedProject: string | null = null) {
  const [projects, setProjects] = useState<string[]>([]);
  const [poll, setPoll] = useState(0);
  const [active, setActive] = useState<string>(() => pinnedProject ?? savedProject());
  // #13984: a project just created is real before the next poll lists it; a poll that began earlier must not drop it.
  const added = useRef(new Set<string>());
  const addProject = useCallback((name: string) => {
    added.current.add(name);
    setProjects(prev => (prev.includes(name) ? prev : [...prev, name].sort()));
  }, []);
  useEffect(() => {
    let alive = true;
    const pull = () => {
      setPoll(n => n + 1);
      return knownProjects().catch((): string[] => []).then(found => {
        if (!alive) return;
        for (const f of found) added.current.delete(f);
        const all = [...new Set([...found, ...added.current])].sort();
        setProjects(prev => (all.length === prev.length && all.every((v, i) => v === prev[i]) ? prev : all));
        setActive(a => pinnedProject ?? (a && all.includes(a) ? a : all[0] || ""));
      });
    };
    void pull();
    const t = setInterval(pull, 45_000);
    return () => { alive = false; clearInterval(t); };
  }, [pinnedProject]);
  useEffect(() => {
    if (!active) return;
    if (!pinnedProject) {
      try { localStorage.setItem(PROJECT_KEY, active); } catch { /* storage blocked */ }
    }
    void invoke("operator_checkout_set", { project: active }).catch(e => {
      console.warn(`[trantor] could not record the operator checkout for ${active}:`, e instanceof Error ? e.message : String(e));
    });
  }, [active, pinnedProject]);
  const select = useCallback((project: string) => setActive(pinnedProject ?? project), [pinnedProject]);
  return { projects, active, setActive: select, addProject, poll };
}

function useIdentity(hub: string) {
  const [me, setMe] = useState("");
  useEffect(() => {
    let alive = true;
    void invoke<string>("identity_name", { base: hub || undefined }).then(name => { if (alive) setMe(name); }).catch(() => {});
    return () => { alive = false; };
  }, [hub]);
  return me;
}

/** A live orchestrator's state from herdr (#14589): mid-turn, waiting on a picker, or up and quiet. */
export type OrchestratorState = "working" | "blocked" | "idle";

// On a busy Mac herdr can answer too late. The sessions are still there, so the last answer stands.
let known: Record<string, OrchestratorState> = {};

/** One background snapshot of project -> orchestrator state (working | blocked | idle). */
export async function orchestratorStates(): Promise<Record<string, OrchestratorState>> {
  try { known = await invoke<Record<string, OrchestratorState>>("orchestrator_states"); }
  catch (error) { if (error !== TOO_SLOW) known = {}; }
  return known;
}

export async function liveOrchestratorProjects(): Promise<string[]> {
  return Object.keys(await orchestratorStates()).sort();
}

const RETRY_LOOK_MS = 10_000;
/** While one waits, look as often as its screen may be read, so the mark goes soon after it is back. */
const RETRY_LOOK_AGAIN_MS = 5_000;

/** #18736: which of the working orchestrators only try again to reach their API. */
function useRetries(states: Record<string, OrchestratorState>): Record<string, Retry> {
  const [retries, setRetries] = useState<Record<string, Retry>>({});
  const working = Object.keys(states).filter(p => states[p] === "working").sort().join("\n");
  const waiting = Object.keys(retries).length > 0;
  useEffect(() => {
    if (!working) { setRetries(prev => keepSame(prev, {})); return; }
    let alive = true;
    const look = () => {
      void invoke<Record<string, Retry> | null>("orchestrator_retries", { projects: working.split("\n") }).catch(() => null)
        .then(found => { if (alive) setRetries(prev => keepSame(prev, found ?? {})); });
    };
    look();
    const t = setInterval(look, waiting ? RETRY_LOOK_AGAIN_MS : RETRY_LOOK_MS);
    return () => { alive = false; clearInterval(t); };
  }, [working, waiting]);
  return retries;
}

export function useLiveProjects() {
  const [states, setStates] = useState<Record<string, OrchestratorState>>({});
  useEffect(() => {
    let alive = true;
    let latest = 0;
    const pull = () => {
      const reading = ++latest;
      void orchestratorStates().then(found => {
        if (alive && reading === latest) setStates(prev => keepSame(prev, found));
      });
    };
    void pull();
    const t = setInterval(() => void pull(), 10_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const live = useMemo(() => Object.keys(states).sort(), [states]);
  const retries = useRetries(states);
  return { live, states, retries };
}

// The known-projects poll drives this read; herdr keeps its separate ten-second cadence.
export function useProjectActivity(client: HubClient, poll: number) {
  const [activeAt, setActiveAt] = useState<Record<string, number>>({});
  useEffect(() => {
    if (!poll) return;
    let alive = true;
    void client.projectActivity().catch(() => null).then(activity => {
      if (alive && activity) setActiveAt(prev => keepSame(prev, activity));
    });
    return () => { alive = false; };
  }, [client, poll]);
  return activeAt;
}

export function useShellData(pinnedProject: string | null = null) {
  const { projects, active, setActive: select, addProject, poll } = useProjects(pinnedProject);
  const { hub, client, setHub } = useProjectHub(active);
  const setActive = useCallback((project: string, next: string) => {
    setHub(project, next);
    select(project);
  }, [select, setHub]);
  const activeAt = useProjectActivity(client, poll);
  const me = useIdentity(hub);
  const { needsYou, needsYouKnown, decisionsFor } = useShellDecisions(client);
  const { live, states: orchestratorStateMap, retries } = useLiveProjects();
  const update = useAppUpdate();
  // #14680: pacing is read for the active project; none chosen yet means nothing polls.
  const pacing = useMemo(() => (active ? hubPacingSource(client, active) : undefined), [client, active]);
  useNotifications(client, me, pacing);
  return { projects, active, setActive, addProject, hub, me, client, needsYou, needsYouKnown, decisionsFor, live, activeAt, states: orchestratorStateMap, retries, update };
}
