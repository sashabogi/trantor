import { z } from "zod";
import { gitPolicy, gitPolicyUpdate, refreshLocalGitPolicy } from "../../lib/git-guard.mjs";

const projectName = z.string().min(1).max(80).regex(/^[A-Za-z0-9_.-]+$/)
  .refine(s => !["__proto__", "constructor", "prototype"].includes(s));

export async function routeGitPolicy({ req, res, P, auth, ctx }) {
  const match = /^\/projects\/([^/]+)\/git-policy$/.exec(P);
  if (!match || !["GET", "PUT"].includes(req.method)) return false;
  let decoded;
  try { decoded = decodeURIComponent(match[1]); }
  catch { return ctx.json(res, 400, { error: "invalid project" }); }
  const parsedProject = projectName.safeParse(ctx.canon(decoded));
  if (!parsedProject.success) return ctx.json(res, 400, { error: "invalid project" });
  const project = parsedProject.data;
  const role = req.method === "PUT" ? "owner" : "read";
  if (!auth?.ok || !ctx.scopeAllows(auth.identity, project, role)) {
    return ctx.json(res, 403, { error: `project ${role} permission required` });
  }
  if (req.method === "GET") {
    const policy = gitPolicy(ctx.state.projectMeta[project]?.gitPolicy);
    refreshLocalGitPolicy(project, policy);
    return ctx.json(res, 200, policy);
  }
  const input = gitPolicyUpdate.safeParse(await ctx.body(req));
  if (!input.success) return ctx.json(res, 400, { error: "invalid git policy", issues: input.error.issues });
  const meta = ctx.state.projectMeta[project] ?? {};
  const previous = gitPolicy(meta.gitPolicy);
  if (input.data.revision !== previous.revision) return ctx.json(res, 409, { error: "stale git policy", policy: previous });
  const next = { ...input.data, revision: previous.revision + 1, updatedBy: auth.identity.pubkey, updatedAtMs: Date.now() };
  refreshLocalGitPolicy(project, gitPolicy(next));
  ctx.state.projectMeta[project] = { ...meta, gitPolicy: next };
  ctx.markDirty();
  return ctx.json(res, 200, gitPolicy(next));
}
