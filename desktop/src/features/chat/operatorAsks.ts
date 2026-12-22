// #17577: the rules behind Chat's operator-ask card, kept apart from the component so they read
// without a DOM. An ask is the Inbox's own question (needsYou decides what waits on the operator).
import type { Message } from "../../shared/api/client";
import { makeInboxItems, needsYouItems, type InboxModelInput, type MessageItem } from "../inbox/needsYou";

/** How long the "Answered" line stays after its ask leaves, so a click visibly landed. */
export const ANSWERED_NOTE_MS = 8000;

/** #17760: what the asker hears when the card is dismissed. It must never read as an answer. */
export const DISMISSED_TEXT = "Dismissed without an answer here. This is neither a yes nor a no: go by what I said in the chat, and ask again if you still need it.";

/** #17760: the operator wrote in the chat after this was asked, so it may be settled already. */
export const mayBeSettled = (askedAt: number, wroteAt: number | null): boolean => wroteAt !== null && wroteAt > askedAt;

/** The project's asks that wait on the operator, by the Inbox's own needs-you rule. */
export function asksWaitingIn(input: InboxModelInput, project: string): MessageItem[] {
  return needsYouItems(makeInboxItems(input))
    .filter((item): item is MessageItem => item.kind === "question" && item.project === project);
}

/** Chat also hears a relay_ask from the session's sidecar. True when the bus already shows that
 *  question as an open ask, so Chat prints the answerable card and never the bare copy beside it. */
export function sidecarAskCovered(asks: readonly Pick<Message, "text">[], question: string | undefined): boolean {
  const needle = question?.trim() ?? "";
  return needle.length > 0 && asks.some(ask => ask.text.includes(needle));
}
