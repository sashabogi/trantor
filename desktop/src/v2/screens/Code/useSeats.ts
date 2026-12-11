// The project's seats with their branch, ahead count and presence (#13988): peers say who is live,
// git_panel says whether the seat has a worktree and where it stands against main.
import { useEffect, useRef, useState } from "react";
import type { HubClient, Peer } from "../../../shared/api/client";
import { scopeSeats } from "../../../features/code/scopeSeats";
import { gitPanel } from "../../../features/code/gitApi";
import { stateOf, usePeers, type PresenceState } from "../../../shared/presence";
import type { Presence } from "../../ui/identity";
import type { SeatInfo } from "./model";
import { keepSame } from "../../../shared/keepSame";

const PRESENCE = { busy: "working", idle: "ready", offline: "offline" } as const satisfies Record<PresenceState, Presence>;

function peerFor(peers: Peer[], project: string, seat: string): Peer | undefined {
  return peers.find(p => p.session === `${seat}:${project}`);
}

const GIT_READ_MS = 15_000;

export type SeatsResult = { seats: SeatInfo[]; peers: Peer[] | null };

export function useSeats(client: HubClient, project: string): SeatsResult {
  const { peers } = usePeers(client);
  const [seats, setSeats] = useState<SeatInfo[]>([]);
  // #14997: this read git for every seat each time the peer list arrived, and a heartbeat from any
  // session in any project made it arrive. It now runs when a seat of this project joins, leaves
  // or changes state, and otherwise every GIT_READ_MS (the cadence the peer poll gave it).
  const latest = useRef(peers);
  latest.current = peers;
  const facts = peers === null ? null : [...new Set(scopeSeats(peers, project))].map(seat => {
    const peer = peerFor(peers, project, seat);
    return `${seat}\t${peer ? stateOf(peer) : "offline"}\t${peer?.machine ?? ""}`;
  }).join("\n");
  useEffect(() => {
    if (facts === null) return;
    let alive = true;
    const read = () => {
      const peers = latest.current ?? [];
      const names = [...new Set(scopeSeats(peers, project))];
      void Promise.all(names.map(async (seat): Promise<SeatInfo> => {
        const peer = peerFor(peers, project, seat);
        const base = { seat, presence: PRESENCE[peer ? stateOf(peer) : "offline"], machine: peer?.machine ?? null };
        try {
          const p = await gitPanel(project, seat);
          return { ...base, branch: p.branch || null, ahead: p.ahead, hasWorktree: p.localWorktree !== false };
        } catch {
          return { ...base, branch: null, ahead: null, hasWorktree: false };
        }
      })).then(list => { if (alive) setSeats(prev => keepSame(prev, list)); });
    };
    read();
    const timer = setInterval(read, GIT_READ_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [facts, project]);
  return { seats, peers };
}
