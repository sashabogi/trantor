// Both Inbox clients consume this decision through /inbox. Desktop also uses it when
// a newer board snapshot arrives before the mailbox refresh.
const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const DAY_MS = 24 * 60 * 60 * 1000;

export function isOperatorQuestion(message) {
  return message.kind === "ask" && (message.to === "owner" || /^person:.+/.test(message.to));
}

export function questionRefs(message) {
  return message.refs?.length ? message.refs : [...new Set(
    (message.text.match(/#(\d{1,7})(?![0-9])/g) ?? []).map(ref => Number(ref.slice(1))))];
}

export function inboxQuestionState(message, messages, cards, now = Date.now()) {
  if (!isOperatorQuestion(message)) return { state: "excluded", reason: "Not an operator question" };
  const subject = questionRefs(message)[0];
  const card = cards.find(row => row.id === subject && row.project === message.project);
  const answered = messages.some(row => row.re === message.id && row.to === message.from &&
    row.kind !== "receipt" && row.kind !== "status" && row.kind !== "ask");
  if (answered) return { state: "resolved", reason: "Answered" };
  if (card && CLOSED.has(card.status)) return { state: "resolved", reason: `#${card.id} is ${card.status}` };
  const moves = card?.history?.filter(move => move.ts > message.ts && move.from !== move.to) ?? [];
  // Older hubs stamped the ask's own blocking transition slightly after the message.
  if (moves[0]?.to === "blocked" && moves[0].by === message.from) moves.shift();
  if (moves.length) {
    return { state: "resolved", reason: `#${card.id} moved since this question` };
  }
  const newer = messages.find(row => isOperatorQuestion(row) && row.from === message.from &&
    row.to === message.to && row.project === message.project && row.id > message.id &&
    questionRefs(row)[0] === subject);
  if (newer) return { state: "resolved", reason: `${message.from} asked again since` };
  if (!card && now - message.ts >= DAY_MS) {
    return { state: "stale", reason: "No answerable subject after 24 hours" };
  }
  return { state: "open" };
}
