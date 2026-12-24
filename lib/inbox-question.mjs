// Both Inbox clients read the hub's stored decision through /inbox (hub/requests.mjs). Nothing here works one
// out from a card move, a newer message or the age of a question: that lost questions twice (#17838).
export function isOperatorQuestion(message) {
  return message.kind === "ask" && (message.to === "owner" || /^person:.+/.test(message.to));
}

/// #17760: what the asker hears when a question is dismissed. It must never read as an answer. Installed
/// Macs send exactly these words, and the hub knows a dismissal by them.
export const DISMISSED_TEXT = "Dismissed without an answer here. This is neither a yes nor a no: go by what I said in the chat, and ask again if you still need it.";

export function questionRefs(message) {
  return message.refs?.length ? message.refs : [...new Set(
    (message.text.match(/#(\d{1,7})(?![0-9])/g) ?? []).map(ref => Number(ref.slice(1))))];
}

export function answerTo(message, messages) {
  return messages.find(row => row.re === message.id && row.to === message.from &&
    row.kind !== "receipt" && row.kind !== "status" && row.kind !== "ask");
}

// A reply can reach the desktop before the mailbox refresh that carries the hub's decision.
export function inboxQuestionState(message, messages) {
  if (!isOperatorQuestion(message)) return { state: "excluded", reason: "Not an operator question" };
  if (answerTo(message, messages)) return { state: "resolved", reason: "Answered" };
  return message.inboxQuestion ?? { state: "open" };
}
