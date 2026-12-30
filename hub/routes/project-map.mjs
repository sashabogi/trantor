// The hub's copy of the project map: the Mac app and later the phone read it here, so the
// map made on the machine that has the project is visible everywhere. One map per project,
// size-limited, access exactly as for the board of that project.
import { z } from "zod";

const projectName = z.string().min(1).max(120).regex(/^[A-Za-z0-9_.-]+$/);
const MAX_MAP_BYTES = 2 * 1024 * 1024;



const mapSchema = z.object({
  schema: z.literal("trantor/project-map@1"),
  project: projectName,
  madeAt: z.string().max(80),
  commit: z.string().max(80),
  summary: z.string().max(4000),
  stats: z.object({ files: z.number().int().nonnegative().nullable(), lines: z.number().int().nonnegative().nullable(), routes: z.number().int().nonnegative().nullable() }).nullable(),
  parts: z.array(z.object({ id: z.string().min(1).max(120), name: z.string().min(1).max(200), kind: z.enum(["app", "server", "library", "tool", "data", "outside"]), summary: z.string().max(2000), short: z.string().max(70).optional(), files: z.number().int().nonnegative().nullable(), lines: z.number().int().nonnegative().nullable(), languages: z.array(z.object({ name: z.string().max(40), share: z.number() })), parent: z.string().max(120).nullable(), changed: z.number().int().nonnegative() })),
  files: z.array(z.object({ path: z.string().min(1).max(500), part: z.string().max(120), name: z.string().max(200), summary: z.string().max(2000), short: z.string().max(70).optional() })),
  links: z.array(z.object({ from: z.string().max(120), to: z.string().max(160), kind: z.enum(["uses", "calls", "stores"]), count: z.number().int().nonnegative(), examples: z.array(z.object({ from: z.string().max(500), to: z.string().max(500), line: z.number().int().positive() })) })),
  flows: z.array(z.object({ id: z.string().max(120), title: z.string().max(200), steps: z.array(z.object({ from: z.string().max(160), to: z.string().max(160), text: z.string().max(2000) })) })),
  recent: z.array(z.object({ title: z.string().max(300), text: z.string().max(2000), at: z.string().max(80), commits: z.array(z.string().max(80)), files: z.array(z.string().max(500)) })),
  missing: z.array(z.object({ part: z.string().max(120).nullable(), why: z.string().max(2000) })),
}).passthrough();

export async function routeProjectMap({ req, res, q, P, auth, ctx }) {
  if (P !== "/project-map") return false;
  if (req.method === "GET") {
    const parsed = projectName.safeParse(q.project);
    if (!parsed.success) return ctx.json(res, 400, { error: "project required" });
    const project = ctx.canon(parsed.data);
    if (!ctx.canRead(auth, project)) return ctx.json(res, 403, { error: "forbidden" });
    const map = ctx.state.projectMeta[project]?.projectMap;
    if (!map) return ctx.json(res, 404, { error: "no map for this project" });
    return ctx.json(res, 200, { map });
  }
  if (req.method === "POST") {
    const raw = await ctx.body(req, MAX_MAP_BYTES);
    if (raw == null || JSON.stringify(raw).length > MAX_MAP_BYTES) {
      return ctx.json(res, 413, { error: `map over the ${MAX_MAP_BYTES} byte limit` });
    }
    const parsed = mapSchema.safeParse(raw);
    if (!parsed.success) return ctx.json(res, 400, { error: "invalid project map", issues: parsed.error.issues.slice(0, 5) });
    const project = ctx.canon(parsed.data.project);
    if (ctx.AUTH_MODE === "enforce" && !ctx.scopeAllows(auth?.identity, project, "write")) {
      return ctx.json(res, 403, { error: "forbidden" });
    }
    const meta = ctx.state.projectMeta[project] || {};
    ctx.state.projectMeta = { ...ctx.state.projectMeta, [project]: { ...meta, projectMap: parsed.data } };
    ctx.markDirty();
    try { await ctx.stored(); }
    catch { return ctx.json(res, 503, { error: "The hub has not saved the map yet. Try again." }); }
    ctx.pushEventToStreams?.({ ts: ctx.now(), type: "project-map", project, by: auth?.identity?.name || "" });
    return ctx.json(res, 200, { ok: true, project });
  }
  return ctx.json(res, 405, { error: "method not allowed" });
}
