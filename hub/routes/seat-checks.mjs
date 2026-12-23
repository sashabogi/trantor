// #17851: the project's switch for checking finished cards. Kept next to the git policy and not in it:
// older clients read that policy strictly and would fall back to their defaults on a new field.
const KEYS_KEPT = 300;
// What one finished check adds to the project's counts. Every judged run is a round; the others say how it ended.
const ADDS = {
  "first-green": ["rounds", "firstGreen"], fixed: ["rounds", "fixed"], red: ["rounds"],
  "gave-up": ["rounds", "gaveUp"], "not-seat": ["notSeat"],
};
const PATH = /^\/projects\/([^/]+)\/checks$/;

export async function routeSeatChecks({ req, res, P, auth, ctx }) {
  const match = PATH.exec(P);
  if (!match || !["GET", "PUT", "POST"].includes(req.method)) return false;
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
  if (req.method === "POST") return count({ res, project, auth, ctx, input: await ctx.body(req) });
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

// A runner reports how a check ended. The key makes a repeated report count once.
function count({ res, project, auth, ctx, input }) {
  if (!ctx.scopeAllows(auth?.identity, project, "write")) return ctx.json(res, 403, { error: "project write permission required" });
  const key = String(input.key || "").slice(0, 200);
  if (!Object.hasOwn(ADDS, input.result) || !key) return ctx.json(res, 400, { error: "result and key required" });
  const meta = ctx.state.projectMeta[project] ?? {};
  const checks = { ...meta.checks };
  if (!checks.keys?.includes(key)) {
    checks.counts = { ...checks.counts };
    for (const name of ADDS[input.result]) checks.counts[name] = (checks.counts[name] || 0) + 1;
    checks.keys = [...(checks.keys || []), key].slice(-KEYS_KEPT);
    ctx.state.projectMeta[project] = { ...meta, checks };
    ctx.markDirty();
  }
  return ctx.json(res, 200, view(checks));
}

const NONE = { rounds: 0, firstGreen: 0, fixed: 0, gaveUp: 0, notSeat: 0 };
const view = checks => ({ on: checks?.on === true, by: checks?.by || "", at: checks?.at || 0, counts: { ...NONE, ...checks?.counts } });
