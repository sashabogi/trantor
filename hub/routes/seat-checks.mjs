// #17851: the project's switch for checking finished cards. Kept next to the git policy and not in it:
// older clients read that policy strictly and would fall back to their defaults on a new field.
const PATH = /^\/projects\/([^/]+)\/checks$/;

export async function routeSeatChecks({ req, res, P, auth, ctx }) {
  const match = PATH.exec(P);
  if (!match || !["GET", "PUT"].includes(req.method)) return false;
  let project = "";
  try { project = ctx.canon(decodeURIComponent(match[1])); } catch { /* answered below */ }
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(project) || Object.hasOwn(Object.prototype, project)) {
    return ctx.json(res, 400, { error: "invalid project" });
  }
  const { state } = ctx;
  if (req.method === "GET") {
    if (!ctx.canRead(auth, project)) return ctx.json(res, 403, { error: "project read permission required" });
    return ctx.json(res, 200, view(state.projectMeta[project]?.checks));
  }
  // Seats are enrolled to write, not to own, so this also keeps a seat from switching itself.
  if (!auth?.ok || !ctx.scopeAllows(auth.identity, project, "owner")) {
    return ctx.json(res, 403, { error: "project owner permission required" });
  }
  const { on } = await ctx.body(req);
  if (on !== true && on !== false) return ctx.json(res, 400, { error: "on must be true or false" });
  const meta = state.projectMeta[project] ?? {};
  const checks = { ...meta.checks, on, by: auth.identity.name || "", at: ctx.now() };
  state.projectMeta[project] = { ...meta, checks };
  ctx.markDirty();
  return ctx.json(res, 200, view(checks));
}

const view = checks => ({ on: checks?.on === true, by: checks?.by || "", at: checks?.at || 0 });
