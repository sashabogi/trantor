import { useMachineHealthReading } from "../../../features/fleet/machineHealthStore";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import {
  knownProjects, type Card, type Economics, type FileHold, type HubClient, type LocalSession,
  type Message, type OverseerStatus, type Peer, type Proposal,
} from "../../../shared/api/client";
import { hasSeen, onSeenChange } from "../../../shared/seen";
import { addressedToMe } from "../../../features/inbox/needsYou";
import { orchRestorables, type RestorableSession } from "../../../features/workspace/herdr";
import { dismissedSessionsApi } from "../../../features/workspace/dismissedSessions";
import { visibleRestorables } from "../../../features/workspace/restorables";

const SLOW_MS = 60_000;
export type Interrupted = { rows: RestorableSession[]; drop: (project: string) => void };
type Reading<T> = { value: T; loaded: boolean; loading: boolean; error: string };

/** Retry retains the last successful reading; revisions prevent late responses replacing newer data. */
function usePoll<T>(load: () => Promise<T>, deps: unknown[], ms: number, initial: T, enabled = true) {
  const [reading, setReading] = useState<Reading<T>>({ value: initial, loaded: false, loading: enabled, error: "" });
  const pull = useRef<() => Promise<void>>(async () => {});
  const reload = useCallback(() => pull.current(), []);
  useEffect(() => {
    let alive = true;
    let request = 0;
    setReading({ value: initial, loaded: false, loading: enabled, error: "" });
    const refresh = async () => {
      if (!enabled) return;
      const revision = ++request;
      setReading(current => ({ ...current, loading: true }));
      try {
        const value = await load();
        if (alive && revision === request) setReading({ value, loaded: true, loading: false, error: "" });
      } catch (reason) {
        if (alive && revision === request) setReading(current => ({ ...current, loading: false,
          error: reason instanceof Error ? reason.message : String(reason) }));
      }
    };
    pull.current = refresh;
    void refresh();
    const timer = enabled && ms > 0 ? setInterval(() => void refresh(), ms) : undefined;
    return () => { alive = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- callers name the data source dependencies.
  }, [...deps, enabled]);
  return { ...reading, reload };
}

export function useDashboardData(client: HubClient) {
  const identity = usePoll(async () => {
    const name = await invoke<string>("identity_name", { base: client.baseUrl });
    if (!name?.trim()) throw new Error("Signed identity is unavailable");
    return name;
  }, [client], 0, "");
  const cards = usePoll<Card[]>(() => client.tasks(), [client], 12_000, []);
  const peers = usePoll<Peer[]>(() => client.peers(), [client], 15_000, []);
  const proposals = usePoll<Proposal[]>(() => client.proposals({ status: "pending" }).then(r => r.proposals ?? []), [client], SLOW_MS, []);
  const holds = usePoll<FileHold[]>(() => client.holds().then(r => r.holds), [client], SLOW_MS, []);
  const mail = usePoll<Message[]>(() => client.inbox(identity.value).then(r => (r.messages ?? []).filter(m => addressedToMe(m, identity.value))),
    [client, identity.value], 30_000, [], !!identity.value);
  const econ = usePoll<Economics | null>(() => client.economics(), [client], SLOW_MS, null);
  const machines = useMachineHealthReading(client);
  const overseer = usePoll<OverseerStatus | null>(() => client.overseerStatus(), [client], SLOW_MS, null);
  const open = usePoll<LocalSession[]>(() => invoke<LocalSession[]>("local_sessions"), [client], 30_000, []);
  const known = usePoll<string[]>(() => knownProjects(), [client], 5 * SLOW_MS, []);
  const interrupted = usePoll(async () => {
    const [fresh, dismissed] = await Promise.all([orchRestorables(), dismissedSessionsApi.list()]);
    return visibleRestorables(fresh, dismissed);
  }, [client], 0, []);
  const [dropped, setDropped] = useState<ReadonlySet<string>>(new Set());
  const [seenVersion, setSeenVersion] = useState(0);
  useEffect(() => onSeenChange(() => setSeenVersion(version => version + 1)), []);
  useEffect(() => setDropped(new Set()), [client]);
  const messages = useMemo(() => mail.value.filter(message => !hasSeen(message.id)), [mail.value, seenVersion]);
  const { reload: reloadPeers } = peers;
  const { reload: reloadProposals } = proposals;
  const { reload: reloadHolds } = holds;
  useEffect(() => client.streamEvents(event => {
    if (event.type.startsWith("presence")) void reloadPeers();
    if (event.type.startsWith("proposal.")) void reloadProposals();
    if (event.type.startsWith("hold.")) void reloadHolds();
  }), [client, reloadPeers, reloadProposals, reloadHolds]);
  const readings = { Identity: identity, Cards: cards, Seats: peers, Proposals: proposals, Holds: holds, Inbox: mail,
    Economics: econ, Machines: machines, Overseer: overseer, Sessions: open, Projects: known, Interrupted: interrupted };
  const reload = async () => { await Promise.all(Object.values(readings).map(reading => reading.reload())); };
  return {
    knownLoaded: known.loaded, loaded: [identity, cards, peers, proposals, holds, mail, known].every(reading => reading.loaded),
    loading: Object.values(readings).some(reading => reading.loading),
    error: Object.entries(readings).filter(([, reading]) => reading.error).map(([label, reading]) => `${label}: ${reading.error}`).join("; "), reload,
    me: identity.value, cards: cards.value, peers: peers.value, proposals: proposals.value, holds: holds.value,
    messages, allMessages: mail.value, econ: econ.value, machines: machines.value, overseer: overseer.value,
    open: open.value, known: known.value,
    interrupted: { rows: interrupted.value.filter(row => !dropped.has(row.project)), drop: (project: string) => setDropped(current => new Set(current).add(project)) },
  };
}
