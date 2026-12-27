// #17577: the rules behind Chat's operator-ask card, kept apart from the component so they read
// without a DOM. An ask is the Inbox's own question (needsYou decides what waits on the operator).
import type { Message } from "../../shared/api/client";
import { parseAgentEnvelopes } from "./agentEnvelopes";
import { isGeneratedHookFeedback, isGeneratedStartup } from "./startupMessages";
import type { Turn } from "./streaming";
import { makeInboxItems, needsYouItems, type InboxModelInput, type MessageItem } from "../inbox/needsYou";

/** How long the "Answered" line stays after its ask leaves, so a click visibly landed. */
export const ANSWERED_NOTE_MS = 8000;

export { DISMISSED_TEXT } from "../../../../lib/inbox-question.mjs";

/** When the person last wrote in this chat. Wake-ups, nudges and helper reports arrive as user turns too. Counted
 *  as the person's words they folded every open question, the first time right after one was answered. */
export function personWroteAt(turns: readonly Turn[]): number | null {
  const typed = (text: string) => !!text.trim() && !parseAgentEnvelopes(text) && !isGeneratedStartup(text) && !isGeneratedHookFeedback(text);
  for (let i = turns.length - 1; i >= 0; i--) {
    const { role, ts, blocks } = turns[i];
    if (role === "user" && ts !== undefined && blocks.some(block => block.kind !== "text" || typed(block.text))) return ts;
  }
  return null;
}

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
