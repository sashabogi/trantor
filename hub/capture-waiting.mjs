import { captureThread, openQuestion } from "./capture-thread.mjs";
import { orchestratorPresence } from "./orchestrator.mjs";
import { waitsForTry } from "./card-try.mjs";

export function captureWaiting(ctx, task) {
  const { state } = ctx;
  const episode = state.projectMeta[task.project]?.captureSession;
  const request = state.tasks.find(row => row.kind === "request" && row.status !== "done" &&
    (row.requestCard === task.id || (episode?.active && episode.cards.includes(task.id) && row.id === episode.request)));
  const question = openQuestion(captureThread(task, state.messages));
  const presence = orchestratorPresence(state.peers, task.project, { now: ctx.now(), onlineMs: ctx.ONLINE_MS });
  const assignee = state.peers[task.assignee];
  const tryIt = waitsForTry(task) ? task.tryIt : null;
  let on = null;
  if (task.status !== "done") {
    if (request || question || tryIt) on = "operator";
    else if (task.needsApproval) on = "approval";
    else if (task.assignee && assignee?.kind !== "orch" && task.status !== "testing") on = "seat";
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

export function rememberCaptureWaiting(ctx) {
  for (const task of ctx.state.tasks.filter(row => row.source === "capture")) {
    const meta = ctx.state.projectMeta[task.project] ||= {};
    const rows = meta.captureWaiting ||= {};
    const waiting = captureWaiting(ctx, task);
    if (rows[task.id]?.key === waiting.key) continue;
    rows[task.id] = { key: waiting.key, since: ctx.now() };
    ctx.markDirty();
  }
}
