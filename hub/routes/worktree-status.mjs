import { z } from "zod";

const name = z.string().min(1).max(80).regex(/^[A-Za-z0-9_.-]+$/);
const file = z.object({
  path: z.string().min(1).max(500).refine(path => !path.includes("\0") && !path.includes("\n")),
  status: z.string().length(2),
  added: z.number().int().nonnegative().nullable(),
  removed: z.number().int().nonnegative().nullable(),
});
const snapshot = z.object({
  seat: name,
  project: name,
  machine: name,
  branch: z.string().min(1).max(200).nullable(),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  ahead: z.number().int().nonnegative().nullable(),
  fileCount: z.number().int().nonnegative(),
  files: z.array(file).max(200),
  observedAt: z.number().int().positive(),
  sequence: z.number().int().positive(),
}).refine(status => status.fileCount >= status.files.length);

const latest = new Map();

export async function routeWorktreeStatus({ req, res, q, P, auth, ctx }) {
  if (P !== "/worktree-status" || (req.method !== "GET" && req.method !== "POST")) return false;
  if (req.method === "GET") {
    const parsed = name.safeParse(q.project);
    if (!parsed.success) return ctx.json(res, 400, { error: "project required" });
    const project = ctx.canon(parsed.data);
    if (!ctx.canRead(auth, project)) return ctx.json(res, 403, { error: "forbidden" });
    const statuses = [...latest.values()]
      .filter(status => status.project === project)
      .sort((a, b) => a.seat.localeCompare(b.seat) || a.machine.localeCompare(b.machine));
    return ctx.json(res, 200, { statuses });
  }

  const parsed = snapshot.safeParse(await ctx.body(req));
  if (!parsed.success) return ctx.json(res, 400, { error: "invalid worktree status", issues: parsed.error.issues });
  const status = { ...parsed.data, project: ctx.canon(parsed.data.project) };
  if (ctx.AUTH_MODE === "enforce" && !ctx.scopeAllows(auth?.identity, status.project, "write")) {
    return ctx.json(res, 403, { error: "forbidden" });
  }
  if (auth?.identity?.kind === "agent" && auth.identity.name !== `${status.seat}:${status.project}`) {
    return ctx.json(res, 403, { error: "agent may report only its own seat" });
  }
  const key = `${status.project}\0${status.seat}\0${status.machine}`;
  const previous = latest.get(key);
  if (previous && (status.observedAt < previous.observedAt ||
    (status.observedAt === previous.observedAt && status.sequence <= previous.sequence))) {
    return ctx.json(res, 200, { ok: true, status: previous });
  }
  latest.set(key, status);
  ctx.pushEventToStreams({ ts: ctx.now(), type: "worktree-status", project: status.project, by: status.seat, status });
  return ctx.json(res, 200, { ok: true, status });
}
