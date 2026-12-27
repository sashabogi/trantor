import { requestFor, settleRequest } from './requests.mjs';
import { projectOrchestrator } from './project-lead.mjs';

export function parseTryBuild(text = '') {
  const match = /^(.+?)\s+(\d+(?:\.\d+){1,3})(?:\s+\((\d+)\))?$/.exec(text.trim());
  if (!match) return null;
  return { product: match[1].toLowerCase().replace(/\s+/g, ' '),
    version: match[2].split('.').map(BigInt), build: match[3] === undefined ? null : BigInt(match[3]) };
}

export function newerTryBuild(next, previous) {
  const a = parseTryBuild(next), b = parseTryBuild(previous);
  if (!a || !b || a.product !== b.product || (a.build === null) !== (b.build === null)) return false;
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const x = a.version[i] || 0n, y = b.version[i] || 0n;
    if (x !== y) return x > y;
  }
  return a.build !== null && a.build > b.build;
}

export function supersedeTries(card, ctx) {
  const ended = [];
  for (const old of ctx.state.tasks) {
    if (old.id === card.id || old.project !== card.project || old.status !== 'testing' || !old.tryIt ||
      !newerTryBuild(card.tryIt.build, old.tryIt.build)) continue;
    const request = requestFor(ctx.state, 'try', old.tryIt.id);
    const reason = `A newer build is ready to try: ${card.tryIt.build}. Ask again if this still needs a try.`;
    settleRequest(request, { state: 'withdrawn', outcome: { text: reason }, by: card.tryIt.by, at: ctx.now() });
    const copy = ctx.copyTask(old);
    delete copy.tryIt;
    copy.updated = ctx.now();
    ctx.appendTaskLog(copy, card.tryIt.by, reason);
    ctx.appendCardEvent('updated', copy, card.tryIt.by);
    ended.push(old.id);
  }
  if (!ended.length) return;
  const to = projectOrchestrator(ctx, card.project).session;
  if (to) ctx.hubSend(to, `Newer build ${card.tryIt.build} is ready. Older tries on ${ended.map(id => `#${id}`).join(', ')} ended. Ask again for anything that still needs trying.`, card.project);
  ctx.markDirty();
}
