/* Wire contract (#18609): signed GET /needs-you[?project=alpha] -> {needsYou:[],toTry:[],counts:{needsYou:0,toTry:0},projects:[{project,needsYou,toTry}]}.
Every row: {id,kind,project,from,ts,title,answer:{path,body},detail}; ids are stable, timestamps milliseconds. where:"mac" marks actions unavailable through the public phone door.
Kinds: question (chat), terminal, hold, proposal, ask (bus), approval, intake; toTry rows have kind try.
Intake rows group unfiled tickets by recording: project:"" (only for this kind), where:"mac", detail:{session,count,tickets}, recorder names in from and title. Tickets use the /intake view, without bodies. answer targets /intake/file with ids; the Mac supplies the destination project through its existing filing flow.
answer.body contains target fields for existing POST routes. Add answers/picks/other for question, choice for terminal, status:go|nogo for hold, status:approved|denied and note for proposal, text for ask, nothing for approval, ok and text for try.
POST /needs-you/defer {id,timeZone,undo?:false} -> {ok:true,deferredUntil:<ms|null>}; id is the try row id.
Deferral lasts until tomorrow 06:00 in the supplied IANA time zone; undo:true clears it. It is shared by identities linked to the same capturePeople person or a nameless human pairing invite's owner (otherwise the signed identity name), durable, and sends nothing to agents.
Deferred tries remain in toTry with deferredUntil but leave counts.toTry; needsYou never includes tries or verify gates.
GET requires a signed readable identity; each row is scoped to readable projects, except intake which uses the same GET /intake authorization. Intake contributes one per recording to counts.needsYou and the project:"" bucket (including badges); a project-scoped read omits it. Defer requires a signed person with approver rights to that row's project. Unknown ids 404, bad zone/body 400, insufficient rights 403.
GET uses Cache-Control:no-store. Existing event stream sends needs-you.changed with project and ts when its list changes; clients reread. Events contain no item or personal data. Refreshes coalesce at most once per second, comparing only ids, kinds, stable titles and deferral flags; countdown text and detail changes alone emit nothing.
Existing answer routes and apps remain supported. Badge-only pushes track the device's first count excluding muted projects, at most once per ten seconds, last count wins. Ordinary silent clears remain background/priority 5.
*/
import { createNeedsYouRefresh } from '../needs-you-refresh.mjs';
import { z } from 'zod';
import { needsYouView, personKey } from '../needs-you.mjs';
import { requestFor, openRequest } from '../requests.mjs';
import { nextMorning } from '../try-defer.mjs';

const deferInput = z.object({ id: z.string().min(1).max(400), timeZone: z.string().min(1).max(100).optional(), undo: z.boolean().default(false) });

async function defer({ req, res, auth, ctx }, runtime) {
  const parsed = deferInput.safeParse(await ctx.body(req));
  if (!parsed.success) return ctx.json(res, 400, { error: 'id and timeZone required' });
  const { id, timeZone, undo } = parsed.data;
  const row = runtime.view(auth.identity).toTry.find(row => row.id === id);
  if (!row) return ctx.json(res, 404, { error: 'try not found' });
  if (auth.identity.kind !== 'human' || !ctx.scopeAllows(auth.identity, row.project, 'approver')) {
    return ctx.json(res, 403, { error: 'person with approver rights required' });
  }
  let until = null;
  if (!undo) {
    if (!timeZone) return ctx.json(res, 400, { error: 'timeZone required' });
    try { until = nextMorning(ctx.now(), timeZone); }
    catch { return ctx.json(res, 400, { error: 'invalid timeZone' }); }
  }
  const request = requestFor(ctx.state, 'try', row.detail.id) || openRequest(ctx.state, {
    type: 'try', ref: row.detail.id, project: row.project, card: row.detail.card, asker: row.from,
    to: 'owner', input: row.detail, at: row.ts });
  const key = personKey(ctx.state, auth.identity);
  request.deferrals ||= {};
  if (undo) delete request.deferrals[key];
  else request.deferrals[key] = { until, timeZone };
  ctx.markDirty();
  await ctx.flush();
  runtime.refresh();
  return ctx.json(res, 200, { ok: true, deferredUntil: until });
}

export function createNeedsYouRuntime(ctx, timers) {
  const observer = createNeedsYouRefresh(ctx, timers);
  const view = (identity, project = '') => needsYouView(ctx, identity, project, ctx.now());
  async function route(args) {
    const { req, res, P, q, auth, ctx: access } = args;
    if (!['/needs-you', '/needs-you/defer'].includes(P)) return false;
    res.setHeader('Cache-Control', 'no-store');
    if (!auth?.pubkey || !auth.identity || auth.identity.revoked || auth.warning) {
      return access.json(res, 401, { error: 'signed identity required' });
    }
    if (P === '/needs-you' && req.method === 'GET') return access.json(res, 200, view(auth.identity, q.project ? access.canon(q.project) : ''));
    if (P === '/needs-you/defer' && req.method === 'POST') return defer(args, { view, refresh: observer.refresh });
    return access.json(res, 405, { error: 'method not allowed' });
  }
  return { route, view, ...observer };
}
