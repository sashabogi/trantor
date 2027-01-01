import { z } from 'zod';
import { isOrchestrator } from '../project-lead.mjs';
import { personKey } from '../needs-you.mjs';
const paths = new Set(['/live', '/live/all', '/live/done', '/live/tidy', '/live/tidy/undo', '/live/references', '/live/item', '/live/file', '/live/remove', '/live/settings', '/live/seen', '/live/finished', '/live/mark', '/live/put-away', '/live/bring-back', '/live/answered', '/live/answer', '/live/chat-sent', '/live/build', '/live/move-file', '/live/library']);
const input = z.object({}).passthrough();
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const reader = (ctx, auth) => auth?.identity?.kind === 'human' ? personKey(ctx.state, auth.identity) : '';

function read(P, q, auth, ctx) {
  const { live } = ctx;
  if (ctx.livePublic && !live.settings().phone) return { off: true, items: [] };
  if (P === '/live/settings') return live.settings();
  const person = reader(ctx, auth);
  if (P === '/live/all') return { items: live.all(p => ctx.canRead(auth, p), person, q.unseen === '1') };
  if (P === '/live/done') return live.done(p => ctx.canRead(auth, p), person, q);
  if (P === '/live/tidy') return live.tidyPreview(p => ctx.canRead(auth, p));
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
  if (P === '/live/tidy' || P === '/live/tidy/undo') {
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    if (ctx.AUTH_MODE !== 'off' && !human) fail(403, 'Only a person may tidy up Live.');
    const actor = { name: auth?.identity?.name || b.by || '', key: auth?.pubkey || '' };
    const canRead = p => ctx.canRead(auth, p);
    return P === '/live/tidy' ? live.tidyApply(canRead, b, actor) : live.tidyUndo(canRead, b, actor);
  }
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
    const canMark = human || (actor.key && row._key === actor.key) || ctx.scopeAllows(auth?.identity, project, 'owner') || isOrchestrator(ctx, project, actor.name);
    if (!canMark) fail(403, 'Only the maker, project orchestrator or a person may set waits or old.');
    // Changing an approved or chat-settled thing is a person's alone, except when the maker or orchestrator
    // marks it waits again on purpose and says why.
    const hasReason = z.string().trim().min(1).safeParse(b.reason).success;
    if ((row.mark === 'approved' || row.chatAnswer) && 'mark' in b && b.mark !== 'approved' && !human) {
      if (!(b.mark === 'waits' && hasReason)) fail(403, b.mark === 'waits' ? 'Say why this settled thing waits again.' : 'Only a person may change an approved thing.');
    }
    return live.mark(project, b, actor);
  }
  if (P === '/live/put-away') {
    const row = b.id || b.item ? live.lookup(project, b.id || b.item) : null;
    if (!row) fail(404, 'This Live item is no longer here.');
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    const orch = isOrchestrator(ctx, project, actor.name);
    const own = Boolean(actor.key && row._key === actor.key);
    const unasked = row.mark !== 'waits' && row.mark !== 'approved';
    if (ctx.AUTH_MODE !== 'off' && !(human || orch || (own && unasked))) {
      fail(403, 'Only a person or the project orchestrator may put this away; agents may only put away their own unasked items.');
    }
    if (ctx.AUTH_MODE !== 'off' && b.reason === 'approved' && !human && row.mark !== 'approved') {
      fail(403, 'Only a person may mark an item approved.');
    }
    return live.putAway(project, b, actor);
  }
  if (P === '/live/bring-back') {
    const row = b.id || b.item ? live.lookup(project, b.id || b.item) : null;
    if (!row) fail(404, 'This Live item is no longer here.');
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    const orch = isOrchestrator(ctx, project, actor.name);
    const own = Boolean(actor.key && row._key === actor.key);
    if (ctx.AUTH_MODE !== 'off' && !(human || orch || (own && row.putAway?.by === actor.name))) {
      fail(403, 'Only a person or the project orchestrator may bring this back.');
    }
    return live.bringBack(project, b);
  }
  if (P === '/live/answered') {
    const row = b.id || b.item ? live.lookup(project, b.id || b.item) : null;
    if (!row) fail(404, 'This Live item is no longer here.');
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    const orch = isOrchestrator(ctx, project, actor.name);
    if (ctx.AUTH_MODE !== 'off' && !(human || orch)) {
      fail(403, 'Only a person or the project orchestrator may record an answer from the chat.');
    }
    return live.answered(project, b, actor);
  }
  if (P === '/live/answer') {
    const row = b.id || b.item ? live.lookup(project, b.id || b.item) : null;
    if (!row) fail(404, 'This Live item is no longer here.');
    // Composing an answer is a person's alone, like approving.
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    if (ctx.AUTH_MODE !== 'off' && !human) fail(403, 'Only a person may answer a Live item.');
    return live.answer(project, b, { name: auth?.identity?.name || b.by || '' });
  }
  if (P === '/live/chat-sent') {
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    if (ctx.AUTH_MODE !== 'off' && !human) fail(403, 'Only a person may report a sent chat line.');
    const line = z.string().trim().min(1).max(8000).safeParse(b.text);
    if (!line.success) fail(400, 'A non-empty chat line is required.');
    const reqId = z.string().max(120).safeParse(b.requestId);
    const settled = live.settleFromChat(project, line.data, { by: actor.name || 'chat', at: Date.now(), requestId: reqId.success ? reqId.data : '' });
    return { ok: true, settled };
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
  if (P === '/live/item') {
    const human = auth?.identity?.kind === 'human' && !auth.warning;
    const mayReplaceAny = ctx.AUTH_MODE === 'off' || human || ctx.scopeAllows(auth?.identity, project, 'owner') || isOrchestrator(ctx, project, actor.name);
    if (b.replaces) {
      const prior = live.lookup(project, b.replaces);
      if (prior && !mayReplaceAny && !(actor.key && prior._key === actor.key)) {
        fail(403, 'Only the same maker, project orchestrator or owner can replace this Live item.');
      }
    }
    return live.update(project, b, { ...actor, mayReplaceAny });
  }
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
    const b = parsed.data, project = ['/live/settings', '/live/tidy', '/live/tidy/undo'].includes(P) ? '' : ctx.canon(b.project || '');
    const result = await live.serial(project, () => write(P, b, project, auth, ctx));
    return json(res, 200, result);
  } catch (error) { return json(res, error.status || 503, { error: error.status ? error.message : 'Live could not save this change. Try again.' }); }
}
