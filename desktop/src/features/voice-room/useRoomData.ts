import { useEffect, useMemo, useRef, useState } from "react";
import type { HubClient, Peer } from "../../shared/api/client";
import { keepSame } from "../../shared/keepSame";
import { loadTasks, useTasks } from "../../shared/tasks";
import { readBalances, visibleBalanceRows, type PlansReport } from "../../v2/shell/useBalances";
import { useMachineHealthReading } from "../fleet/machineHealthStore";
import { createLiveApi } from "../live/api";
import { useDocumentVisible } from "../live/sight";
import { cardsInWork, roomMachines, roomPlans, roomThings, startOf, workingProjects } from "./roomData";
import { readRoomLive } from "./roomLive";

const PEERS_MS = 10_000;
const LIVE_MS = 30_000;
const PLANS_MS = 5 * 60_000;
const CLOCK_MS = 15_000;
/** A hub that has said nothing for this long is said to be gone. */
export const SILENT_MS = 45_000;

/** What a panel knows: still reading, not readable, or the value and when it came. */
export type Known<T> = { state: "reading" | "lost" } | { state: "known"; value: T; at: number };
const READING = { state: "reading" } as const, LOST = { state: "lost" } as const;

/** Reads again while the window can be seen; one lost answer keeps what was read before. */
function useReading<T>(read: () => Promise<T>, every: number, visible: boolean): Known<T> {
  const [held, setHeld] = useState<{ read: () => Promise<T>; known: Known<T> }>({ read, known: READING });
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    const pull = () => void read().then(value => {
      if (alive) setHeld(now => ({ read, known: { state: "known", at: Date.now(), value: now.read === read && now.known.state === "known" ? keepSame(now.known.value, value) : value } }));
    }).catch(() => { if (alive) setHeld(now => now.read === read && now.known.state === "known" ? now : { read, known: LOST }); });
    pull();
    const timer = setInterval(pull, every);
    return () => { alive = false; clearInterval(timer); };
  }, [read, every, visible]);
  return held.read === read ? held.known : READING;
}
function useNow() {
  const [now, setNow] = useState(Date.now);
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), CLOCK_MS); return () => clearInterval(timer); }, []);
  return now;
}
/** True after 45 seconds without an answer in a window that can be seen, until the next answer. */
function useSilent(answeredAt: number | null, visible: boolean) {
  const [silent, setSilent] = useState(false);
  useEffect(() => { setSilent(false); }, [answeredAt]);
  useEffect(() => {
    if (!visible || silent) return;
    const timer = setTimeout(() => setSilent(true), SILENT_MS);
    return () => clearTimeout(timer);
  }, [answeredAt, visible, silent]);
  return silent;
}
/** Until the board was read once, a project without a card is only one whose card isn't known. */
function useCards(client: HubClient, now: number) {
  const cards = useTasks(client), [known, setKnown] = useState<HubClient | null>(null);
  useEffect(() => {
    if (known === client) return;
    let alive = true;
    void loadTasks(client).then(() => { if (alive) setKnown(client); }).catch(() => {});
    return () => { alive = false; };
  }, [client, known, now]);
  return { cards, known: known === client };
}
/** When each card went into work, from its own history. */
function useStarts(client: HubClient, wanted: string, now: number) {
  const asked = useRef(new Set<number>()), [starts, setStarts] = useState<ReadonlyMap<number, number | null>>(new Map());
  useEffect(() => {
    const ids = new Set(wanted.split(" ").filter(Boolean).map(Number));
    // A card that left work and comes back started again, so its history is read again.
    for (const id of asked.current) if (!ids.has(id)) asked.current.delete(id);
    for (const id of ids) {
      if (asked.current.has(id)) continue;
      asked.current.add(id);
      void client.card(id).then(({ task }) => setStarts(held => new Map(held).set(id, task && startOf(task)))).catch(() => { asked.current.delete(id); });
    }
  }, [client, wanted, now]);
  return starts;
}

const NOBODY: Peer[] = [];
/** Everything in the room comes from here, and all of it is what the app knows elsewhere too. */
export function useRoomData(client: HubClient, states: Record<string, string>) {
  const clock = useNow(), visible = useDocumentVisible();
  const api = useMemo(() => createLiveApi(client.baseUrl), [client.baseUrl]);
  const readPeers = useMemo(() => () => client.peers(), [client]), readLive = useMemo(() => () => readRoomLive(api), [api]);
  const readPlans = useMemo(() => async (): Promise<PlansReport> => readBalances(client), [client]);
  const seats = useReading(readPeers, PEERS_MS, visible), live = useReading(readLive, LIVE_MS, visible), plans = useReading(readPlans, PLANS_MS, visible);
  const { cards, known: cardsKnown } = useCards(client, clock), machines = useMachineHealthReading(client);
  const answeredAt = seats.state === "known" ? seats.at : null, silent = useSilent(answeredAt, visible);
  // Without a hub the numbers stay those of its last answer: nothing counts on by itself.
  const now = silent && answeredAt !== null ? answeredAt : clock, peers = seats.state === "known" ? seats.value : NOBODY;
  const inWork = useMemo(() => cardsInWork(peers, states, cards, now), [peers, states, cards, now]);
  const starts = useStarts(client, [...inWork.values()].flatMap(card => card ? [card.id] : []).join(" "), clock);
  const projects = useMemo(() => workingProjects(inWork, starts, peers, now, cardsKnown), [inWork, starts, peers, now, cardsKnown]);
  const things = useMemo(() => live.state === "known" ? { ...live, value: roomThings(live.value, now) } : live, [live, now]);
  return {
    clock, api, silent, answeredAt, things,
    projects: seats.state === "known" ? { ...seats, value: projects } : seats,
    plans: plans.state === "known" ? { ...plans, value: roomPlans(visibleBalanceRows(plans.value), now) } : plans,
    machines: machines.value ? roomMachines(machines.value.machines, machines.value.staleAfterMs, now) : [],
  };
}
export type RoomData = ReturnType<typeof useRoomData>;
