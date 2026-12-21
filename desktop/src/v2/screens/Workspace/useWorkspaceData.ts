// The real data behind the 2.0 Workspace: peers, the hosted orchestrator pane, cards, holds, autonomy (#13987).
import { useOwnMachineId } from "../../ui/useMachineId";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Card, FileHold, HubClient, Message, Peer, Proposal } from "../../../shared/api/client";
import { isPendingAskMessage } from "../../../shared/attention";
import { addressedToMe } from "../../../features/inbox/needsYou";
import { onSeenChange } from "../../../shared/seen";
import { useTasks } from "../../../shared/tasks";
import { usePendingHolds } from "../../../shared/FileHolds";
import { herdrSeats, type HerdrSeat } from "../../../features/workspace/herdr";
import { paneTargets } from "../../../features/workspace/paneTargets";
import { hostPeer, seatPeers, seatViews, type SeatView, type SubagentInfo } from "./seatModel";
import { coalesce, keepSame } from "../../../shared/keepSame";
import { usePaneAgent } from "../../../features/chat/usePaneAgent";

const POLL_MS = 12_000;
const SIGNALS_POLL_MS = 60_000;
/** #14997: every seat's heartbeat is a presence event; a working crew sends several a second. They are read as one. */
const PRESENCE_READ_MS = 1_000;

export type WorkspaceData = {
  /** null until the first read, so "no seats" is never claimed before the hub answered. */
  seats: SeatView[] | null;
  error: string | null;
  cards: Card[];
  holds: FileHold[];
  proposals: Proposal[];
  pendingAsks: Message[];
  refresh: () => void;
};

export function usePeerList(client: HubClient) {
  const [peers, setPeers] = useState<Peer[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useRef<() => void>(() => {});
  const refresh = useCallback(() => reload.current(), []);
  useEffect(() => { setPeers(null); setError(null); }, [client]);
  useEffect(() => {
    let alive = true;
    // An unchanged answer keeps the rows it already had, so nothing below re-renders for it.
    const load = () => client.peers().then(rows => { if (alive) { setPeers(prev => keepSame(prev, rows)); setError(null); } })
      .catch(reason => { if (alive) setError(reason instanceof Error ? reason.message : String(reason)); });
    reload.current = () => { void load(); };
    void load();
    const iv = setInterval(load, POLL_MS);
    // #14997: a presence event used to bump a counter that tore this effect down, re-subscribed the
    // stream and re-read the peers, once per heartbeat. The subscription now stays and the reads coalesce.
    const presence = coalesce(() => { void load(); }, PRESENCE_READ_MS);
    const off = client.streamEvents(ev => { if (ev.type?.startsWith("presence")) presence.ask(); });
    return () => { alive = false; reload.current = () => {}; clearInterval(iv); presence.stop(); off?.(); };
  }, [client]);
  return { peers, error, refresh };
}

export function useLocalPanes(project: string) {
  const [owned, setOwned] = useState<{ project: string; rows: HerdrSeat[] } | null>(null);
  const [version, setVersion] = useState(0);
  const refresh = useCallback(() => setVersion(v => v + 1), []);
  useEffect(() => {
    let alive = true;
    const look = () => {
      herdrSeats().then(rows => {
        const mine = { project, rows: rows.filter(r => r.project === project) };
        if (alive) setOwned(prev => keepSame(prev, mine));
      }).catch(() => {
        if (alive) setOwned(prev => prev?.project === project ? prev : { project, rows: [] });
      });
    };
    look();
    const iv = setInterval(look, POLL_MS);
    return () => { alive = false; clearInterval(iv); };
  }, [project, version]);
  return { rows: owned?.project === project ? owned.rows : null, refresh };
}

/** #14265: the orchestrator session's sub-agents, read from their transcript folder on the same cadence as the panes. */
function useSubagents(project: string): SubagentInfo[] {
  const [owned, setOwned] = useState<{ project: string; rows: SubagentInfo[] }>({ project, rows: [] });
  useEffect(() => {
    let alive = true;
    const look = () => {
      invoke<string>("subagents_list", { project })
        .then(raw => {
          // SAFETY: subagents_list answers a JSON array of SubagentInfo rows; anything else is dropped.
          const rows = JSON.parse(raw) as SubagentInfo[] | null;
          if (alive) setOwned(prev => keepSame(prev, { project, rows: Array.isArray(rows) ? rows : [] }));
        })
        .catch(() => {});
    };
    look();
    const iv = setInterval(look, POLL_MS);
    return () => { alive = false; clearInterval(iv); };
  }, [project]);
  return owned.project === project ? owned.rows : [];
}

function useProjectSignals(client: HubClient, project: string) {
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [seenTick, setSeenTick] = useState(0);
  useEffect(() => onSeenChange(() => setSeenTick(n => n + 1)), []);
  useEffect(() => {
    let alive = true;
    let me = "";
    const loadProposals = () => {
      client.proposals({ project, status: "pending" })
        .then(r => { if (alive) setProposals(prev => keepSame(prev, r.proposals ?? [])); })
        .catch(() => {});
    };
    const loadMessages = async () => {
      try {
        const identity = me || await invoke<string>("identity_name", { base: client.baseUrl });
        if (!alive || !identity?.trim()) return;
        me = identity;
        const mail = await client.inbox(me);
        if (!alive) return;
        const mine = (mail.messages ?? []).filter(m => addressedToMe(m, me) && (!m.project || m.project === project));
        setMessages(prev => keepSame(prev, mine));
      } catch {
        // Keep last known messages while offline or when identity is unavailable.
      }
    };
    loadProposals();
    void loadMessages();
    const timer = setInterval(() => { loadProposals(); void loadMessages(); }, SIGNALS_POLL_MS);
    const off = client.streamEvents(ev => {
      if (ev.type.startsWith("proposal.")) loadProposals();
      else if (ev.type === "message") void loadMessages();
    });
    return () => { alive = false; clearInterval(timer); off?.(); };
  }, [client, project]);
  return { proposals, messages, seenTick };
}

export function useWorkspaceData(client: HubClient, project: string): WorkspaceData {
  const machineId = useOwnMachineId();
  const { peers, error, refresh: refreshPeers } = usePeerList(client);
  const { rows, refresh: refreshPanes } = useLocalPanes(project);
  const provider = usePaneAgent(rows?.find(row => row.kind === "orch")?.surface, invoke);
  const subagents = useSubagents(project);
  const refresh = useCallback(() => { refreshPeers(); refreshPanes(); }, [refreshPeers, refreshPanes]);
  const cards = useTasks(client, project);
  const allHolds = usePendingHolds(client);
  const holds = useMemo(() => allHolds.filter(h => h.project === project), [allHolds, project]);
  const { proposals, messages, seenTick } = useProjectSignals(client, project);
  const pendingAsks = useMemo(
    () => messages.filter(m => isPendingAskMessage(m, messages, cards)),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seenTick re-evaluates answered questions
    [messages, cards, seenTick],
  );
  const built = useMemo(() => {
    // The local orchestrator wins the initial selection. Avoid attaching a provisional crew terminal first.
    if (!rows || (!peers && !rows.length)) return null;
    const orch = rows.find(r => r.kind === "orch") ?? null;
    const targets = paneTargets(seatPeers(peers ?? [], project, machineId), orch, hostPeer(peers ?? [], project, machineId), project)
      .map(target => target.isOrchestrator ? { ...target, brand: provider ?? "" } : target);
    return seatViews(targets, holds, rows.filter(r => r.kind === "helper"), subagents, machineId);
  }, [peers, rows, project, holds, subagents, machineId, provider]);
  // A seat nothing changed for stays the same object when another seat's heartbeat rebuilt the list.
  const kept = useRef<SeatView[] | null>(null);
  const seats = keepSame(kept.current, built);
  useEffect(() => { kept.current = seats; }, [seats]);
  return { seats, error, cards, holds, proposals, pendingAsks, refresh };
}

export type MayDo = { label: string; title: string } | null;

export type Autonomy = { harness?: string; baton?: string; push?: boolean; commit?: boolean };

/** The resolved dials from `autonomy_get`'s JSON; undefined when the CLI sent none. */
export function parseAutonomy(raw: string): Autonomy | undefined {
  // SAFETY: autonomy_get prints the installed CLI's JSON contract; every field is read as optional.
  return (JSON.parse(raw) as { resolved?: Autonomy }).resolved;
}

/** What the project's autonomy dials let a seat do, read from the same `autonomy_get` the classic composer reads. */
export function useMayDo(project: string): MayDo {
  const [mayDo, setMayDo] = useState<MayDo>(null);
  useEffect(() => {
    let alive = true;
    setMayDo(null);
    invoke<string>("autonomy_get", { project }).then(raw => {
      if (!alive) return;
      const r = parseAutonomy(raw);
      if (!r) return;
      const auto = r.harness === "bypass";
      setMayDo({
        label: auto ? "New sessions: full auto" : "New sessions: asks first",
        title: `${auto ? "Runs without asking" : "Asks before edits and commands"}; applies to new sessions and handoffs; commit ${r.commit ? "allowed" : "asks"}; push ${r.push ? "allowed" : "asks"}`,
      });
    }).catch(() => {});
    return () => { alive = false; };
  }, [project]);
  return mayDo;
}

/** The card a seat is working: its own assignee in doing or testing, never someone else's.
 *  #14514: the hub lists cards oldest-first and `find` took the FIRST open card, so a seat with
 *  an old never-closed card (the orchestrator's September spike) pinned its row to it forever.
 *  The card a seat is on NOW is the one it touched LAST: candidates rank by updated, newest first. */
export function cardOf(cards: Card[], seat: SeatView): Card | undefined {
  const newest = (assignee: string) => cards
    .filter(c => (c.status === "doing" || c.status === "testing") && c.assignee === assignee)
    .sort((a, b) => (b.updated ?? b.ts ?? 0) - (a.updated ?? a.ts ?? 0))[0];
  return newest(seat.session) ?? newest(seat.agent);
}
