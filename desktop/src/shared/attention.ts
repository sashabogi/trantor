import { dictGet } from "./dict";
import type { JsonValue, Card, FileHold, Message, Peer, Proposal } from "./api/client";
import { BUSY_MS, ONLINE_MS } from "./presence";
import { hasSeen } from "./seen";
import { hubActivity } from "../features/workspace/seatActivity";
import {
  inboxItemSession, isDeliveryMessage, makeInboxItems, needsYouItems, questionWaits,
  type HoldItem, type InboxItem, type MessageItem, type ProposalItem,
} from "../features/inbox/needsYou";
import { isHostSession, seatLabel } from "../v2/ui/identity";

/**
 * Shared attention classification for Workspace, Inbox, Agents, BottomBar and Cmd-J.
 * The default display order is `needs-you` > `done` > `working` > `idle`; Workspace has an ask-aware order.
 */
export type AttentionRank = "needs-you" | "done" | "working" | "idle";

/** Numeric priority for each attention rank (lower sorts first). */
export const ATTENTION_ORDER = {
  "needs-you": 0,
  done: 1,
  working: 2,
  idle: 3,
} satisfies Record<AttentionRank, number>;

/** Machine-readable cause behind an {@link Attention} classification. */
export type AttentionReason =
  | "pending-hold"
  | "pending-proposal"
  | "pending-approval"
  | "pending-ask"
  | "permission-prompt"
  | "card-blocked"
  | "failed-turn"
  | "unseen-done"
  | "working"
  | "idle";

/** Ranked attention result for one session, seat, or inbox item. */
export type Attention = {
  rank: AttentionRank;
  order: number;
  reason: AttentionReason;
  /** Activity timestamp (epoch ms) used for most-recent-first ordering within a rank. */
  ts: number;
};

/**
 * Normalized signals derived from existing app state (peer/herdr/chat status, Inbox decisions, cards).
 * All fields are optional so every surface can pass only what it already holds.
 */
export type AttentionInput = {
  /** Raw hub, herdr, or chat status string (e.g. `"working · card 1"`, `"blocked: asking"`, `"done"`, `"errored: …"`, `"idle"`). */
  status?: string | null;
  /** Pre-computed workspace or roster presence when available. */
  presence?: "working" | "needs-you" | "ready" | "offline";
  /** Online liveness flag from a Peer or PaneTarget. Explicit `false` marks the session offline. */
  online?: boolean;
  /** Session is held on a pending file edit collision awaiting operator Go/No-go. */
  pendingHold?: boolean;
  /** Session has a pending permission proposal awaiting operator decision. */
  pendingProposal?: boolean;
  /** Generic pending approval or decision waiting on the operator. */
  pendingApproval?: boolean;
  /** Session has an unanswered, non-stale blocking ask waiting on the operator. */
  pendingAsk?: boolean;
  /** Session pane is blocked on a TUI permission prompt or AskUserQuestion picker. */
  permissionPrompt?: boolean;
  /** Status of the seat's relevant card (`"blocked"`, `"failed"`, `"testing"`, `"done"`, `"doing"`, …). */
  cardStatus?: string | null;
  /** Turn or sub-agent lifecycle outcome when known. */
  turnState?: "running" | "done" | "failed" | null;
  /** Explicit flag indicating finished output not yet viewed by the operator. */
  unseenOutput?: boolean;
  /** Timestamp (epoch ms) when the operator last viewed this session's output. */
  seenAt?: number | null;
  /** Timestamp (epoch ms) of the triggering event, card update, or heartbeat for tie-breaking. */
  ts?: number | null;
  /** Heartbeat timestamp (epoch ms) used to infer `working` vs `idle` when `status` is absent. */
  lastSeen?: number | null;
  /** Reference clock (epoch ms) for heartbeat freshness checks; defaults to `Date.now()`. */
  now?: number;
};

/** Fleet-wide inputs for {@link rankFleetSeats} and {@link waitingSeats} (reused by BottomBar and Cmd-J). */
export type FleetAttentionInput = {
  peers: readonly Peer[];
  holds?: readonly FileHold[];
  proposals?: readonly Proposal[];
  messages?: readonly Message[];
  cards?: readonly Card[];
  /** Local orchestrator pane states by project (`"working" | "blocked" | "idle" | "done"`). */
  orchestratorStates?: Readonly<Record<string, string>>;
  /** Optional local orchestrator last-activity timestamps (epoch ms) by project. */
  orchestratorLastSeen?: Readonly<Record<string, number>>;
  ownMachine?: string;
  /** Optional seen-at lookup per session id for clearing `"done"` once viewed. */
  seenAt?: (session: string) => number | null;
  now?: number;
};

/** One ranked seat across the fleet, ready to render or focus in its project's Workspace. */
export type RankedSeat = {
  session: string;
  /** Workspace tab key (`"__orchestrator__"` for host sessions, else the session id). */
  seatKey: string;
  label: string;
  project: string;
  attention: Attention;
  online: boolean;
  isOrchestrator: boolean;
  machine?: string;
  status?: string;
  card?: Card;
  lastSeen?: number;
  /** The open Inbox item that put this seat in needs-you: a held edit, a proposal, or a question. */
  needsYouItem?: InboxItem;
};

const SEEN_SEATS_KEY = "trantor.attention.seenSeats";
const SEEN_SEATS_CAP = 500;
const DONE_CARD_WINDOW_MS = 24 * 60 * 60 * 1000;
const EPOCH_MS_FLOOR = 1_000_000_000_000;

const fallbackSeen = new Map<string, number>();
const seenListeners = new Set<() => void>();

function readSeenMap(): Map<string, number> {
  try {
    const raw = localStorage.getItem(SEEN_SEATS_KEY);
    if (!raw) return new Map();
    const parsed: JsonValue = JSON.parse(raw);
    if (!(parsed instanceof Object) || Array.isArray(parsed)) return new Map();
    const out = new Map<string, number>();
    for (const [k, v] of Object.entries(parsed)) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0) out.set(k, n);
    }
    return out;
  } catch {
    return new Map(fallbackSeen);
  }
}

function writeSeenMap(map: Map<string, number>): void {
  const entries = [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, SEEN_SEATS_CAP);
  try {
    localStorage.setItem(SEEN_SEATS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch {
    fallbackSeen.clear();
    for (const [k, v] of entries) fallbackSeen.set(k, v);
  }
}

/** Timestamp (epoch ms) when the operator last viewed `session`, or `null` if never recorded. */
export function seatSeenAt(session: string): number | null {
  if (!session) return null;
  return readSeenMap().get(session) ?? null;
}

/** Record that the operator viewed `session`'s output at `at` (defaults to `Date.now()`). */
export function markSeatSeen(session: string, at: number = Date.now()): void {
  if (!session || !Number.isFinite(at) || at <= 0) return;
  const map = readSeenMap();
  if ((map.get(session) ?? 0) >= at) return;
  map.set(session, at);
  writeSeenMap(map);
  for (const fn of seenListeners) fn();
}

/** Subscribe to seat-seen updates so Workspace, Agents, and jump palettes re-rank immediately. */
export function onAttentionSeenChange(fn: () => void): () => void {
  seenListeners.add(fn);
  return () => { seenListeners.delete(fn); };
}

/** Clear recorded seat-seen timestamps (for tests). */
export function resetSeenSeats(): void {
  fallbackSeen.clear();
  try { localStorage.removeItem(SEEN_SEATS_KEY); } catch {}
}

function make(rank: AttentionRank, reason: AttentionReason, ts: number): Attention {
  return { rank, order: ATTENTION_ORDER[rank], reason, ts };
}

function norm(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

function isBlockedStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  if (!s) return false;
  if (s === "blocked" || hubActivity(s) === "blocked") return true;
  if (s.startsWith("working")) return false;
  return /\b(?:permission|approval)\b|waiting on (?:you|operator)/i.test(s);
}

function isFailedStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  return s.startsWith("errored") || s.startsWith("failed");
}

function isWorkingStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  return s === "busy" || hubActivity(s) === "working";
}

function isDoneStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  return s === "done" || s === "finished" || s.startsWith("done ") || s.startsWith("done:") || s.startsWith("done ·")
    || s.startsWith("finished ") || s.startsWith("finished:") || s.startsWith("finished ·");
}

function isExplicitIdleStatus(status: string | null | undefined): boolean {
  const s = norm(status);
  return s === "idle" || s === "ready" || s.startsWith("parked") || s.startsWith("stalled") || s.startsWith("cut at") || s.startsWith("down");
}

/**
 * Rank a single session or seat into `needs-you` > `done` > `working` > `idle`.
 * Pure: reads only `input` (never touches `localStorage`).
 */
export function attentionOf(input: AttentionInput): Attention {
  const now = input.now ?? Date.now();
  const ts = input.ts ?? input.lastSeen ?? 0;
  const offline = input.online === false || input.presence === "offline";
  const card = norm(input.cardStatus);

  if (input.pendingHold) return make("needs-you", "pending-hold", ts);
  if (input.pendingProposal) return make("needs-you", "pending-proposal", ts);
  if (input.pendingApproval) return make("needs-you", "pending-approval", ts);
  if (input.pendingAsk) return make("needs-you", "pending-ask", ts);
  if (!offline && (input.permissionPrompt || input.presence === "needs-you" || isBlockedStatus(input.status))) {
    return make("needs-you", "permission-prompt", ts);
  }
  if (card === "blocked") return make("needs-you", "card-blocked", ts);
  if (input.turnState === "failed" || card === "failed" || (!offline && isFailedStatus(input.status))) {
    return make("needs-you", "failed-turn", ts);
  }

  if (offline) return make("idle", "idle", ts);

  if (input.turnState === "running" || isWorkingStatus(input.status)) {
    return make("working", "working", ts);
  }

  const finished = input.unseenOutput === true
    || input.turnState === "done"
    || isDoneStatus(input.status)
    || card === "testing"
    || card === "done";
  if (finished) {
    const alreadySeen = input.unseenOutput === false
      || (input.seenAt != null && (ts > 0 ? input.seenAt >= ts : input.seenAt > 0));
    if (!alreadySeen) return make("done", "unseen-done", ts);
  }

  const explicitStatus = norm(input.status) !== "";
  if (input.presence === "working" && !isExplicitIdleStatus(input.status) && !isDoneStatus(input.status)) {
    return make("working", "working", ts);
  }
  if (!explicitStatus && input.lastSeen != null && now - input.lastSeen < BUSY_MS) {
    return make("working", "working", ts);
  }

  return make("idle", "idle", ts);
}

/**
 * The default ranked-surface order: rank (`needs-you` < `done` < `working` < `idle`), then most
 * recent first (`ts` descending); `0` on a tie, so `Array.prototype.sort` stays stable.
 */
export function compareAttention(
  a: Pick<Attention, "rank" | "ts">,
  b: Pick<Attention, "rank" | "ts">,
): number {
  return ATTENTION_ORDER[a.rank] - ATTENTION_ORDER[b.rank] || b.ts - a.ts;
}

/** Return a new array stably sorted by {@link compareAttention}. */
export function sortByAttention<T>(
  items: readonly T[],
  get: (item: T) => Pick<Attention, "rank" | "ts">,
): T[] {
  return items
    .map((item, index) => ({ item, index, att: get(item) }))
    .sort((a, b) => compareAttention(a.att, b.att) || a.index - b.index)
    .map(entry => entry.item);
}

const CARD_PRIORITY = {
  blocked: 0,
  failed: 1,
  doing: 2,
  testing: 3,
  done: 4,
};

function matchesSeat(assignee: string | undefined, session: string, agent?: string): boolean {
  if (!assignee) return false;
  if (assignee === session) return true;
  if (agent && assignee === agent) return true;
  return false;
}

/**
 * Most recently updated relevant card for `session` (matching `assignee` or `workedBy`).
 * Ignores `todo`, `stale`, `cancelled`, and real-clock `done` cards older than 24 hours.
 */
export function latestCardForSeat(
  cards: readonly Card[],
  session: string,
  opts: { agent?: string; project?: string; now?: number } = {},
): Card | undefined {
  const now = opts.now ?? Date.now();
  const candidates: Card[] = [];
  for (const c of cards) {
    if (!(c.status in CARD_PRIORITY)) continue;
    if (opts.project && c.project && c.project !== opts.project) continue;
    if (!matchesSeat(c.assignee, session, opts.agent) && !matchesSeat(c.workedBy, session, opts.agent)) continue;
    const stamp = c.updated ?? c.ts ?? 0;
    if (c.status === "done" && stamp >= EPOCH_MS_FLOOR && now - stamp > DONE_CARD_WINDOW_MS) continue;
    candidates.push(c);
  }
  candidates.sort((a, b) => {
    const dt = (b.updated ?? b.ts ?? 0) - (a.updated ?? a.ts ?? 0);
    if (dt !== 0) return dt;
    return (dictGet(CARD_PRIORITY, a.status) ?? 9) - (dictGet(CARD_PRIORITY, b.status) ?? 9) || b.id - a.id;
  });
  return candidates[0];
}

/**
 * True when a bus message to the operator is a live Inbox question. It is the Inbox's own rule
 * ({@link questionWaits}) minus completion deliveries, so no screen keeps a second copy of it.
 */
export function isPendingAskMessage(
  message: Message,
  allMessages: readonly Message[],
  cards: readonly Card[],
): boolean {
  return !isDeliveryMessage(message) && questionWaits(message, allMessages, cards);
}

function projectOf(session: string, explicit?: string): string {
  if (explicit) return explicit;
  const i = session.indexOf(":");
  return i >= 0 ? session.slice(i + 1) : "";
}

function peerOnline(peer: Peer, now: number): boolean {
  if (peer.online === false) return false;
  if (peer.online === true) return true;
  if (peer.lastSeen != null) return now - peer.lastSeen <= ONLINE_MS;
  return false;
}

/**
 * Rank every seat across the fleet (`needs-you` > `done` > `working` > `idle`, most recent first
 * within a rank) for BottomBar and Cmd-J; an open Inbox needs-you item ranks the seat needs-you (#16267).
 */
export function rankFleetSeats(input: FleetAttentionInput): RankedSeat[] {
  const now = input.now ?? Date.now();
  const holds = input.holds ?? [];
  const proposals = input.proposals ?? [];
  const messages = input.messages ?? [];
  const cards = input.cards ?? [];
  const orchStates = input.orchestratorStates ?? {};
  const seenAt = input.seenAt;

  const inboxNeedsYou = needsYouItems(makeInboxItems({ peers: input.peers, holds, proposals, messages, cards }));
  const heldEdits = new Map<string, HoldItem>();
  const pendingProposals = new Map<string, ProposalItem>();
  const questions = new Map<string, MessageItem>();
  const newest = <T extends InboxItem>(by: Map<string, T>, session: string, item: T) => {
    const prev = by.get(session);
    if (!prev || item.ts >= prev.ts) by.set(session, item);
  };
  for (const item of inboxNeedsYou) {
    if (item.kind === "collision") newest(heldEdits, item.hold.session, item);
    else if (item.kind === "proposal") newest(pendingProposals, item.proposal.session, item);
    else if (item.kind === "question" && !isDeliveryMessage(item.message)) newest(questions, item.from, item);
  }

  const deliveryTs = new Map<string, { ts: number; unseen: boolean }>();
  for (const m of messages) {
    if (!isDeliveryMessage(m)) continue;
    const prev = deliveryTs.get(m.from);
    if (!prev || m.ts >= prev.ts) {
      deliveryTs.set(m.from, { ts: m.ts, unseen: !hasSeen(m.id) });
    }
  }

  const byKey = new Map<string, RankedSeat>();
  const orchProjects = new Set<string>();

  const register = (
    session: string,
    project: string,
    online: boolean,
    peer?: Peer,
  ) => {
    const isOrch = session === "__orchestrator__" || session.startsWith("__orchestrator__:") || isHostSession(session, input.ownMachine);
    const seatKey = isOrch ? "__orchestrator__" : session;
    const dedupeKey = `${project}\u0000${seatKey}`;
    if (byKey.has(dedupeKey)) return;
    if (isOrch && project) orchProjects.add(project);

    const agent = isOrch ? undefined : session.split(":")[0];
    const card = latestCardForSeat(cards, session, { agent, project, now });
    const orchStatus = isOrch && project ? orchStates[project] : undefined;
    const orchTs = isOrch && project ? (input.orchestratorLastSeen?.[project] ?? 0) : 0;
    const effectiveStatus = orchStatus || peer?.status;
    const heldEdit = heldEdits.get(session);
    const pendingProposal = pendingProposals.get(session);
    const question = questions.get(session);
    const delivery = deliveryTs.get(session);
    const ts = Math.max(
      heldEdit?.ts ?? 0,
      pendingProposal?.ts ?? 0,
      question?.ts ?? 0,
      delivery?.ts ?? 0,
      card?.updated ?? card?.ts ?? 0,
      peer?.lastSeen ?? 0,
      orchTs,
    );

    const attention = attentionOf({
      status: effectiveStatus,
      online,
      pendingHold: Boolean(heldEdit),
      pendingProposal: Boolean(pendingProposal),
      pendingAsk: Boolean(question),
      permissionPrompt: orchStatus === "blocked",
      cardStatus: card?.status,
      turnState: delivery?.unseen ? "done" : undefined,
      unseenOutput: delivery?.unseen ? true : undefined,
      seenAt: seenAt?.(session) ?? seenAt?.(seatKey) ?? null,
      ts,
      lastSeen: peer?.lastSeen ?? (orchTs > 0 ? orchTs : undefined),
      now,
    });
    const needsYouItem = attention.reason === "pending-hold" ? heldEdit
      : attention.reason === "pending-proposal" ? pendingProposal
      : attention.reason === "pending-ask" ? question : undefined;

    byKey.set(dedupeKey, {
      session,
      seatKey,
      label: isOrch ? "orchestrator" : seatLabel(session, input.ownMachine),
      project,
      attention,
      online,
      isOrchestrator: isOrch,
      machine: peer?.machine?.trim() || (isOrch ? input.ownMachine?.trim() || undefined : undefined),
      status: effectiveStatus?.trim() || undefined,
      card,
      lastSeen: peer?.lastSeen ?? (orchTs > 0 ? orchTs : undefined),
      needsYouItem,
    });
  };

  const latestPeers = new Map<string, Peer>();
  for (const peer of input.peers) {
    if (peer.kind === "tool") continue;
    const prev = latestPeers.get(peer.session);
    if (!prev || (peer.lastSeen ?? 0) >= (prev.lastSeen ?? 0)) latestPeers.set(peer.session, peer);
  }
  const orderedPeers = [...latestPeers.values()].sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0));
  for (const peer of orderedPeers) {
    const project = projectOf(peer.session, peer.project);
    register(peer.session, project, peerOnline(peer, now), peer);
  }

  for (const project of Object.keys(orchStates)) {
    if (!project || orchProjects.has(project)) continue;
    register(`__orchestrator__:${project}`, project, true);
  }

  for (const item of inboxNeedsYou) {
    if (item.kind === "question" && isDeliveryMessage(item.message)) continue;
    const session = inboxItemSession(item);
    register(session, projectOf(session, item.project), true);
  }

  return sortByAttention([...byKey.values()], seat => seat.attention);
}

/** Only the fleet seats currently needing the operator, most urgent first. */
export function waitingSeats(input: FleetAttentionInput): RankedSeat[] {
  return rankFleetSeats(input).filter(seat => seat.attention.rank === "needs-you");
}
