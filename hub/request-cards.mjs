// A person's request card and the stored questions on it end together.
import { openQuestion } from "./capture-thread.mjs";
import { settleRequest } from "./requests.mjs";

/// Withdraws every question still open on the card. `task` is the caller's own copy.
export function withdrawQuestions({ state, now }, task, by, text, message = null) {
  const at = now();
  for (const row of state.requests || []) {
    if (row.type === "question" && row.input.request === task.id) settleRequest(row, { state: "withdrawn", outcome: { text }, by, at });
  }
  const question = openQuestion(task.captureThread || []);
  if (question) {
    task.captureThread.push({ id: message ?? ++state.seq, from: "operator", by, kind: "answer", text, re: question.id,
      at: new Date(at).toISOString() });
  }
  task.open_question = null;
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
