import { z } from "zod";
import { reviewHunkId } from "../../lib/review-hunks.mjs";
import { decideReview, readReview, reconcileReview, saveReview } from "../review-store.mjs";
import { sendMessage } from "../send-message.mjs";

const name = z.string().min(1).max(80).regex(/^[A-Za-z0-9_.-]+$/)
  .refine(s => !["__proto__", "constructor", "prototype"].includes(s));
const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const scope = z.object({ project: name, seat: z.string().min(1).max(161) });
const hunk = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  path: z.string().min(1).max(4096).refine(s => !s.includes("\0") && !s.includes("\n")),
  body: z.string().min(1).refine(s => {
    const lines = s.endsWith("\n") ? s.slice(0, -1).split("\n") : s.split("\n");
    return lines.every(line => /^[ +-]/.test(line)) && lines.some(line => /^[+-]/.test(line));
  }),
});
const snapshot = scope.extend({ tip: sha, base: sha, hunks: z.array(hunk).max(10000), by: z.string().optional() });
const decision = scope.extend({
  id: z.string(), tip: sha, decision: z.enum(["approve", "reject", "ask"]),
  card: z.number().int().positive().optional(), note: z.string().trim().min(1).max(8000).optional(),
  question: z.string().trim().min(1).max(8000).optional(), by: z.string().min(1).optional(),
}).refine(b => b.decision === "approve" || (b.card && (b.decision === "reject" ? b.note : b.question)));

function reviewScope(ctx, input) {
  const project = ctx.canon(input.project);
  const seat = input.seat.endsWith(`:${project}`) ? input.seat.slice(0, -project.length - 1) : input.seat;
  if (!name.safeParse(project).success || !name.safeParse(seat).success) return null;
  return { project, seat };
}

function putSnapshot(ctx, input, target) {
  for (const h of input.hunks) {
    if (reviewHunkId(h.path, h.body) !== h.id) return { code: 400, payload: { error: "hunk id does not match path and body" } };
  }
  const previous = readReview(ctx.state, target.project, target.seat);
  const review = reconcileReview(previous, { ...target, tip: input.tip, base: input.base, hunks: input.hunks });
  saveReview(ctx, review);
  return { code: 200, payload: review };
}

function putDecision(ctx, auth, input, target, by) {
  const review = readReview(ctx.state, target.project, target.seat);
  const current = review?.hunks.find(h => h.id === input.id);
  if (!current || input.tip !== review.tip) return { code: 409, payload: { error: "stale review", review } };
  if (input.decision !== "approve") {
    const recipient = `${target.seat}:${target.project}`;
    const card = ctx.state.tasks.find(t => t.id === input.card && t.project === target.project && t.assignee === recipient);
    if (!card) return { code: 400, payload: { error: "card must belong to the reviewed project and seat" } };
    const detail = input.decision === "reject" ? input.note : input.question;
    const prefix = input.decision === "reject" ? "Contract" : "Ask";
    const result = sendMessage(ctx, auth, {
      from: by, to: recipient, project: target.project,
      kind: input.decision === "reject" ? "contract" : "ask",
      text: `${prefix} #${card.id}: review ${input.decision}\nFile: ${current.path}\nHunk: ${current.id}\n${current.body}\n${detail}`,
    });
    if (result.code !== 200) return result;
  }
  const updated = decideReview(review, input, by, ctx.now());
  saveReview(ctx, updated);
  return { code: 200, payload: updated };
}

export async function routeReviews({ req, res, q, P, auth, ctx }) {
  const get = req.method === "GET" && P === "/review";
  const postSnapshot = req.method === "POST" && P === "/review/snapshot";
  const postDecision = req.method === "POST" && P === "/review/decision";
  if (!get && !postSnapshot && !postDecision) return false;
  const schema = get ? scope : postSnapshot ? snapshot : decision;
  const parsed = schema.safeParse(get ? q : await ctx.body(req));
  if (!parsed.success) return ctx.json(res, 400, { error: "invalid review request", issues: parsed.error.issues });
  const input = parsed.data;
  const target = reviewScope(ctx, input);
  if (!target) return ctx.json(res, 400, { error: "invalid project or seat" });
  if (get) {
    const review = readReview(ctx.state, target.project, target.seat);
    return ctx.json(res, review ? 200 : 404, review ?? { error: "review snapshot not found" });
  }
  const by = auth.identity?.name ?? input.by;
  if (!by) return ctx.json(res, 400, { error: "review writer required" });
  if (input.by && input.by !== by) return ctx.json(res, 403, { error: "by must match signer" });
  const guard = ctx.crossProjectGuard(auth, "/send", { to: `${target.seat}:${target.project}`, project: target.project });
  if (!guard.ok) return ctx.json(res, guard.code, { error: guard.error });
  const result = postSnapshot ? putSnapshot(ctx, input, target) : putDecision(ctx, auth, input, target, by);
  return ctx.json(res, result.code, result.payload);
}
