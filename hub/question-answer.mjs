// #17933: who may end a stored question. The measure is PERSON_ENDPOINTS in auth.mjs: an agent never speaks for
// the person, whatever its role.
import { alreadySettled, requestFor, settleRequest } from "./requests.mjs";
import { closeRequestCard } from "./request-cards.mjs";

const NO_ANSWER = new Set(["ask", "receipt", "status"]);
const AGENT_KINDS = new Set(["agent", "orch", "crew"]);

/// The person a question was put to, or a person with the approver right in its project. A recorder's question
/// is answered by any person who may write there.
export function maySettle({ state, AUTH_MODE, scopeAllows }, auth, { project, to }, from) {
  // Without signatures nobody can be told apart. There only a session known as an agent is held back.
  if (AUTH_MODE === "off") return !AGENT_KINDS.has(state.peers?.[from]?.kind);
  const identity = auth?.identity;
  if (!identity || auth.warning || identity.kind !== "human") return false;
  if (scopeAllows(identity, project, to === "recorder" ? "write" : "approver")) return true;
  return !!state.capturePeople?.find(person => `person:${person.id}` === to)?.identities?.includes(identity.name);
}

function recorderQuestion(state, id) {
  const message = state.messages.find(row => row.id === id && row.kind === "ask");
  if (message) return message.to === "recorder" ? { project: message.project, to: message.to, asker: message.from } : null;
  for (const { project, captureThread } of state.tasks) {
    const row = captureThread?.find(entry => entry.id === id && entry.to === "recorder");
    if (row) return { project, to: row.to, asker: row.by };
  }
  return null;
}

/// What a message with `re` does to the question it names: { row, does: "answer" | "withdraw" | "nothing" },
/// or null when it names no question put to a person.
export function replyTo(ctx, auth, { re, kind, from, to }) {
  if (!re || NO_ANSWER.has(kind)) return null;
  const row = requestFor(ctx.state, "question", re);
  if (!row) {
    const asked = recorderQuestion(ctx.state, re);
    return asked && from !== asked.asker && !maySettle(ctx, auth, asked, from) ? { row: null, does: "nothing" } : null;
  }
  if (from === row.asker) return { row, does: to === from || to === row.to ? "withdraw" : "nothing" };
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

/// Ends the question and, when nothing else on it waits, the person's request card.
export function endQuestion(ctx, row, { state, text, message, from, by = from }) {
  if (!settleRequest(row, { state, outcome: { text, message, from }, by, at: ctx.now() })) return;
  const card = row.input.request;
  if (card && !ctx.state.requests.some(other => other.state === "open" && other.input.request === card)) {
    closeRequestCard(ctx, card, by, text, message);
  }
}
