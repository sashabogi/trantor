// #17933: everything that waits on a person is one stored request. It ends once, by an answer, a decline, a
// withdrawal or an end date, and never because a card moved or a newer message arrived.
import { isOperatorQuestion } from "../lib/inbox-question.mjs";

const KEPT = 1000;
const NO_ANSWER = new Set(["ask", "receipt", "status"]);
const PROPOSAL_STATES = { approved: "answered", denied: "declined", withdrawn: "withdrawn" };

const all = state => (state.requests ||= []);
export const requestById = (state, id) => all(state).find(row => row.id === id) ?? null;

/// `ref` is what the request is about in its own list: a message, a try, a proposal, a ticket or a hold.
export const requestFor = (state, type, ref) => all(state).findLast(row => row.type === type && row.ref === ref) ?? null;

/// Asking again about the same thing refreshes the open request. Only a proposal can be opened a second time.
export function openRequest(state, { type, ref, project, card = null, asker, to, input = {}, options = null, at }) {
  const known = requestFor(state, type, ref);
  if (known?.state === "open") {
    Object.assign(known, { to, input: { ...known.input, ...input } });
    return known;
  }
  if (known && type !== "proposal") return known;
  state.requestSeq = Number(state.requestSeq || 0) + 1;
  const row = { id: state.requestSeq, type, ref, project: project || "", card, asker: asker || "", to, input, options,
    state: "open", outcome: null, by: "", at: null, askedAt: at };
  all(state).push(row);
  trim(state);
  return row;
}

/// The one place a request ends. False when it had already ended, and then nothing changes.
export function settleRequest(row, { state, outcome = null, by, at }) {
  if (row?.state !== "open") return false;
  Object.assign(row, { state, outcome, by: String(by || "").slice(0, 120), at });
  return true;
}

export const alreadySettled = row =>
  `this was already ${row.state}${row.by ? ` by ${row.by}` : ""}${row.outcome?.text ? `: ${row.outcome.text.slice(0, 200)}` : ""}`;

// A question the bus still carries keeps its row, or it would read as open again.
function trim(state) {
  let drop = state.requests.length - KEPT;
  if (drop <= 0) return;
  const carried = new Set((state.messages || []).map(message => message.id));
  state.requests = state.requests.filter(row =>
    drop <= 0 || row.state === "open" || (row.type === "question" && carried.has(row.ref)) || (drop--, false));
}

export function openQuestionRequest(state, message, { card = null, ...input } = {}) {
  if (!isOperatorQuestion({ ...message, kind: "ask" })) return null;
  return openRequest(state, { type: "question", ref: message.id, project: message.project, card, asker: message.from,
    to: message.to, input: { text: message.text, ...input }, options: message.options ?? null, at: message.ts });
}

/// The request a message answers, whatever state it is in.
export function questionAnswered(state, { re, kind, from, to }) {
  if (!re || NO_ANSWER.has(kind)) return null;
  const row = requestFor(state, "question", Number(re));
  return row && to === row.asker && from !== row.asker ? row : null;
}

/// What a second answer gets. The same one again is a repeated request. After a withdrawal the words still
/// go through as an ordinary message.
export function repeatedAnswer(row, { from, text }) {
  if (row?.state !== "answered" && row?.state !== "declined") return null;
  if (row.outcome?.from === from && row.outcome.text === text) {
    return { code: 200, payload: { ok: true, id: row.outcome.message, deduped: true } };
  }
  return { code: 409, payload: { error: `${alreadySettled(row)}. To say more, send a message without re`, request: row.id } };
}

/// The `inboxQuestion` field both apps read.
export function questionView(state, message) {
  const row = requestFor(state, "question", message.id);
  switch (row?.state) {
    case "answered": return { state: "resolved", reason: "Answered" };
    case "declined": return { state: "resolved", reason: "Declined" };
    case "withdrawn": return { state: "resolved", reason: row.outcome?.text || "Withdrawn" };
    case "expired": return { state: "stale", reason: row.outcome?.text || "Expired" };
    default: return { state: "open" };
  }
}

/// A proposal keeps its own row for the older routes. This carries its status over in the same write.
export function trackProposal(state, proposal) {
  const { id, project, session, scope, condition, exclusions, key, status, note, until } = proposal;
  if (status === "pending") {
    return openRequest(state, { type: "proposal", ref: id, project, asker: session, to: "owner",
      input: { scope, condition, exclusions, key }, at: proposal.ts });
  }
  const row = requestFor(state, "proposal", id);
  const outcome = { text: note || "" };
  if (until) outcome.until = until;
  if (PROPOSAL_STATES[status]) settleRequest(row, { state: PROPOSAL_STATES[status], outcome, by: proposal.decidedBy, at: proposal.decidedTs });
  return row;
}

export function openApproval(state, card, asker, at) {
  return openRequest(state, { type: "approval", ref: card.id, project: card.project, card: card.id, asker, to: "owner",
    input: { text: card.title }, at });
}

export function openHold(state, { id, project, session, other, file, ts }) {
  return openRequest(state, { type: "hold", ref: id, project, asker: session, to: "owner", input: { file, session, other }, at: ts });
}

/// A deleted card can't be tried or approved. A question about it still wants its answer.
export function withdrawForCard(state, card, by, at) {
  for (const row of all(state)) {
    if (row.card !== card || row.type === "question") continue;
    settleRequest(row, { state: "withdrawn", outcome: { text: `#${card} was deleted` }, by, at });
  }
}

export function forgetProject(state, project) {
  state.requests = all(state).filter(row => row.project !== project);
}

export function renameProject(state, from, to) {
  for (const row of all(state)) if (row.project === from) row.project = to;
}
