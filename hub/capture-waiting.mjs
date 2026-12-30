import { drainMaintenance } from "./maintenance.mjs";
import { captureThread, openQuestion } from "./capture-thread.mjs";
import { isOrchestrator, projectOrchestrator } from "./project-lead.mjs";
import { waitsForTry } from "./card-try.mjs";

// A request somebody closed as failed or stale asks nothing any more. One that only aged out still does.
const asks = row => row.kind === "request" && row.status !== "done" && (!["failed", "stale"].includes(row.status) || !!row.open_question);

export function captureWaiting(ctx, task) {
  if (task.status === "done") return { key: "null:null::", waiting_on: null, waiting_since: null, waiting_request: null };
  const { state } = ctx;
  const episode = state.projectMeta[task.project]?.captureSession;
  const request = state.tasks.find(row => asks(row) &&
    (row.requestCard === task.id || (episode?.active && episode.cards.includes(task.id) && row.id === episode.request)));
  const question = openQuestion(captureThread(task, state.messages));
  const presence = projectOrchestrator(ctx, task.project);
  const tryIt = waitsForTry(task) ? task.tryIt : null;
  let on = null;
  if (task.status !== "done") {
    if (request || question || tryIt) on = "operator";
    else if (task.needsApproval) on = "approval";
    else if (task.assignee && !isOrchestrator(ctx, task.project, task.assignee) && task.status !== "testing") on = "seat";
    else on = presence.state === "absent" ? "nobody" : "orchestrator";
  }
  const requestId = on === "operator" ? request?.id ?? null : null;
  let key = `${on}:${requestId}:${on === "operator" ? question?.id ?? "" : ""}:${on === "seat" ? task.assignee : ""}`;
  if (tryIt) key += `:${tryIt.id}`;
  const saved = state.projectMeta[task.project]?.captureWaiting?.[task.id];
  const since = saved?.key === key ? saved.since : request?.ts ?? (question ? Date.parse(question.at) : null) ??
    tryIt?.at ?? task.history?.at(-1)?.ts ?? task.approvedAt ?? task.ts;
  return { key, waiting_on: on, waiting_since: on && since ? new Date(since).toISOString() : null,
    waiting_request: requestId };
}

export function rememberCaptureWaiting(ctx) { return drainMaintenance(rememberCaptureWaitingSteps(ctx)); }

export function* rememberCaptureWaitingSteps(ctx) {
  for (let index = 0; index < ctx.state.tasks.length; index++) {
    yield;
    const task = ctx.state.tasks[index];
    if (task.source !== "capture") continue;
    const meta = ctx.state.projectMeta[task.project] ||= {};
    const rows = meta.captureWaiting ||= {};
    const waiting = captureWaiting(ctx, task);
    if (rows[task.id]?.key === waiting.key) continue;
    rows[task.id] = { key: waiting.key, since: ctx.now() };
    ctx.markDirty();
  }
}
