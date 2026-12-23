import { z } from "zod";
import { registeredOrchestrator } from "../../lib/orchestrator-target.mjs";

const STALE_MS = 3 * 60 * 60_000;
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const commit = z.object({
  sha, subject: z.string().max(500), committedAt: z.number().int().nonnegative(),
  cards: z.array(z.number().int().positive()).max(20),
  wip: z.boolean(), docsOnly: z.boolean(), finished: z.boolean(),
});
const report = z.object({
  session: z.string().min(3).max(160), seat: z.string().min(1).max(80),
  project: z.string().min(1).max(80), branch: z.string().min(1).max(200), main: z.string().min(1).max(200),
  observedAt: z.number().int().positive(), commits: z.array(commit).max(200),
});

function sameSha(a, b) {
  return a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a));
}

function namesCommit(task, commit) {
  if (commit.cards.includes(task.id)) return true;
  return (task.log || []).some(entry => [...String(entry.text || "").matchAll(/\bverified at\s+([a-f0-9]{7,40})\b/gi)]
    .some(match => sameSha(match[1], commit.sha)));
}

function checkFailing(task, commitSha) {
  if (!task || !["doing", "failed"].includes(task.status)) return false;
  for (const entry of (task.log || []).slice().reverse()) {
    const match = /^checks (passed|failed) at ([a-f0-9]{7,40})\b/i.exec(String(entry.text || ""));
    if (match && sameSha(match[2], commitSha)) return match[1].toLowerCase() === "failed";
  }
  return false;
}

function alertStale(ctx, session, peer, current) {
  const stale = current.commits.filter(commit => commit.finished && !commit.wip && ctx.now() - commit.committedAt >= STALE_MS);
  const alerted = new Set(peer.unmerged?.alerted || []);
  const eligible = [];
  for (const commit of stale) {
    const failing = ctx.state.tasks.some(task => task.project === current.project && namesCommit(task, commit) && checkFailing(task, commit.sha));
    if (failing) { alerted.add(commit.sha); continue; }
    if (!alerted.has(commit.sha)) eligible.push(commit);
  }
  const to = registeredOrchestrator(ctx.state.peers, { project: current.project, session });
  if (to && eligible.length) {
    const work = eligible.slice(0, 8).map(commit => `${commit.sha.slice(0, 7)}${commit.cards.length ? ` (${commit.cards.map(id => `#${id}`).join(", ")})` : ""}`).join(", ");
    ctx.hubSend(to, `Finished commits on ${session} are older than 3 hours and not on main yet: ${work}. Merge or harvest them.`, current.project);
    for (const commit of eligible) alerted.add(commit.sha);
  }
  return [...alerted].slice(-500);
}

export async function routeUnmerged({ req, res, P, auth, ctx }) {
  if (P !== "/unmerged" || req.method !== "POST") return false;
  const parsed = report.safeParse(await ctx.body(req));
  if (!parsed.success) return ctx.json(res, 400, { error: "invalid unmerged report", issues: parsed.error.issues });
  const current = { ...parsed.data, project: ctx.canon(parsed.data.project) };
  const cpg = ctx.crossProjectGuard(auth, P, current);
  if (!cpg.ok) return ctx.json(res, cpg.code, { error: cpg.error });
  if (ctx.AUTH_MODE === "enforce" && auth?.identity?.kind !== "agent") {
    return ctx.json(res, 403, { error: "only a seat may report unmerged work" });
  }
  if (auth?.identity && auth.identity.name !== current.session) {
    return ctx.json(res, 403, { error: "a seat may report only its own row" });
  }
  if (ctx.AUTH_MODE === "enforce" && !ctx.scopeAllows(auth?.identity, current.project, "write")) {
    return ctx.json(res, 403, { error: "project write permission required" });
  }
  const peer = ctx.state.peers[current.session];
  if (!peer || peer.project !== current.project) return ctx.json(res, 404, { error: "register the seat before reporting" });
  const previous = peer.unmerged;
  peer.unmerged = { ...current, reportedAt: ctx.now(), alerted: alertStale(ctx, current.session, { unmerged: previous }, current) };
  ctx.markDirty();
  return ctx.json(res, 200, { ok: true, commits: current.commits.length });
}
