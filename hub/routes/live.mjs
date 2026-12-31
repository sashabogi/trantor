import { z } from 'zod';
import { isOrchestrator } from '../project-lead.mjs';
import { personKey } from '../needs-you.mjs';
const paths = new Set(['/live', '/live/all', '/live/references', '/live/item', '/live/file', '/live/remove', '/live/settings', '/live/seen', '/live/finished', '/live/mark', '/live/build', '/live/move-file', '/live/library']);
const input = z.object({}).passthrough();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const reader = (ctx, auth) => auth?.identity?.kind === 'human' ? personKey(ctx.state, auth.identity) : '';

function read(P, q, auth, ctx) {
  const { live } = ctx;
  if (ctx.livePublic && !live.settings().phone) return { off: true, items: [] };
  if (P === '/live/settings') return live.settings();
  const person = reader(ctx, auth);
  if (P === '/live/all') return { items: live.all(p => ctx.canRead(auth, p), person, q.unseen === '1') };
  if (P === '/live/finished') return live.finished(p => ctx.canRead(auth, p), person, q);
  const project = ctx.canon(q.project || '');
  if (!project || !ctx.canRead(auth, project)) fail(403, 'This project is not available.');
  if (P === '/live') return { items: live.list(project, person), serverTime: Date.now() };
  if (P === '/live/references') return { complete: true, items: live.list(project, person).map(row => live.view(live.item(project, row.id), true, person)) };
  if (P === '/live/library') return live.library(project, q);
  const row = live.item(project, q.id || q.item);
  if (P === '/live/item') return { item: live.view(row, true, person) };
  if (P === '/live/file') return live.read(row, q);
  fail(404, 'Not found.');
}

function write(P, b, project, auth, ctx) {
  const { live } = ctx;
  if (P === '/live/settings') return live.setSettings(b);
  if (['/live/item', '/live/file'].includes(P) && !live.settings().enabled) return { off: true };
  if (!project || !ctx.canRead(auth, project)) fail(403, 'This project is not available.');
  if (P === '/live/seen') {
    if (auth?.identity?.kind !== 'human' || auth.warning || !ctx.scopeAllows(auth.identity, project, 'approver')) fail(403, 'A person with approver rights must look at this item.');
    return live.seen(project, b.id, reader(ctx, auth), b.rev);
  }
  const actor = { name: auth?.identity?.name || b.by || '', key: auth?.pubkey || '' };
  if (P === '/live/mark') {
    const row = b.id || b.item ? live.lookup(project, b.id || b.item) : null;
    if (!row) fail(404, 'This Live item is no longer here.');
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    // "Looks good" and the choice of the current version are a person's alone: never an agent,
    // an orchestrator neither. waits and old belong to the maker, the orchestrator or a person.
    if ((b.mark === 'approved' || ('current' in b && b.current !== undefined)) && !human) fail(403, 'Only a person may approve or choose the current version.');
    // Clearing or replacing "approved" is a person's alone — never the maker, an orchestrator
    // nor any agent; the one exception stays the new version that sets waits, inside the hub.
    if (row.mark === 'approved' && 'mark' in b && b.mark !== 'approved' && !human)
      fail(403, 'Only a person may change an approved thing.');
    if (!(human || (actor.key && row._key === actor.key) || ctx.scopeAllows(auth?.identity, project, 'owner') || isOrchestrator(ctx, project, actor.name))) {
      fail(403, 'Only the maker, project orchestrator or a person may set waits or old.');
    }
    return live.mark(project, b, actor);
  }
  if (P === '/live/build') return live.build(project, b, actor);
  if (P === '/live/move-file') {
    const mayChange = row => (actor.key && row._key === actor.key) || ctx.scopeAllows(auth?.identity, project, 'owner') || isOrchestrator(ctx, project, actor.name);
    return live.moveFile(project, b, actor, mayChange);
  }
  const row = P === '/live/item' ? live.lookup(project, b.id) : b.id || b.item ? live.item(project, b.id || b.item) : null;
  if (ctx.AUTH_MODE !== 'off' && row && P !== '/live/remove' && !(actor.key && row._key === actor.key) &&
    !ctx.scopeAllows(auth?.identity, project, 'owner') && !isOrchestrator(ctx, project, actor.name)) {
    fail(403, 'Only the maker, project orchestrator or owner can change this item.');
  }
  if (P === '/live/item') return live.update(project, b, actor);
  if (P === '/live/file' && row) return live.upload(row, b, actor);
  if (P === '/live/remove' && row) {
    live.remove(project, row.id); return { ok: true };
  }
  fail(400, 'An item is required.');
}

export async function routeLive({ req, res, q, P, auth, ctx }) {
  if (!paths.has(P)) return false;
  const { live, json } = ctx;
  try {
    if (req.method === 'GET') return json(res, 200, read(P, q, auth, ctx));
    if (req.method !== 'POST') fail(404, 'Not found.');
    // The hub caps the raw body before authenticating; parse it before taking a project queue too.
    const raw = await ctx.body(req);
    if (req._bodyTooLarge) fail(413, 'This Live request is too large.');
    const parsed = input.safeParse(raw);
    if (!parsed.success) fail(400, 'Some Live fields are invalid.');
    const b = parsed.data, project = P === '/live/settings' ? '' : ctx.canon(b.project || '');
    const result = await live.serial(project, () => write(P, b, project, auth, ctx));
    return json(res, 200, result);
  } catch (error) { return json(res, error.status || 503, { error: error.status ? error.message : 'Live could not save this change. Try again.' }); }
}
