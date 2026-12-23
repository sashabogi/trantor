// #17933: one list of everything that waits on a person, and one way to answer it. Each kind is still decided by
// the code and the permission rule of its older route, so this route allows nothing those refuse.
import { DISMISSED_TEXT } from "../../lib/inbox-question.mjs";
import { withLease } from "../orchestrator-leases.mjs";
import { endQuestion } from "../question-answer.mjs";
import { maySettle, mayWithdraw } from "../question-rights.mjs";
import { alreadySettled, namedRequest } from "../requests.mjs";
import { sendMessage } from "../send-message.mjs";
import { approveCapture } from "./intake.mjs";
import { decideProposal, withdrawProposal } from "./proposals.mjs";
import { answerTry } from "./try-answer.mjs";

const LIST_MAX = 200;
const refuse = (code, error) => ({ code, error });
const nameOf = (auth, b) => String(auth?.identity?.name || b.by || "").slice(0, 120);
const sent = ({ code, payload }) => ({ code, ...payload });

function answerQuestion(ctx, auth, row, b) {
  const by = nameOf(auth, b) || "operator";
  if (!maySettle(ctx, auth, row, by) || by === row.asker) {
    return { path: "/send", run: () => refuse(403, "only the person this was put to, or a person with approver rights in the project, can answer") };
  }
  const input = { project: row.project, from: by, to: row.asker, re: row.ref, kind: "delivery", text: String(b.text || "").trim() };
  if (b.state === "declined") input.text = `Declined.${input.text ? ` ${input.text}` : ""}`;
  if (b.state === "dismissed") Object.assign(input, { text: DISMISSED_TEXT, wake: false });
  return { path: "/send", input, run: () => sent(sendMessage(ctx, auth, input, undefined, b.state)) };
}

function withdrawQuestion(ctx, auth, row, b) {
  const by = nameOf(auth, b);
  if (by !== row.asker) return refuse(403, "only the session that asked may withdraw");
  if (!mayWithdraw(ctx, row, by)) return refuse(403, `${row.former[0]} asked this, not you. Only a person can end it now`);
  endQuestion(ctx, row, { state: "withdrawn", text: String(b.text || "").trim().slice(0, 300) || `Withdrawn by ${by}`, from: by });
  ctx.markDirty();
  return { code: 200 };
}

function withdraw(ctx, auth, row, b) {
  if (row.type === "question") return { path: "/send", run: () => withdrawQuestion(ctx, auth, row, b) };
  if (row.type === "proposal") return { path: "/proposal/withdraw", run: () => withdrawProposal(ctx, auth, { id: row.ref, by: b.by }) };
  return { path: "/task/update", run: () => refuse(400, `a ${row.type} is withdrawn where it was asked`) };
}

function decideHold(ctx, auth, row, b) {
  if (ctx.AUTH_MODE !== "off" && !ctx.scopeAllows(auth?.identity, row.project, "approver")) return refuse(403, "operator permission required");
  const decided = ctx.overseer.decideHold(row.ref, b.state === "answered" ? "go" : "nogo", nameOf(auth, b) || "operator");
  return decided ? { code: 200 } : refuse(409, "hold expired or already decided");
}

/// The older route this answer belongs to, and what it does there.
function decision(ctx, auth, row, b) {
  if (b.state === "withdrawn") return withdraw(ctx, auth, row, b);
  if (b.state === "dismissed" && row.type !== "question") return { path: "/task/update", run: () => refuse(400, "only a question can be dismissed") };
  const yes = b.state === "answered";
  switch (row.type) {
    case "question": return answerQuestion(ctx, auth, row, b);
    case "try": return { path: "/task/try-answer", run: () => answerTry(ctx, auth, { id: row.card, tryId: row.ref, ok: yes, text: b.text, by: b.by }) };
    case "proposal": return { path: "/proposal/decide", run: () => decideProposal(ctx, auth,
      { id: row.ref, status: yes ? "approved" : "denied", note: b.text, until: b.until, by: b.by }) };
    case "hold": return { path: "/hold/decide", run: () => decideHold(ctx, auth, row, b) };
    default: return { path: "/capture/approve", run: () => yes ? approveCapture(ctx, row.ref, nameOf(auth, b) || "operator")
      : refuse(400, "a ticket is approved here or deleted on the board") };
  }
}

/// POST /person-requests/answer { id, state: answered | declined | dismissed | withdrawn, text, until }. A
/// session knows its question by the id of its message: `ask` stands in for `id`.
async function answerRequest({ res, auth, ctx }, b) {
  const { json, state } = ctx;
  const row = namedRequest(state, b);
  if (!row) return json(res, 404, { error: "no such request" });
  if (!["answered", "declined", "dismissed", "withdrawn"].includes(b.state)) return json(res, 400, { error: "state must be answered, declined, dismissed or withdrawn" });
  const { path, input = {}, run } = decision(ctx, auth, row, b);
  const allowed = ctx.authorize(auth, "POST", path, row.project);
  if (!allowed.ok) return json(res, allowed.code || 403, { error: allowed.error || "forbidden" });
  if (b.orchestratorGeneration !== undefined) input.orchestratorGeneration = b.orchestratorGeneration;
  return withLease({ ctx, auth, path, input, project: row.project, res }, async () => {
    if (row.state !== "open") return json(res, 409, { error: alreadySettled(row), request: row });
    const { code, error } = await run();
    return json(res, code, error ? { error, request: row } : { ok: true, request: row });
  });
}

function listRequests({ res, q, auth, ctx }) {
  const { state, json, canon, filterReadable } = ctx;
  const project = q.project ? canon(String(q.project).slice(0, 80)) : "";
  const wanted = q.state || (q.id ? "all" : "open");
  const rows = state.requests.filter(row => (!q.id || row.id === Number(q.id)) && (!project || row.project === project) &&
    (!q.type || row.type === q.type) && (!q.card || row.card === Number(q.card)) && (wanted === "all" || row.state === wanted));
  return json(res, 200, { requests: filterReadable(auth, rows, row => row.project).slice(-LIST_MAX) });
}

export async function routeRequests({ req, res, q, P, auth, ctx }) {
  if (req.method === "GET" && P === "/person-requests") return listRequests({ res, q, auth, ctx });
  if (req.method === "POST" && P === "/person-requests/answer") return answerRequest({ res, auth, ctx }, await ctx.body(req));
  return false;
}
