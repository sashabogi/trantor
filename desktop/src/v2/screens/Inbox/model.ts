import type { Card, FileHold, Message, Peer, Proposal } from "../../../shared/api/client";
import { attentionOf, latestCardForSeat, sortByAttention, type Attention } from "../../../shared/attention";
import { ONLINE_MS } from "../../../shared/presence";
import { stalenessOf, type Staleness } from "../../../features/inbox/staleness";
import { hasAnswered, hasSeen } from "../../../shared/seen";

export type InboxFilter = "needs" | "questions" | "proposals" | "collisions" | "stale" | "answered";
export type InboxSort = "ranked" | "newest" | "project";

type ItemBase = {
  key: string;
  ts: number;
  project: string;
  from: string;
  title: string;
  unblocks: number;
  unblockLabel: string;
};

export type MessageItem = ItemBase & {
  kind: "question";
  message: Message;
  stale: Staleness;
};
export type HoldItem = ItemBase & { kind: "collision"; hold: FileHold };
export type ProposalItem = ItemBase & { kind: "proposal"; proposal: Proposal };
export type InboxItem = MessageItem | HoldItem | ProposalItem;

export type InboxModelInput = {
  messages: Message[];
  proposals: Proposal[];
  holds: FileHold[];
  peers: Peer[];
  cards: Card[];
};

const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const openRefs = (message: Message, cards: Card[]) =>
  (message.refs ?? []).filter(id => cards.some(card => card.id === id && !CLOSED.has(card.status)));

function messageItem(message: Message, input: InboxModelInput): MessageItem {
  const refs = openRefs(message, input.cards);
  return {
    key: `message-${message.id}`, kind: "question", message, ts: message.ts,
    project: message.project ?? "", from: message.from, title: message.text,
    unblocks: refs.length,
    unblockLabel: refs.length ? `Unblocks ${refs.map(id => `#${id}`).join(" and ")}` : "Waiting on your answer",
    stale: stalenessOf(message, input.messages, input.peers, input.cards),
  };
}

function holdItem(hold: FileHold): HoldItem {
  const seats = new Set([hold.session, hold.other]);
  return {
    key: `hold-${hold.project}-${hold.id}`, kind: "collision", hold, ts: hold.ts,
    project: hold.project, from: `${hold.session} and ${hold.other}`,
    title: `Both want ${hold.file}: held for your go`, unblocks: seats.size,
    unblockLabel: `Holding ${seats.size} ${seats.size === 1 ? "seat" : "seats"} until you pick`,
  };
}

function proposalItem(proposal: Proposal): ProposalItem {
  return {
    key: `proposal-${proposal.project}-${proposal.id}`, kind: "proposal", proposal, ts: proposal.ts,
    project: proposal.project, from: proposal.session, title: `Proposal #${proposal.id}: ${proposal.scope}`,
    unblocks: 1, unblockLabel: "A standing grant; you set the bound",
  };
}

// #15751: a message is a Question only when it actually asks something. A notice that says no
// action is needed, or an alert/status that asks nothing, never gets quick-answer buttons.
const NOTICE_KINDS = new Set(["alert", "status"]);
const NO_ACTION = /\bno (?:action|reply|response|answer|decision) (?:is )?(?:needed|required)\b|\bnothing to (?:do|decide)\b/i;

export function asksSomething(message: Pick<Message, "text" | "kind">): boolean {
  if (NO_ACTION.test(message.text)) return false;
  if (message.kind && NOTICE_KINDS.has(message.kind)) return message.text.includes("?");
  return true;
}

export function makeInboxItems(input: InboxModelInput): InboxItem[] {
  return [
    ...input.messages.filter(asksSomething).map(message => messageItem(message, input)),
    ...input.holds.map(holdItem),
    ...input.proposals.map(proposalItem),
  ];
}

function peerOnline(peer: Peer | undefined, now: number): boolean {
  if (!peer) return false;
  if (peer.online === false) return false;
  if (peer.online === true) return true;
  if (peer.lastSeen != null) return now - peer.lastSeen <= ONLINE_MS;
  return false;
}

function citedCardStatus(message: Message, cards: readonly Card[]): string | undefined {
  const refs = message.refs ?? [];
  if (!refs.length) return undefined;
  const cited = cards.filter(c => refs.includes(c.id));
  if (!cited.length) return undefined;
  const urgent = cited.find(c => c.status === "blocked" || c.status === "failed");
  if (urgent) return urgent.status;
  if (cited.some(c => c.status === "doing")) return "doing";
  const finished = cited.find(c => c.status === "testing" || c.status === "done");
  return finished?.status;
}

export type InboxRankOptions = {
  seenAt?: (session: string) => number | null;
  now?: number;
};

/** Classify an Inbox item using the shared attention rank (`needs-you` > `done` > `working` > `idle`). */
export function inboxItemAttention(
  item: InboxItem,
  peers: readonly Peer[] = [],
  cards: readonly Card[] = [],
  opts: InboxRankOptions = {},
): Attention {
  const now = opts.now ?? Date.now();
  if (item.kind === "collision") {
    return attentionOf({ pendingHold: true, ts: item.ts, now });
  }
  if (item.kind === "proposal") {
    return attentionOf({ pendingProposal: true, ts: item.ts, now });
  }
  const peer = peers.reduce<Peer | undefined>((best, p) => {
    if (p.session !== item.from) return best;
    return !best || (p.lastSeen ?? 0) >= (best.lastSeen ?? 0) ? p : best;
  }, undefined);
  const online = peerOnline(peer, now);
  const msgKind = (item.message.kind ?? "").trim().toLowerCase();
  const isDelivery = msgKind === "delivery";
  const pendingAsk = !item.stale.stale
    && !hasAnswered(item.message.id)
    && !isDelivery
    && msgKind !== "status"
    && (msgKind === "ask" || (item.message.text.includes("?") && asksSomething(item.message)));
  const cardStatus = citedCardStatus(item.message, cards)
    ?? latestCardForSeat(cards, item.from, { agent: item.from.split(":")[0], now })?.status;
  return attentionOf({
    status: peer?.status,
    online,
    pendingAsk,
    cardStatus,
    turnState: isDelivery ? "done" : undefined,
    unseenOutput: isDelivery ? !hasSeen(item.message.id) : undefined,
    seenAt: opts.seenAt?.(item.from) ?? null,
    ts: item.ts,
    lastSeen: peer?.lastSeen,
    now,
  });
}

/** Order Inbox items using the shared attention order (`needs-you` > `done` > `working` > `idle`), most recent first inside a rank. */
export function rankInboxItems<T extends InboxItem>(
  items: T[],
  sort: InboxSort = "ranked",
  peers: Peer[] = [],
  cards: Card[] = [],
  opts: InboxRankOptions = {},
): T[] {
  if (sort === "newest") return [...items].sort((a, b) => b.ts - a.ts);
  if (sort === "project") return [...items].sort((a, b) => a.project.localeCompare(b.project) || b.ts - a.ts);
  return sortByAttention(items, item => inboxItemAttention(item, peers, cards, opts));
}

export function splitStaleItems(items: InboxItem[]) {
  return {
    live: items.filter(item => item.kind !== "question" || !item.stale.stale),
    stale: items.filter((item): item is MessageItem => item.kind === "question" && item.stale.stale),
  };
}

export function isStale(item: InboxItem): boolean {
  return item.kind === "question" && item.stale.stale;
}

const isAnswered = (item: InboxItem) => item.kind === "question" && hasAnswered(item.message.id);

/** #14060: the ONE rule for "needs you". The Inbox header, the Dashboard queue, the rail badge and
 *  the bell all count with it: a stale question (its cards closed, or asked again) or one the
 *  operator already answered never counts. */
export function waitsOnYou(item: InboxItem, settled: ReadonlySet<string> = new Set()): boolean {
  return !settled.has(item.key) && !isStale(item) && !isAnswered(item);
}

/** Shared fleet-wide Needs you selection for the Inbox and bottom bar. */
export function needsYouItems(items: InboxItem[], settled: ReadonlySet<string> = new Set()): InboxItem[] {
  return items.filter(item => waitsOnYou(item, settled));
}

/** The same rule for a bare question, for screens that do not build Inbox items. */
export function questionWaits(message: Message, all: Message[], cards: Card[]): boolean {
  return asksSomething(message) && !hasAnswered(message.id) && !stalenessOf(message, all, [], cards).stale;
}

export function itemMatches(item: InboxItem, filter: InboxFilter, settled: ReadonlySet<string>): boolean {
  const done = settled.has(item.key) || isAnswered(item);
  if (filter === "answered") return done;
  if (done) return false;
  if (filter === "stale") return isStale(item);
  if (!waitsOnYou(item, settled)) return false;
  if (filter === "needs") return true;
  return item.kind === filter.slice(0, -1);
}

export function searchInboxItems(items: InboxItem[], query: string, project: string): InboxItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter(item => {
    if (project && item.project !== project) return false;
    if (!needle) return true;
    const refs = item.kind === "question" ? (item.message.refs ?? []).map(id => `#${id}`).join(" ") : "";
    return `${item.title} ${item.from} ${item.project} ${refs}`.toLowerCase().includes(needle);
  });
}
