import { inboxQuestionState } from "../../../../lib/inbox-question.mjs";
import type { Card, Message, Peer } from "../../shared/api/client";

export type Staleness = { stale: true; reason: string } | { stale: false };

export function stalenessOf(
  msg: Message,
  all: readonly Message[],
  _peers: readonly Peer[],
  cards: readonly Card[],
  now = Date.now(),
): Staleness {
  const local = inboxQuestionState(msg, all, cards, now);
  // The hub sees replies and full movement history even when the desktop has a slim board.
  const state = msg.inboxQuestion && msg.inboxQuestion.state !== "open" ? msg.inboxQuestion : local;
  return state.state === "open" ? { stale: false } : { stale: true, reason: state.reason ?? "No longer waiting" };
}
