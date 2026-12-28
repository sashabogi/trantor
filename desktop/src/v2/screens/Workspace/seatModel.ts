// Pure seat model for the 2.0 Workspace: peers and hub holds in, chip and inspector facts out (#13987).
import type { HerdrSeat } from "../../../features/workspace/herdr";
import type { Card, FileHold, Message, Peer, Proposal } from "../../../shared/api/client";
import { attentionOf, latestCardForSeat, type Attention } from "../../../shared/attention";
import { hubActivity } from "../../../features/workspace/seatActivity";
import { isAgentPeer, type PaneTarget } from "../../../features/workspace/paneTargets";
import { ago } from "../../../shared/time";
import { isHostSession, placeOf, THIS_MAC, type Presence } from "../../ui/identity";

/** One row of `subagents_list`, as the native side serialises it. */
export type SubagentInfo = {
  id: string; description: string; subagentType: string | null; startedMs: number | null;
  lastActivityMs: number; rows: number; state: "running" | "done" | "failed";
};

/** "45s", "12m", "1h 5m": how long a sub-agent has run, or ran. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** #14265: a live elapsed time to the second for a tab's under-line: "40s", "1m 12s", "1h 3m". */
export function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  return `${Math.floor(s / 3600)}h ${Math.floor(s / 60) % 60}m`;
}

/** #14265: a sub-agent's status with its elapsed time: "running 3m", "finished in 4m", "failed after 2m". */
export function agentStatusLine(a: SubagentInfo, now: number): string {
  if (a.startedMs === null) return a.state === "running" ? "running" : a.state === "failed" ? "failed" : "finished";
  if (a.state === "running") return `running ${duration(now - a.startedMs)}`;
  const took = duration(a.lastActivityMs - a.startedMs);
  return a.state === "failed" ? `failed after ${took}` : `finished in ${took}`;
}

export type SeatView = {
  key: string;
  /** Name a person reads: "codex-8", "orchestrator". */
  label: string;
  /** Pane name the terminal and crew CLI resolve the seat by. */
  agent: string;
  /** Identity the avatar colour reads from. */
  brand: string;
  session: string;
  presence: Presence;
  /** State in words: "working", "needs you", "ready", "offline". */
  words: string;
  /** Only set where the hub really has a timestamp: when an offline seat was last seen. */
  lastSeen?: number;
  /** Set only for a seat on another machine; #13938: its changes view reads that worktree over ssh. */
  machine?: string;
  /** #13917: where the seat runs as a person reads it: "this Mac" or the other machine's label. */
  place?: string;
  isOrchestrator: boolean;
  /** #18736: it works, but only tries again to reach its API. Its state reads "waiting". */
  retry?: PaneTarget["retry"];
  isHelper?: boolean;
  /** #14265: a Claude sub-agent of the orchestrator: read-only conversation, no terminal, no message box. */
  agentInfo?: SubagentInfo;
  target: PaneTarget;
};

/** The operator's own host session, the one rule every screen shares: not a seat, and no crew action may stop or swap it. */
export { isHostSession } from "../../ui/identity";

/** A seat is a crew peer of this project; the human's own host session and non-agent tools are not seats (#13987). */
export function seatPeers(peers: Peer[], project: string, machineId?: string): Peer[] {
  return peers
    .filter(p => p.session.endsWith(`:${project}`))
    .filter(p => !isHostSession(p.session, machineId))
    .filter(isAgentPeer);
}

export function hostPeer(peers: Peer[], project: string, machineId?: string): Peer | undefined {
  return peers.find(p => p.session.endsWith(`:${project}`) && isHostSession(p.session, machineId));
}

const WORDS = { working: "working", "needs-you": "needs you", ready: "ready", offline: "offline" } as const satisfies Record<Presence, string>;

function presenceOf(t: PaneTarget, holds: FileHold[]): Presence {
  if (!t.online) return "offline";
  if (holds.some(h => h.session === t.session)) return "needs-you";
  const a = hubActivity(t.status);
  if (a === "blocked") return "needs-you";
  if (a === "working") return "working";
  if (a === "down") return "offline";
  return "ready";
}

/** #14365: a runner that cannot work says so in its hub status ("parked (exhausted)", "stalled · no
 *  activity"). The status reader knew only working/blocked/down, so a seat out of quota until next
 *  month read as "ready" and its astronaut gave a thumbs up. Such a seat now says what it is. */
export function benchedWords(status: string | null | undefined): string | null {
  const s = (status ?? "").trim();
  return /^(parked|stalled|cut at)/i.test(s) ? s : null;
}

/** #14047 drill: a crew runner registers its own machine label, so a seat on this Mac carries this Mac's
 *  name. Only another machine's label makes a seat remote; unknown (machine id unread) stays remote. */
export const remoteMachine = (machine: string | undefined, own: string | undefined): string | undefined =>
  machine && machine !== own ? machine : undefined;

export function seatViews(targets: PaneTarget[], holds: FileHold[], helpers: HerdrSeat[] = [], subagents: SubagentInfo[] = [], ownMachine?: string): SeatView[] {
  const crew = targets.map(t => {
    const presence = presenceOf(t, holds);
    const benched = presence === "ready" ? benchedWords(t.status) : null;
    return {
      key: t.key, label: t.label, agent: t.agent, brand: t.brand, session: t.session, presence,
      words: benched ?? WORDS[presence], lastSeen: t.lastSeen, machine: remoteMachine(t.machine, ownMachine),
      // The orchestrator is this Mac's own herdr pane, so it runs here whatever its peer row carries.
      place: t.isOrchestrator ? THIS_MAC : placeOf(t.machine, t.session, ownMachine), isOrchestrator: t.isOrchestrator, target: t,
      retry: presence === "working" ? t.retry ?? undefined : undefined,
    };
  });
  // #14264: helpers stay after crew and use pane IDs so labels can repeat without attaching the wrong terminal.
  return [...crew, ...helpers.map(t => {
    const key = `helper:${t.surface}`;
    const finished = t.status === "idle" || t.status === "done" || t.status === "finished";
    const target: PaneTarget = { key, label: t.agent, agent: key, brand: "helper", session: key, online: true, status: t.status ?? undefined, isOrchestrator: false };
    return { ...target, target, isHelper: true, presence: finished ? "ready" as const : "working" as const, words: finished ? "finished" : "running" };
  }), ...subagents.map(a => {
    const key = `agent:${a.id}`;
    const running = a.state === "running";
    const target: PaneTarget = { key, label: a.description, agent: key, brand: "agent", session: key, online: true, status: running ? "working" : "idle", isOrchestrator: false };
    return { ...target, target, agentInfo: a, presence: running ? "working" as const : "ready" as const, words: running ? "running" : a.state === "failed" ? "failed" : "finished" };
  })];
}

/** #13917: seat tabs name their machine only when the crew spans more than this Mac; one machine, no badge. */
export const showsPlaces = (seats: SeatView[]): boolean =>
  seats.some(s => !s.isHelper && !s.agentInfo && s.place !== undefined && s.place !== THIS_MAC);

/** #14265: a finished sub-agent tab folds into the "+N finished" menu this long after its last row. */
const FINISHED_COLLAPSE_MS = 10 * 60 * 1000;

const isFinishedAgent = (s: SeatView): boolean => s.agentInfo !== undefined && s.agentInfo.state !== "running";

/** Finished long enough to fold away; the selected one stays a tab so opening it from the menu shows it. */
export const isCollapsedAgent = (s: SeatView, now: number, selectedKey?: string): boolean =>
  isFinishedAgent(s) && s.key !== selectedKey && now - (s.agentInfo?.lastActivityMs ?? 0) > FINISHED_COLLAPSE_MS;

/** Split and Grid tiles: every live seat, with sub-agents only while they run. */
export const tileSeats = (seats: SeatView[]): SeatView[] => liveSeats(seats).filter(s => !isFinishedAgent(s));
export const liveSeats = (seats: SeatView[]) => seats.filter(s => s.presence !== "offline");
export const offlineSeats = (seats: SeatView[]) => seats.filter(s => s.presence === "offline");

/** "last seen 2h ago" from the real stamp, or "never seen". */
export function offlineNote(s: SeatView): string {
  return s.lastSeen ? `last seen ${ago(s.lastSeen)}` : "never seen";
}

/** Columns for N tiles, the same ceil(sqrt(n)) tiling the crew launcher uses. */
export function gridColumns(n: number): number {
  let c = 1;
  while (c * c < n) c += 1;
  return c;
}

export type Layout = "focus" | "split" | "grid";

/** Which seats the tiles show: Focus one, Split the selected plus the next live seat, Grid every live seat. */
export function visibleSeats(layout: Layout, live: SeatView[], selected: SeatView | undefined): SeatView[] {
  if (layout === "grid") return live;
  if (!selected) return [];
  if (layout === "focus") return [selected];
  const others = live.filter(s => s.key !== selected.key);
  return others.length ? [selected, others[0]] : [selected];
}

/** #14254: the orchestrator is spoken to in the chat panel, so only crew seats get the one-line message box. */
export const takesSeatMessage = (seat: Pick<SeatView, "isOrchestrator" | "isHelper" | "agentInfo">): boolean => !seat.isOrchestrator && !seat.isHelper && !seat.agentInfo;

export type SeatOrderContext = {
  cards?: readonly Card[];
  needs?: Readonly<Record<string, string>>;
  proposals?: readonly Proposal[];
  pendingAsks?: readonly Message[];
  seenAt?: (session: string) => number | null;
  now?: number;
};

/** Classify one Workspace seat tab with the shared attention signals. */
export function seatAttention(seat: SeatView, ctx: SeatOrderContext = {}): Attention {
  if (seat.agentInfo) {
    return attentionOf({
      turnState: seat.agentInfo.state,
      ts: seat.agentInfo.lastActivityMs,
      seenAt: ctx.seenAt?.(seat.key) ?? null,
      now: ctx.now,
    });
  }
  if (seat.isHelper) {
    return attentionOf({
      status: seat.target.status,
      online: seat.presence !== "offline",
      seenAt: ctx.seenAt?.(seat.key) ?? null,
      now: ctx.now,
    });
  }
  const card = ctx.cards ? latestCardForSeat(ctx.cards, seat.session, { agent: seat.agent, now: ctx.now }) : undefined;
  const proposal = ctx.proposals?.find(p => p.status === "pending" && p.session === seat.session);
  const ask = ctx.pendingAsks?.find(m => m.from === seat.session);
  const hasNeed = Boolean(ctx.needs?.[seat.key]);
  const ts = Math.max(
    proposal?.ts ?? 0,
    ask?.ts ?? 0,
    card?.updated ?? card?.ts ?? 0,
    seat.lastSeen ?? 0,
  );
  return attentionOf({
    status: seat.target.status,
    presence: seat.presence,
    online: seat.target.online,
    pendingApproval: hasNeed || undefined,
    pendingProposal: proposal ? true : undefined,
    pendingAsk: ask ? true : undefined,
    cardStatus: card?.status,
    seenAt: ctx.seenAt?.(seat.session) ?? ctx.seenAt?.(seat.key) ?? null,
    ts,
    lastSeen: seat.lastSeen,
    now: ctx.now,
  });
}

function seatAttentionOrder(attention: Attention): number {
  if (attention.reason === "pending-ask") return 2;
  if (attention.rank === "needs-you") return 0;
  if (attention.rank === "working") return 1;
  if (attention.rank === "done") return 3;
  return 4;
}

function sortSeatGroup(seats: readonly SeatView[], ctx: SeatOrderContext): SeatView[] {
  return seats
    .map((seat, index) => ({ seat, index, order: seatAttentionOrder(seatAttention(seat, ctx)) }))
    .sort((a, b) => a.order - b.order || a.index - b.index)
    .map(entry => entry.seat);
}

/** Orchestrator first, then needs-you, working, waiting, finished and idle; ties keep their prior order. */
export function orderSeatTabs(seats: readonly SeatView[], ctx: SeatOrderContext = {}): SeatView[] {
  const orch = seats.filter(s => s.isOrchestrator);
  const crew = sortSeatGroup(seats.filter(s => !s.isOrchestrator && !s.isHelper && !s.agentInfo), ctx);
  const helpers = sortSeatGroup(seats.filter(s => s.isHelper), ctx);
  const agents = sortSeatGroup(seats.filter(s => s.agentInfo), ctx);
  return [...orch, ...crew, ...helpers, ...agents];
}

/** Only online crew idle past the visual cutoff folds; hiding never retires the seat itself. */
export function isIdleOverflow(seat: SeatView, ctx: SeatOrderContext, cutoffMs: number): boolean {
  if (!cutoffMs || seat.isOrchestrator || seat.isHelper || seat.agentInfo || seat.presence === "offline" || !seat.lastSeen) return false;
  return seatAttention(seat, ctx).rank === "idle" && (ctx.now ?? Date.now()) - seat.lastSeen >= cutoffMs;
}

export function nextIdleExpiry(seats: readonly SeatView[], ctx: SeatOrderContext, cutoffMs: number): number | undefined {
  if (!cutoffMs) return undefined;
  const now = ctx.now ?? Date.now();
  let next: number | undefined;
  for (const seat of seats) {
    if (seat.isOrchestrator || seat.isHelper || seat.agentInfo || seat.presence === "offline" || !seat.lastSeen) continue;
    if (seatAttention(seat, ctx).rank !== "idle") continue;
    const expiry = seat.lastSeen + cutoffMs;
    if (expiry > now && (next === undefined || expiry < next)) next = expiry;
  }
  return next;
}

/** Resolve a seat focus target (tab key, session id, agent name, or `"__orchestrator__"`) to a SeatView key. */
export function matchSeatKey(seats: readonly SeatView[], target: string): string | null {
  const exact = seats.find(s => s.key === target || s.session === target || s.agent === target || s.label === target);
  if (exact) return exact.key;
  if (target === "__orchestrator__" || target === "orchestrator") {
    return seats.find(s => s.isOrchestrator)?.key ?? null;
  }
  return null;
}
