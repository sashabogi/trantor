import { isOperatorQuestion } from "../../../../lib/inbox-question.mjs";
// The Inbox's items and its ONE rule for "needs you" (#14060, #16266). A leaf on purpose: the Inbox,
// the bottom bar, the Dashboard queue and the fleet seat ranking (shared/attention) all read it, so
// none of them can grow a second copy of the rule.
import type { Card, HubEvent, IntakeTicket, FileHold, Message, Peer, Proposal } from "../../shared/api/client";
import { recordingLabel } from "../../shared/captureOrigin";
import { hasAnswered } from "../../shared/seen";
import { stalenessOf, type Staleness } from "./staleness";

import type { ChatRow } from "../../shared/api/needsYou";

export type ItemBase = {
  authoritative?: boolean;
  archive?: boolean;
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
export type CaptureItem = ItemBase & { kind: "capture"; pending: IntakeTicket[]; waiting: Card[] };
export type ChatItem = ItemBase & { kind: "chat"; chat: ChatRow };
export type InboxItem = MessageItem | HoldItem | ProposalItem | CaptureItem | ChatItem;

function captureTitle(rows: (IntakeTicket | Card)[], title: string) {
  const label = recordingLabel(rows);
  return label ? `${label} · ${title}` : title;
}

function captureItems(input: InboxModelInput): CaptureItem[] {
  const items: CaptureItem[] = [];
  const sessions = new Map<string, IntakeTicket[]>();
  for (const ticket of input.intake ?? []) {
    const group = sessions.get(ticket.session.id) ?? [];
    group.push(ticket);
    sessions.set(ticket.session.id, group);
  }
  for (const [session, pending] of sessions) {
    items.push({ kind: "capture", key: `intake-${session}`, ts: pending[0].ts, from: "Trantor Tickets", project: "",
      title: captureTitle(pending, "No project attached"), pending, waiting: [],
      unblocks: pending.length, unblockLabel: pending[0].session.title || pending[0].title });
  }
  const remaining = new Map(input.cards.filter(card => card.needsApproval && !CLOSED.has(card.status)).map(card => [card.id, card]));
  for (const event of input.filings ?? []) {
    if (!event.started || !event.project) continue;
    const waiting: Card[] = [];
    for (const ticket of event.tickets ?? []) {
      const card = remaining.get(ticket.card);
      if (!card || card.project !== event.project) continue;
      waiting.push(card);
      remaining.delete(card.id);
    }
    if (waiting.length) items.push({ kind: "capture", key: `started-${event.id}`, ts: event.ts, from: "Trantor Tickets",
      project: event.project, pending: [], waiting, unblocks: waiting.length, unblockLabel: waiting[0].title,
      title: captureTitle(waiting, `${event.project} started: ${waiting.length} ${waiting.length === 1 ? "ticket" : "tickets"} waiting for your approval`) });
  }
  for (const card of remaining.values()) {
    items.push({ kind: "capture", key: `capture-${card.id}`, ts: card.ts ?? card.updated ?? 0, from: "Trantor Tickets",
      project: card.project, title: captureTitle([card], card.title), pending: [], waiting: [card], unblocks: 1, unblockLabel: `Approve #${card.id}` });
  }
  return items;
}

export type InboxModelInput = {
  intake?: IntakeTicket[];
  filings?: HubEvent[];
  messages: readonly Message[];
  proposals: readonly Proposal[];
  holds: readonly FileHold[];
  peers: readonly Peer[];
  cards: readonly Card[];
};

const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const openRefs = (message: Message, cards: readonly Card[]) =>
  (message.refs ?? []).filter(id => cards.some(card => card.id === id && !CLOSED.has(card.status)));

/** The Inbox item key of the question a bus message carries: how a link names "this ask". */
export const questionKey = (id: number): string => `message-${id}`;

function messageItem(message: Message, input: InboxModelInput): MessageItem {
  const refs = openRefs(message, input.cards);
  return {
    key: questionKey(message.id), kind: "question", message, ts: message.ts,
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

// Input messages have already been scoped to the signed-in mailbox by the caller.
export const asksSomething = isOperatorQuestion;

/** #17577: what `/inbox?session=<me>` hands back that is the READER'S own. An operator question keeps
 *  its stored addressee (`owner` or `person:<id>`) when the hub routes it to this identity, so a bare
 *  `to === me` filter dropped every ask the hub delivered. The hub has already decided who reads it;
 *  a broadcast is still nobody's Inbox. */
export const addressedToMe = (message: Pick<Message, "to" | "kind">, me: string): boolean =>
  message.to === me || asksSomething(message);

/** Completion deliveries belong to conversations, never Needs you. */
export function isDeliveryMessage(message: Pick<Message, "kind">): boolean {
  return (message.kind ?? "").trim().toLowerCase() === "delivery";
}

export function makeInboxItems(input: InboxModelInput): InboxItem[] {
  return [
    ...captureItems(input),
    ...input.messages.filter(asksSomething).map(message => messageItem(message, input)),
    ...input.holds.filter(hold => hold.status === "pending").map(holdItem),
    ...input.proposals.filter(proposal => proposal.status === "pending").map(proposalItem),
  ];
}

/** The seat an Inbox item waits on: the seat whose edit is held, the proposer, or the asker. */
export function inboxItemSession(item: InboxItem): string {
  return item.kind === "collision" ? item.hold.session : item.from;
}

export function splitStaleItems(items: readonly InboxItem[]) {
  return {
    live: items.filter(item => item.kind !== "question" || !item.stale.stale),
    stale: items.filter((item): item is MessageItem => item.kind === "question" && item.stale.stale),
  };
}

export function isStale(item: InboxItem): boolean {
  return item.kind === "question" && item.stale.stale;
}

export const isAnswered = (item: InboxItem): boolean => item.kind === "question" && hasAnswered(item.message.id);

/** #14060: the ONE rule for "needs you". The Inbox header, the Dashboard queue, the rail badge and
 *  the bell all count with it: a stale question (its cards closed, or asked again) or one the
 *  operator already answered never counts. */
export function waitsOnYou(item: InboxItem, settled: ReadonlySet<string> = new Set()): boolean {
  return !item.archive && !settled.has(item.key) && (item.authoritative || (!isStale(item) && !isAnswered(item)));
}

/** Shared fleet-wide Needs you selection for the Inbox, the bottom bar and every seat ranking. */
export function needsYouItems(items: readonly InboxItem[], settled: ReadonlySet<string> = new Set()): InboxItem[] {
  return items.filter(item => waitsOnYou(item, settled));
}

/** The same rule for a bare question, for screens that do not build Inbox items. */
export function questionWaits(message: Message, all: readonly Message[], cards: readonly Card[]): boolean {
  return asksSomething(message) && !hasAnswered(message.id) && !stalenessOf(message, all, [], cards).stale;
}
