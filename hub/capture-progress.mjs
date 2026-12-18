import { activeCapture } from "./orchestrator-work.mjs";

const stuck = new Set(["failed", "blocked", "stale"]);

export function captureProgress({ state, leases, appendEvent }, task, from, to, auth, attempt) {
  const { project, id, source } = task;
  if (source !== "capture" || !leases?.policies.has(project) || !task.approvedBy || task.needsApproval || from === to) return;
  const meta = state.projectMeta[project] ||= {};
  const progress = meta.captureProgress ||= {};
  const row = progress[id] ||= {};
  const by = auth?.identity?.name;
  const emit = (kind, extra) => appendEvent("capture." + kind, project, by || "hub", { taskId: id, ...extra });
  if (stuck.has(to)) {
    if (!row.stuck) {
      row.stuck = true;
      emit("stuck", { reason: to });
    }
    return;
  }
  row.stuck = false;
  if (to === "doing" && auth?.trusted && !auth.superseded && task.assignee === by) {
    const peer = state.peers[by];
    if (peer?.kind !== "agent" || peer.pubkey !== auth.pubkey || peer.project !== project || !peer.machine) return;
    const key = attempt || by;
    if (row.pickup === key) return;
    row.pickup = key;
    emit("picked_up", { seat: by, machine: peer.machine });
  }
  if (to === "done" && auth?.checkOrchestrator && !row.done) {
    row.done = true;
    emit("done", {});
  }
}

// The existing hub abandonment window also bounds an approved ticket waiting without a worker.
export function checkCaptureDeadlines(ctx) {
  for (const project of ctx.leases.policies.keys()) {
    const task = activeCapture(ctx.state, project);
    if (!task || !["todo", "doing", "testing"].includes(task.status)) continue;
    const since = task.status === "todo" ? task.approvedAt : task.updated;
    if (ctx.now() - since >= ctx.CONTRACT_ABANDON_MS) captureProgress(ctx, task, task.status, "stale");
  }
}
