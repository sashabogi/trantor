// #17933: what a message or an answer does to a stored question.
import { answersNothing } from "./capture-thread.mjs";
import { alreadySettled, requestFor, settleRequest } from "./requests.mjs";
import { addToThread, closeRequestCard } from "./request-cards.mjs";
import { maySettle, mayWithdraw } from "./question-rights.mjs";

const ADDED_MAX = 20;

function recorderQuestion(state, id) {
  const message = state.messages.find(row => row.id === id && row.kind === "ask");
  if (message) return message.to === "recorder" ? { project: message.project, to: message.to, asker: message.from } : null;
  for (const { project, captureThread } of state.tasks) {
    const row = captureThread?.find(entry => entry.id === id && entry.to === "recorder");
    if (row) return { project, to: row.to, asker: row.by };
  }
  return null;
}

// A reply to itself takes the question back. One to the person says more about it.
function ownReply(ctx, row, { from, to }) {
  if (to === from) return mayWithdraw(ctx, row, from) ? "withdraw" : "nothing";
  return row.state === "open" && (to === "owner" || String(to).startsWith("person:")) ? "add" : "nothing";
}

/// What a message with `re` does to the question it names: { row, does: "answer" | "withdraw" | "add" | "nothing" },
/// or null when it names no question put to a person.
export function replyTo(ctx, auth, { re, kind, from, to }) {
  if (!re || kind === "ask") return null;
  const row = requestFor(ctx.state, "question", re);
  if (answersNothing(kind)) return row || recorderQuestion(ctx.state, re) ? { row, does: "nothing" } : null;
  if (!row) {
    const asked = recorderQuestion(ctx.state, re);
    return asked && !maySettle(ctx, auth, asked, from) ? { row: null, does: "nothing" } : null;
  }
  if (from === row.asker) return { row, does: ownReply(ctx, row, { from, to }) };
  const addressed = to === row.asker || !!row.former?.includes(to);
  return { row, does: addressed && maySettle(ctx, auth, row, from) ? "answer" : "nothing" };
}

/// What a second answer gets. The same one again is a repeated request. After a withdrawal the words still
/// go through as an ordinary message.
export function repeatedAnswer(row, { from, text }) {
  if (!["answered", "declined", "dismissed"].includes(row.state)) return null;
  if (row.outcome?.from === from && row.outcome.text === text) {
    return { code: 200, payload: { ok: true, id: row.outcome.message, deduped: true } };
  }
  return { code: 409, payload: { error: `${alreadySettled(row)}. To say more, send a message without re`, request: row.id } };
}

/// The person's mailbox shows only questions, so what the asker adds is kept with the question itself.
export function addToQuestion(ctx, row, { id, ts, text }) {
  row.input.added = [...(row.input.added || []), { text, message: id, at: ts }].slice(-ADDED_MAX);
  if (row.input.request) addToThread(ctx, row, text);
  ctx.markDirty();
}

/// Ends the question and, when nothing else on it waits, the person's request card.
export function endQuestion(ctx, row, { state, text, message, from, by = from }) {
  if (!settleRequest(row, { state, outcome: { text, message, from }, by, at: ctx.now() })) return;
  const card = row.input.request;
  if (card && !ctx.state.requests.some(other => other.state === "open" && other.input.request === card)) {
    closeRequestCard(ctx, card, by, text, message);
  }
}
