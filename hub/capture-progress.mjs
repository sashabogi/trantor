import { measureSync } from "../lib/hub-diagnostics.mjs";
import { activeCapture } from "./orchestrator-work.mjs";

const stuck = new Set(["failed", "blocked", "stale"]);

function progressFor(state, { project, id }) {
  const meta = state.projectMeta[project] ||= {};
  const progress = meta.captureProgress ||= {};
  return progress[id] ||= {};
}

function pickup(ctx, task, key, seat, machine) {
  if (!seat || !machine) return;
  const row = progressFor(ctx.state, task);
  if (row.pickup === key) return;
  row.pickup = key;
  row.stuck = false;
  ctx.appendEvent("capture.picked_up", task.project, seat, { taskId: task.id, seat, machine });
}

export function captureProgress(ctx, task, from, to, auth, attempt) {
  const { state, leases, appendEvent } = ctx;
  const { project, id, source } = task;
  if (source !== "capture" || !leases?.policies.has(project) || !task.approvedBy || task.needsApproval) return;
  if (from === to && to !== "doing") return;
  const row = progressFor(state, task);
  const by = auth?.identity?.name;
  const emit = (kind, extra) => appendEvent("capture." + kind, project, by || "hub", { taskId: id, ...extra });
  if (stuck.has(to)) {
    if (!row.stuck) {
      row.stuck = true;
      emit("stuck", { reason: to });
    }
    return;
  }
  if (from !== to) row.stuck = false;
  if (to === "doing" && auth?.trusted && !auth.superseded && task.assignee === by) {
    const peer = state.peers[by];
    if (peer?.kind !== "agent" || peer.pubkey !== auth.pubkey || peer.project !== project) return;
    if (task.dispatcherRevision === undefined || attempt) pickup(ctx, task, attempt || by, by, peer.machine);
  }
  if (to === "done" && auth?.checkOrchestrator && !row.done) {
    row.done = true;
    emit("done", {});
  }
}

// The executor stamps startedAtMs only after matching a launch receipt. Admission alone is silent.
async function latestAttempt(ctx, task) {
  const result = await ctx.durableStore.pool.query(`SELECT a.id, a.state, a.row->'startedAtMs' AS started,
    a.row->'candidate'->>'seatId' AS seat, a.row->'candidate'->>'machine' AS machine, l.row->'lastBeatMs' AS beat
    FROM dispatcher_attempts a JOIN dispatcher_leases l ON l.org_id=a.org_id AND l.id=a.lease_id
    WHERE a.org_id=$1 AND a.project=$2 AND a.card=$3 AND a.card_revision=$4
    ORDER BY (a.row->>'createdAtMs')::bigint DESC LIMIT 1`,
  [ctx.leaseOrg, task.project, task.id, task.dispatcherRevision]);
  return result.rows[0];
}

export async function checkCaptureDeadlines(ctx) {
  for (const project of ctx.leases.policies.keys()) {
    const task = measureSync(ctx.diagnostics, "maintenance.captureDeadlines.select", () => activeCapture(ctx.state, project));
    if (!task || !["todo", "doing", "testing"].includes(task.status)) continue;
    let since = task.status === "todo" ? task.approvedAt : task.updated;
    if (ctx.dispatcher && task.dispatcherRevision !== undefined) {
      const attempt = await latestAttempt(ctx, task);
      if (measureSync(ctx.diagnostics, "maintenance.captureDeadlines.recheck", () => activeCapture(ctx.state, project)) !== task) continue;
      if (["failed", "cancelled", "expired"].includes(attempt?.state)) {
        captureProgress(ctx, task, task.status, "failed");
        continue;
      }
      if (attempt?.started != null) {
        pickup(ctx, task, attempt.id, attempt.seat, attempt.machine);
        since = Math.max(since, attempt.started, attempt.beat || 0);
      }
    }
    if (ctx.now() - since >= ctx.CONTRACT_ABANDON_MS) captureProgress(ctx, task, task.status, "stale");
  }
}
