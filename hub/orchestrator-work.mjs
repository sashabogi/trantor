import { hasContractText } from "../lib/turn-policy.mjs";
import { askCard, openQuestion } from "./capture-thread.mjs";

export function activeCapture(state, project) {
  const candidates = state.tasks.filter(t => t.project === project && t.source === "capture" &&
    t.approvedBy && !t.needsApproval && ["todo", "doing", "testing", "blocked", "failed"].includes(t.status));
  const busy = t => Number(t.status !== "todo" || !!t.assignee);
  return candidates.sort((a, b) => busy(b) - busy(a) || a.approvedAt - b.approvedAt || a.id - b.id)[0];
}

function pendingQuestion(task) {
  const thread = task.captureThread || [];
  const bump = thread.find(q => q.from === "recorder" && q.kind === "question" &&
    task.captureBumps?.[q.id] && !thread.some(reply => reply.re === q.id));
  if (bump) return { id: bump.id, text: bump.text, to: task.captureBumps[bump.id].from, bump: true };
  if (!openQuestion(thread)) return task.crewQuestion;
}

export async function captureWork(ctx, project) {
  const task = activeCapture(ctx.state, project);
  if (!task) return null;
  const question = pendingQuestion(task);
  const { id, title, assignee, status, drill, dispatcherRevision, updated } = task;
  const blockedBy = (task.deps || []).filter(dep => !ctx.state.tasks.some(t =>
    t.id === dep && t.project === project && t.status === "done"));
  const work = { id, title, assignee, status, drill, dispatcherRevision, updated, blockedBy, question,
    log: task.log, thread: task.captureThread, waiting: !!openQuestion(task.captureThread || []) };
  if (ctx.dispatcher && dispatcherRevision !== undefined) {
    const result = await ctx.durableStore.pool.query(`SELECT a.row AS attempt, c.row AS card
      FROM dispatcher_cards c JOIN dispatcher_attempts a ON a.org_id=c.org_id AND a.project=c.project
      AND a.card=c.card AND a.card_revision=c.revision WHERE c.org_id=$1 AND c.project=$2 AND c.card=$3
      ORDER BY (a.row->>'createdAtMs')::bigint DESC LIMIT 1`, [ctx.leaseOrg, project, id]);
    const prior = result.rows[0];
    if (prior) {
      const { id, state, artifact, acceptance, cardRevision } = prior.attempt;
      work.attempt = { id, state, artifact, acceptance, cardRevision,
        drillSpecId: prior.card.drillSpecId, featureRegistryHash: prior.card.featureRegistryHash };
    }
  }
  return work;
}

export function standbyWrite(task, path, input) {
  if (!task) return false;
  if (path === "/dispatch") return input.card === task.id && task.status === "todo" && !task.assignee;
  if (path === "/task/update") {
    const allowed = ["id", "status", "by", "note", "acceptanceId", "expectedRevision", "_op"];
    return task.id === input.id && Object.keys(input).every(k => allowed.includes(k)) &&
      (["blocked", "failed"].includes(input.status) || (input.status === "done" &&
        task.status === "testing" && task.dispatcherRevision !== undefined && !!input.acceptanceId));
  }
  if (path !== "/send") return false;
  if (input.kind === "ask") return input.to === "recorder" && askCard(input.text) === task.id &&
    !openQuestion(task.captureThread || []);
  const question = pendingQuestion(task);
  return question && !hasContractText(input.text) && input.kind === "delivery" && input.re === question.id && input.to === question.to;
}
