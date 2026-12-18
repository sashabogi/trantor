// The shell's data, built exactly the way classic AppShell builds it: known projects, the active
// project's hub, the signed identity, and the same peek-only inbox count (#v2-F).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HubClient, hubForProject, knownProjects } from "../../shared/api/client";
import { useShellDecisions } from "./decisions";
import { useNotifications } from "./useNotifications";
import { keepSame } from "../../shared/keepSame";
import { hubPacingSource } from "../dispatcher/alerts";
import { PROJECT_KEY } from "./hangRecovery";
import { useAppUpdate } from "./useAppUpdate";

export const LOCAL_HUB = "http://127.0.0.1:4477";

function savedProject(): string {
  try { return localStorage.getItem(PROJECT_KEY) ?? ""; } catch { return ""; }
}

export function useProjects(pinnedProject: string | null = null) {
  const [projects, setProjects] = useState<string[]>([]);
  const [active, setActive] = useState<string>(() => pinnedProject ?? savedProject());
  // #13984: a project just created is real before the next poll lists it; a poll that began earlier must not drop it.
  const added = useRef(new Set<string>());
  const addProject = useCallback((name: string) => {
    added.current.add(name);
    setProjects(prev => (prev.includes(name) ? prev : [...prev, name].sort()));
  }, []);
  useEffect(() => {
    let alive = true;
    const pull = () => knownProjects().catch((): string[] => []).then(found => {
      if (!alive) return;
      for (const f of found) added.current.delete(f);
      const all = [...new Set([...found, ...added.current])].sort();
      setProjects(prev => (all.length === prev.length && all.every((v, i) => v === prev[i]) ? prev : all));
      setActive(a => pinnedProject ?? (a && all.includes(a) ? a : all[0] || ""));
    });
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
  return { projects, active, setActive: select, addProject };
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

/** One background snapshot of project -> orchestrator state (working | blocked | idle). */
export async function orchestratorStates(): Promise<Record<string, OrchestratorState>> {
  return invoke<Record<string, OrchestratorState>>("orchestrator_states").catch(() => ({}));
}

export async function liveOrchestratorProjects(): Promise<string[]> {
  return Object.keys(await orchestratorStates()).sort();
}

export function useLiveProjects() {
  const [states, setStates] = useState<Record<string, OrchestratorState>>({});
  useEffect(() => {
    let alive = true;
    const pull = async () => {
      const found = await orchestratorStates();
      if (alive) setStates(prev => keepSame(prev, found));
    };
    void pull();
    const t = setInterval(() => void pull(), 10_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const live = useMemo(() => Object.keys(states).sort(), [states]);
  return { live, states };
}

export function useShellData(pinnedProject: string | null = null) {
  const { projects, active, setActive: select, addProject } = useProjects(pinnedProject);
  const [route, setRoute] = useState<{ project: string; hub: string } | null>(null);
  const setActive = useCallback((project: string, hub: string) => {
    setRoute({ project, hub });
    select(project);
  }, [select]);
  // Startup and changes from the project list poll have no navigation request.
  const resolved = route?.project === active;
  const hub = resolved ? route.hub : "";
  useEffect(() => {
    if (!active || resolved) return;
    let alive = true;
    void hubForProject(active).catch(() => "").then(value => {
      if (alive) setRoute({ project: active, hub: value });
    });
    return () => { alive = false; };
  }, [active, resolved]);
  const me = useIdentity(hub);
  // With no pinned hub yet the local hub still answers, so screens always get a client.
  const client = useMemo(() => new HubClient(hub || LOCAL_HUB), [hub]);
  const { needsYou, decisionsFor } = useShellDecisions(client);
  const { live, states: orchestratorStateMap } = useLiveProjects();
  const update = useAppUpdate();
  // #14680: pacing is read for the active project; none chosen yet means nothing polls.
  const pacing = useMemo(() => (active ? hubPacingSource(client, active) : undefined), [client, active]);
  useNotifications(client, me, pacing);
  return { projects, active, setActive, addProject, hub, me, client, needsYou, decisionsFor, live, states: orchestratorStateMap, update };
}
