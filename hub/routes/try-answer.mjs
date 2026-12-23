// #17891: the operator tried what a card asked for and says how it went. The card log keeps the answer,
// and the project's orchestrator gets it as one message. The card itself is not moved.
import { z } from "zod";
import { assertNoSecrets } from "../../lib/scrub.mjs";
import { registeredOrchestrator } from "../../lib/orchestrator-target.mjs";
import { problem, refuse, waitsForTry } from "../card-try.mjs";
import { sendMessage } from "../send-message.mjs";

const answerShape = z.object({ ok: z.boolean(), tryId: z.string().max(80).optional(),
  text: z.string().transform(s => s.replaceAll("\0", "").trim()).pipe(z.string().max(1000)).default("") });

// The hub's person check is by route and lets an unsigned caller of a warn hub through. This one does not.
function mayAnswer({ AUTH_MODE, scopeAllows }, auth, project) {
  return AUTH_MODE === "off" || (!auth?.warning && auth?.identity?.kind === "human" && scopeAllows(auth.identity, project, "approver"));
}

async function orchestratorOf(ctx, project) {
  if (ctx.leases?.policies.has(project)) {
    const holder = await ctx.leases.view(project);
    if (holder.state === "held" && holder.session) return holder.session;
  }
  return registeredOrchestrator(ctx.state.peers, { project });
}

function messageText(card, { what, build }, { ok, text }) {
  const about = `#${card.id}, tried by the operator${build ? ` on ${build}` : ""}: ${what}`;
  if (ok) return `${about}\nIt works.${text ? ` "${text}"` : ""}\nThe card is yours to close.`;
  return `${about}\nNot right: "${text}"\nThe card is still in testing and yours to move.`;
}

const answered = (last, extra) => ({ ok: true, answer: { ok: last.ok, text: last.text, by: last.by, at: last.at },
  told: last.told, message: last.message, ...extra });

function repeated(card, { ok, text }) {
  const last = card.tryAnswer;
  if (!last) return refuse(409, "this card is not waiting to be tried");
  if (last.ok === ok && last.text === text) return { code: 200, ...answered(last, { deduped: true }) };
  return refuse(409, "this was already answered");
}

/// POST /task/try-answer { id, ok, text, tryId }. tryId is the id of the question the person saw: with it
/// a late retry can't answer a newer question. The first answer counts, the same one again changes nothing.
export async function answerTry(ctx, auth, input) {
  const { state } = ctx;
  const project = state.tasks.find(t => t.id === Number(input.id))?.project;
  if (project === undefined) return refuse(404, "no such task");
  if (!mayAnswer(ctx, auth, project)) return refuse(403, "only a person with approver rights in this project can answer");
  const parsed = answerShape.safeParse(input);
  if (!parsed.success) return refuse(400, problem(parsed.error, "answer"));
  const answer = parsed.data;
  if (!answer.ok && !answer.text) return refuse(400, "say what is not right");
  if (!assertNoSecrets(answer.text).ok) return refuse(400, "the answer holds something that looks like a key or token");
  const to = await orchestratorOf(ctx, project);

  // No waiting from here on: two taps at once are taken one after the other.
  const found = state.tasks.find(t => t.id === Number(input.id));
  if (!found) return refuse(404, "no such task");
  const asked = waitsForTry(found) ? found.tryIt : null;
  if (!asked || (answer.tryId && answer.tryId !== asked.id)) {
    if (answer.tryId && answer.tryId !== found.tryAnswer?.id) return refuse(409, "this question was replaced or withdrawn");
    return repeated(found, answer);
  }
  const by = String(auth?.identity?.name || input.by || "operator").slice(0, 120);
  let message = null;
  if (to) {
    const sent = sendMessage(ctx, auth, { from: by, to, project, kind: "delivery", text: messageText(found, asked, answer),
      key: `capture:try:${found.id}:${asked.id}` });
    // Nothing has changed yet, so the phone can show the reason and offer the same question again.
    if (sent.code !== 200) return refuse(sent.code, sent.payload.error);
    message = sent.payload.id;
  }
  const card = ctx.copyTask(found);
  delete card.tryIt;
  card.tryAnswer = { id: asked.id, ok: answer.ok, text: answer.text, by, at: ctx.now(), told: to, message };
  ctx.appendTaskLog(card, by, [answer.ok ? "It works" : "Not right", answer.text].filter(Boolean).join(": "));
  ctx.appendCardEvent("updated", card, by, null, null, { tryAnswer: { ok: answer.ok } }, auth);
  card.updated = ctx.now();
  ctx.markDirty();
  return { code: 200, ...answered(card.tryAnswer) };
}

export async function routeTryAnswer({ req, res, P, auth, ctx }) {
  if (req.method !== "POST" || P !== "/task/try-answer") return false;
  const { code, ...answer } = await answerTry(ctx, auth, await ctx.body(req));
  return ctx.json(res, code, answer);
}
