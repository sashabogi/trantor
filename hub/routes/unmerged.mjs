import { z } from "zod";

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

export async function routeUnmerged({ req, res, P, auth, ctx }) {
  if (P !== "/unmerged" || req.method !== "POST") return false;
  const parsed = report.safeParse(await ctx.body(req));
  if (!parsed.success) return ctx.json(res, 400, { error: "invalid unmerged report", issues: parsed.error.issues });
  const current = { ...parsed.data, project: ctx.canon(parsed.data.project) };
  const cpg = ctx.crossProjectGuard(auth, P, current);
  if (!cpg.ok) return ctx.json(res, cpg.code, { error: cpg.error });
  const signer = auth?.identity?.name;
  const own = signer === current.session;
  const leadPeer = ctx.state.peers[signer];
  const lead = !!auth?.pubkey && !auth?.warning && leadPeer?.kind === "orch" && leadPeer.project === current.project
    && ctx.callerProject(auth) === current.project;
  if (ctx.AUTH_MODE === "enforce" && auth?.identity?.kind !== "agent") {
    return ctx.json(res, 403, { error: "only a seat or the project orchestrator may report unmerged work" });
  }
  if (auth?.identity && !own && !lead) {
    return ctx.json(res, 403, { error: "a seat may report only its own row, or any row as the project orchestrator" });
  }
  if (ctx.AUTH_MODE === "enforce" && !ctx.scopeAllows(auth?.identity, current.project, "write")) {
    return ctx.json(res, 403, { error: "project write permission required" });
  }
  const peer = ctx.state.peers[current.session];
  if (!peer || peer.project !== current.project) return ctx.json(res, 404, { error: "register the seat before reporting" });
  peer.unmerged = { ...current, reportedAt: ctx.now(), alerted: peer.unmerged?.alerted || [] };
  ctx.markDirty();
  return ctx.json(res, 200, { ok: true, commits: current.commits.length });
}
