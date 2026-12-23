// #17933: gives everything that already waited its stored request at boot. What has a row keeps it, so each
// question is judged by the old rules once. A row left open while an older hub ran is closed from its source.
import { answerTo, isOperatorQuestion, questionRefs } from "../lib/inbox-question.mjs";
import { captureThread, openQuestion } from "./capture-thread.mjs";
import { openApproval, openHold, openQuestionRequest, openRequest, requestFor, settleRequest, trackProposal } from "./requests.mjs";

const CLOSED = new Set(["done", "failed", "stale", "cancelled"]);
const DAY_MS = 24 * 60 * 60 * 1000;

const movedSince = (card, message) => card.history?.some(move => move.ts > message.ts && move.from !== move.to &&
  move.by !== message.from && move.by !== "reaper") ?? false;

/// How older hubs decided. Only for questions that were asked under those rules.
export function oldQuestionState(message, messages, cards, now) {
  const refs = questionRefs(message);
  const cited = cards.filter(row => refs.includes(row.id) && row.project === message.project);
  const allKnown = refs.length > 0 && cited.length === refs.length;
  const ids = cited.map(card => `#${card.id}`).join(", ");
  if (allKnown && cited.every(card => CLOSED.has(card.status))) {
    return { state: "withdrawn", reason: `${ids} ${cited.length > 1 ? "are" : "is"} ${cited[0].status}` };
  }
  const answerable = cited.filter(card => !CLOSED.has(card.status) && !movedSince(card, message));
  if (allKnown && !answerable.length) return { state: "withdrawn", reason: `${ids} moved since this question` };
  const newer = messages.some(row => isOperatorQuestion(row) && row.from === message.from && row.to === message.to &&
    row.project === message.project && row.id > message.id && questionRefs(row)[0] === refs[0]);
  if (newer) return { state: "withdrawn", reason: `${message.from} asked again since` };
  if (!answerable.length && now - message.ts >= DAY_MS) return { state: "expired", reason: "No answerable subject after 24 hours" };
  return { state: "open" };
}

// The open question of a person request is on its card, also when the message has left the bus.
function convertPersonRequests(state) {
  for (const task of state.tasks) {
    if (task.kind !== "request" || task.status === "done" || !task.to?.id) continue;
    const question = openQuestion(captureThread(task, state.messages));
    if (!question || requestFor(state, "question", question.id)) continue;
    openQuestionRequest(state, { id: question.id, project: task.project, from: question.by, to: `person:${task.to.id}`,
      text: question.text, ts: Date.parse(question.at) }, { card: task.requestCard ?? task.id, request: task.id });
  }
}

// Closed on the board without a reply on the bus.
const closedRequest = (state, message) => state.tasks.some(task => task.kind === "request" &&
  task.captureThread?.some(row => row.re === message.id && row.kind === "answer"));

function convertQuestions(state, now) {
  for (const message of state.messages) {
    if (!isOperatorQuestion(message)) continue;
    const known = requestFor(state, "question", message.id);
    if (known && known.state !== "open") continue;
    const row = known ?? openQuestionRequest(state, message, { card: questionRefs(message)[0] ?? null });
    const answer = answerTo(message, state.messages);
    if (answer) {
      settleRequest(row, { state: "answered", outcome: { text: answer.text, message: answer.id, from: answer.from }, by: answer.from, at: answer.ts });
    } else if (!known) {
      const old = closedRequest(state, message) ? { state: "withdrawn", reason: "The request was closed" }
        : oldQuestionState(message, state.messages, state.tasks, now);
      if (old.state !== "open") settleRequest(row, { state: old.state, outcome: { text: old.reason }, by: "", at: now });
    }
  }
}

const openTry = (state, card, ref, input, asker, at) =>
  openRequest(state, { type: "try", ref, project: card.project, card: card.id, asker, to: "owner", input, at });

function convertTries(state, now) {
  for (const card of state.tasks) {
    const last = card.tryAnswer;
    if (last) {
      const row = requestFor(state, "try", last.id) ?? openTry(state, card, last.id, {}, last.told, last.at);
      settleRequest(row, { state: "answered", outcome: { ok: last.ok, text: last.text, told: last.told, message: last.message }, by: last.by, at: last.at });
    }
    if (card.tryIt && card.status === "testing") {
      const { id, by, at, ...input } = card.tryIt;
      openTry(state, card, id, input, by, at);
    }
  }
  for (const row of state.requests) {
    if (row.type !== "try" || row.state !== "open") continue;
    const card = state.tasks.find(task => task.id === row.card);
    if (card?.tryIt?.id !== row.ref) settleRequest(row, { state: "withdrawn", outcome: { text: "no longer waiting to be tried" }, by: "", at: now });
  }
}

function convertDecisions(state, now) {
  for (const proposal of state.proposals) trackProposal(state, proposal);
  for (const card of state.tasks) if (card.needsApproval === true) openApproval(state, card, card.by, card.ts);
  const holds = (state.overseerState?.holds || []).map(([, hold]) => hold);
  for (const hold of holds) if (hold.status === "pending") openHold(state, hold);
  for (const row of state.requests) {
    if (row.state !== "open") continue;
    if (row.type === "approval") {
      const card = state.tasks.find(task => task.id === row.ref);
      if (card?.approvedBy) settleRequest(row, { state: "answered", by: card.approvedBy, at: card.approvedAt });
      else if (!card) settleRequest(row, { state: "withdrawn", outcome: { text: `#${row.ref} was deleted` }, by: "", at: now });
    } else if (row.type === "hold") {
      const hold = holds.find(item => item.id === row.ref);
      if (!hold) settleRequest(row, { state: "expired", by: "", at: now });
      else if (hold.status !== "pending") settleRequest(row, { state: hold.status === "go" ? "answered" : "declined", by: hold.decidedBy, at: hold.decidedTs });
    }
  }
}

/// True when anything changed.
export function convertRequests(state, now = Date.now()) {
  const before = JSON.stringify(state.requests ||= []);
  convertPersonRequests(state);
  convertQuestions(state, now);
  convertTries(state, now);
  convertDecisions(state, now);
  return JSON.stringify(state.requests) !== before;
}
