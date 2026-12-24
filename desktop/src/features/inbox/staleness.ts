import { inboxQuestionState } from "../../../../lib/inbox-question.mjs";
import type { Card, Message, Peer } from "../../shared/api/client";

export type Staleness = { stale: true; reason: string } | { stale: false };

export function stalenessOf(
  msg: Message,
  all: readonly Message[],
  _peers: readonly Peer[],
  _cards: readonly Card[],
): Staleness {
  const state = inboxQuestionState(msg, all);
  return state.state === "open" ? { stale: false } : { stale: true, reason: state.reason ?? "No longer waiting" };
}
