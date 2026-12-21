// One place the Agents screen reads from: peers, cards, plans, machines, and who is waiting on the human (#13992).
import { useCallback, useEffect, useMemo, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Card, HubClient, Message, Peer } from "../../../shared/api/client";
import { isPendingAskMessage, onAttentionSeenChange, seatSeenAt } from "../../../shared/attention";
import { onSeenChange } from "../../../shared/seen";
import { usePeers } from "../../../shared/presence";
import { useTasks } from "../../../shared/tasks";
import { useMachinesHealth } from "../../../features/fleet/MachineHealth";
import { addressedToMe } from "../../../features/inbox/needsYou";
import { useBalances } from "../../shell/useBalances";
import { sessionsNeedingYou, toSeatViews, type SeatView } from "./model";

const POLL_MS = 20_000;

function useNeedsYou(client: HubClient, cards: Card[]): Set<string> {
  const [proposals, setProposals] = useState<{ session: string }[]>([]);
  const [holds, setHolds] = useState<{ session: string; other: string }[]>([]);
  const [messages, setMessages] = useState<Message[]>([]);
  const [seenTick, setSeenTick] = useState(0);
  useEffect(() => onSeenChange(() => setSeenTick(n => n + 1)), []);
  useEffect(() => {
    let alive = true;
    let me = "";
    const pull = async () => {
      const [p, h, mail] = await Promise.all([
        client.proposals({ status: "pending" }).then(r => r.proposals ?? []).catch(() => []),
        client.holds().then(r => r.holds ?? []).catch(() => []),
        (async () => {
          try {
            const identity = me || await invoke<string>("identity_name", { base: client.baseUrl });
            if (!identity?.trim()) return [];
            me = identity;
            const inbox = await client.inbox(me);
            return (inbox.messages ?? []).filter(m => addressedToMe(m, me));
          } catch {
            return [];
          }
        })(),
      ]);
      if (!alive) return;
      setProposals(p);
      setHolds(h);
      setMessages(mail);
    };
    void pull();
    const t = setInterval(() => void pull(), POLL_MS);
    return () => { alive = false; clearInterval(t); };
  }, [client]);
  return useMemo(() => {
    const asks = messages.filter(m => isPendingAskMessage(m, messages, cards));
    return sessionsNeedingYou(proposals, holds, asks);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- seenTick re-evaluates answered questions
  }, [proposals, holds, messages, cards, seenTick]);
}

export type AgentsData = {
  peers: Peer[] | null;
  error: string | null;
  views: SeatView[];
  cards: Card[];
  balances: ReturnType<typeof useBalances>;
  machines: ReturnType<typeof useMachinesHealth>;
  /** After a crew action: re-derive presence at once; peers land on the next presence event or poll. */
  refresh: () => void;
};

export function useAgentsData(client: HubClient): AgentsData {
  const { peers, error } = usePeers(client);
  const cards = useTasks(client);
  const balances = useBalances(client);
  const machines = useMachinesHealth(client);
  const needs = useNeedsYou(client, cards);
  // Presence decays with the clock, so re-derive on a tick as well as on new peers or seen changes.
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick(n => n + 1), []);
  useEffect(() => { const t = setInterval(() => setTick(n => n + 1), 15_000); return () => clearInterval(t); }, []);
  useEffect(() => onAttentionSeenChange(() => setTick(n => n + 1)), []);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const views = useMemo(() => toSeatViews(peers ?? [], needs, Date.now(), cards, seatSeenAt), [peers, needs, cards, tick]);
  return { peers, error, views, cards, balances, machines, refresh };
}
