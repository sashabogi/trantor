// The shell's data, built exactly the way classic AppShell builds it: known projects, the active
// project's hub, the signed identity, and the same peek-only inbox count (#v2-F).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { HubClient, hubForProject, knownProjects } from "../../shared/api/client";
import { countUnseen, onSeenChange } from "../../shared/seen";
import { useDecisionTotal } from "./decisions";
import { useNotifications } from "./useNotifications";
import { hubPacingSource } from "../dispatcher/alerts";
import { useAppUpdate } from "./useAppUpdate";

export const LOCAL_HUB = "http://127.0.0.1:4477";
const PROJECT_KEY = "trantor.v2.project";

function savedProject(): string {
  try { return localStorage.getItem(PROJECT_KEY) ?? ""; } catch { return ""; }
}

function useProjects() {
  const [projects, setProjects] = useState<string[]>([]);
  const [active, setActive] = useState<string>(savedProject);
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
      setActive(a => (a && all.includes(a) ? a : all[0] || ""));
    });
    void pull();
    const t = setInterval(pull, 45_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  useEffect(() => {
    if (!active) return;
    try { localStorage.setItem(PROJECT_KEY, active); } catch { /* storage blocked */ }
    void invoke("operator_checkout_set", { project: active }).catch(e => {
      console.warn(`[trantor] could not record the operator checkout for ${active}:`, e instanceof Error ? e.message : String(e));
    });
  }, [active]);
  return { projects, active, setActive, addProject };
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

/** Direct messages to the human that are not marked seen; peeking never moves the hub cursor. */
function useUnread(client: HubClient, me: string) {
  const [unread, setUnread] = useState(0);
  const ids = useRef<number[]>([]);
  useEffect(() => {
    if (!me) return;
    let alive = true;
    const pull = () => client.inbox(me).then(r => {
      if (!alive) return;
      ids.current = (r.messages ?? []).filter(m => m.to === me).map(m => m.id);
      setUnread(countUnseen(ids.current));
    }).catch(() => {});
    void pull();
    const t = setInterval(pull, 30_000);
    const off = client.streamEvents(ev => { if (ev.type === "message") void pull(); });
    const offSeen = onSeenChange(() => { if (alive) setUnread(countUnseen(ids.current)); });
    return () => { alive = false; clearInterval(t); off(); offSeen(); };
  }, [client, me]);
  return unread;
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
      if (alive) setStates(found);
    };
    void pull();
    const t = setInterval(() => void pull(), 10_000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  const live = useMemo(() => Object.keys(states).sort(), [states]);
  return { live, states };
}

export function useShellData() {
  const { projects, active, setActive, addProject } = useProjects();
  const [hub, setHub] = useState("");
  useEffect(() => { if (active) void hubForProject(active).then(setHub).catch(() => setHub("")); }, [active]);
  const me = useIdentity(hub);
  // With no pinned hub yet the local hub still answers, so screens always get a client.
  const client = useMemo(() => new HubClient(hub || LOCAL_HUB), [hub]);
  const unread = useUnread(client, me);
  const needsYou = useDecisionTotal(client);
  const { live, states: orchestratorStateMap } = useLiveProjects();
  const update = useAppUpdate();
  // #14680: pacing is read for the active project; none chosen yet means nothing polls.
  const pacing = useMemo(() => (active ? hubPacingSource(client, active) : undefined), [client, active]);
  useNotifications(client, me, pacing);
  return { projects, active, setActive, addProject, hub, me, client, unread, needsYou, live, states: orchestratorStateMap, update };
}
