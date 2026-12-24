// A person's request card and the stored questions on it end together.
import { openQuestion } from "./capture-thread.mjs";
import { nextMessageId } from "./message-ids.mjs";
import { isPerson, mayWithdraw } from "./question-rights.mjs";
import { settleRequest } from "./requests.mjs";

const ENDED = new Set(["done", "failed", "stale"]);
const openOn = (state, card) => (state.requests || []).filter(row =>
  row.type === "question" && row.state === "open" && row.input.request === card);

/// Why this change may not end the card, or "". Ending it takes the question away from the person.
export function closeRefusal(ctx, auth, task, b) {
  if (task?.kind !== "request" || !(b.delete || (ENDED.has(b.status) && b.status !== task.status))) return "";
  const by = String(auth?.identity?.name || b.by || "");
  if (isPerson(ctx, auth, by)) return "";
  const kept = openOn(ctx.state, task.id).find(row => !mayWithdraw(ctx, row, by));
  return kept ? `card #${task.id} holds a question from ${kept.former?.[0] ?? kept.asker} that ${task.to?.name || "a person"} has not answered. Only the session that asked it or a person can end it` : "";
}

/// Withdraws every question still open on the card and tells whoever asked. `task` is the caller's own copy.
export function withdrawQuestions(ctx, task, by, text, message = null) {
  const { state, now } = ctx;
  const at = now();
  const answer = (re, id) => task.captureThread.push({ id: id ?? nextMessageId(state), from: "operator", by, kind: "answer", text, re,
    at: new Date(at).toISOString() });
  for (const row of openOn(state, task.id)) {
    settleRequest(row, { state: "withdrawn", outcome: { text }, by, at });
    const told = row.asker !== by && !row.asker.startsWith("hub:") && ctx.hubSend(row.asker,
      `Your question #${row.ref} ended without an answer: ${text}${by ? ` by ${by}` : ""}. This is neither a yes nor a no.`, row.project, { re: row.ref });
    if (task.captureThread?.some(entry => entry.id === row.ref)) answer(row.ref, told?.id);
  }
  const question = openQuestion(task.captureThread || []);
  if (question) answer(question.id, message);
  task.open_question = null;
}

export function addToThread(ctx, { ref, input }, text) {
  const found = ctx.state.tasks.find(task => task.id === input.request);
  if (!found?.captureThread?.some(entry => entry.id === ref)) return;
  const task = ctx.copyTask(found);
  task.captureThread.find(entry => entry.id === ref).text += `\n\n${text}`;
  task.updated = ctx.now();
}

export function closeRequestCard(ctx, id, by, text, message) {
  const request = ctx.state.tasks.find(task => task.id === id);
  if (!request || request.status === "done") return;
  const task = ctx.copyTask(request);
  withdrawQuestions(ctx, task, by, text, message);
  task.status = "done"; task.doneAt = ctx.now(); task.updated = ctx.now();
  ctx.appendCardEvent("moved", task, by, request.status, "done");
  ctx.markDirty();
}
