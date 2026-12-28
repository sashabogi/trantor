// The Workspace tab row as data: one PaneTarget per crew seat plus the operator's own
// orchestrator pane leading the row. Pure, so the identity split stays tested.
// Two identities on every row must not be conflated (the 0.3.99 regression did): `agent` is the
// herdr pane name surfaceFor resolves the terminal by; `brand` is the tab's mark (#5890).
import type { Peer } from "../../shared/api/client";
import type { HerdrSeat } from "./herdr";
import { seatActivity } from "./seatActivity";

export type PaneTarget = {
  key: string;
  label: string;
  /** herdr pane name — the terminal lookup key, never the brand */
  agent: string;
  /** the identity the tab's mark reads from */
  brand: string;
  session: string;
  online: boolean;
  lastSeen?: number;
  status?: string;
  machine?: string;
  isOrchestrator: boolean;
  /** Set while the orchestrator only tries again to reach its API (#18736). */
  retry?: HerdrSeat["retry"];
};

export const seatName = (session: string) => session.split(":")[0];
export const liveGridSeats = (seats: Peer[]): Peer[] => seats.filter(seat => !!seat.online);
export const isStaleOffline = (target: Pick<PaneTarget, "online">) => !target.online;

// #6068: a bus session of the project is not automatically a seat. The CLI's genesis identity
// (kind "tool") exists to post the brief and must not render as a seat you could open a
// terminal on. A peer with NO kind — an old hub that never sent the field — stays a seat:
// absence of evidence must not evict real agents.
export const isAgentPeer = (p: Peer): boolean => {
  const kind = p.kind ?? "";
  return kind === "" || kind === "agent";
};

export function paneTargets(seats: Peer[], orch: HerdrSeat | null, host: Peer | undefined, project: string, handingOff = false): PaneTarget[] {
  const rows: PaneTarget[] = seats.map(s => ({
    key: s.session,
    label: seatName(s.session),
    agent: seatName(s.session),
    brand: s.llm || seatName(s.session),
    session: s.session,
    online: !!s.online,
    lastSeen: s.lastSeen,
    status: s.status,
    machine: s.machine,
    isOrchestrator: false,
  }));
  if (!orch) return rows;
  // Leads the row: it is the session the person actually drives, not a worker to supervise.
  return [{
    key: "__orchestrator__",
    // #6081: while a handoff chain runs (idle gate -> kill -> reopen -> kickoff), the label
    // says the session is doomed, so nobody types into it like the 21:46 drill did. The seat
    // rows are untouched — a handoff only ends the orchestrator.
    label: handingOff ? "handing off" : "orchestrator",
    agent: orch.agent,
    brand: host?.session ?? orch.agent,
    session: host?.session ?? `${project} orchestrator`,
    online: host ? !!host.online : true,
    lastSeen: host?.lastSeen,
    // #14365: the orchestrator never publishes a working status to the hub, so its tab read "ready"
    // while it worked. herdr watches its pane: when that answered, it wins over the hub's word.
    status: orch.status ? seatActivity({ agent_status: orch.status }, host?.status) : host?.status,
    isOrchestrator: true,
    retry: orch.retry ?? undefined,
  }, ...rows];
}
