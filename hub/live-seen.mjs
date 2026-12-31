import { z } from 'zod';
import { quietSince } from './live-quiet.mjs';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const wasSeen = (row, person) => !!person && row._seen?.some(v => v.person === person && v.rev === row.rev) === true;

// People looked before this was kept. The oldest thing they saw is then the closest we know, and it hides nothing new.
function firstLook(core, person) {
  const { state, now, markDirty } = core;
  if (!person) return 0;
  if (state.liveReaders[person] === undefined) {
    const looked = state.liveItems.filter(row => row.endedAt !== null && row._seen?.some(v => v.person === person)).map(row => row.endedAt);
    state.liveReaders[person] = Math.min(now(), ...looked);
    markDirty();
  }
  return state.liveReaders[person];
}

// What was over before a person's first look counts as seen; a result added to it later does not.
export const countsAsSeen = (core, row, person) => wasSeen(row, person) ||
  (!!person && row.state !== 'running' && row.updatedAt < (core.state.liveReaders[person] ?? 0));

const DAY = 86400e3;
export function all(core, canRead, person, includeUnseen = false) {
  const { state, now } = core;
  if (includeUnseen) firstLook(core, person);
  return state.liveItems.filter(row => !row.putAway && canRead(row.project) && (row.state === 'running' || row.mark === 'waits' ||
    (row.state === 'done' && now() - row.endedAt < 3600e3) ||
    (includeUnseen && now() - row.endedAt < DAY && !countsAsSeen(core, row, person))))
    .map(row => ({ project: row.project, id: row.id, title: row.title, by: row.by, state: row.state, step: row.step, progress: row.progress,
      kind: row.kind, rev: row.rev, endedAt: row.endedAt, updatedAt: row.updatedAt,
      mark: row.mark ?? null, markAt: row.markAt ?? null, markBy: row.markBy ?? '', waitReason: row.waitReason || '',
      putAway: null, files: (row.entries || []).length,
      seen: countsAsSeen(core, row, person), quietSince: quietSince(row, now()),
      ...includeUnseen && { startedAt: row.startedAt },
      entries: row.entries.filter(e => e.type === 'image').slice(-1).map(({ _upload, _afterApproval, _afterPutAway, ...entry }) => entry),
      poster: row.entries.findLast(e => e.type === 'image')?.id || null }));
}

export function markSeen(core, project, id, person, rev) {
  const row = core.item(project, id);
  if (!person) fail(403, 'A person must look at this item.');
  if (rev !== undefined && (!Number.isSafeInteger(rev) || rev < 0)) fail(400, 'Invalid Live revision.');
  // A delayed acknowledgement must not hide a newer result that the person has not opened.
  if (rev !== undefined && rev !== row.rev) return { ok: true, seen: false };
  if (wasSeen(row, person)) return { ok: true, seen: true };
  const seen = (row._seen || []).filter(v => v.person !== person);
  if (seen.length >= 256) fail(409, 'This item has reached its reader limit.');
  firstLook(core, person);
  row._seen = [...seen, { person, rev: row.rev }];
  core.markDirty();
  core.emit({ type: 'live.updated', project, id, rev: row.rev, state: row.state });
  core.reconcileReplacement?.(row, person);
  return { ok: true, seen: true };
}

const cursorSchema = z.tuple([z.number().finite().nonnegative(), z.string().max(80), z.string().max(80)]);
const order = (a, b) => b.endedAt - a.endedAt || a.project.localeCompare(b.project) || a.id.localeCompare(b.id);
export function finished(core, canRead, person, query = {}) {
  const limit = Number(query.limit ?? 30);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) fail(400, 'Live history limit must be between 1 and 100.');
  let before;
  if (query.before) {
    try {
      if (query.before.length > 512) throw new Error();
      const [endedAt, project, id] = cursorSchema.parse(JSON.parse(Buffer.from(query.before, 'base64url').toString()));
      before = { endedAt, project, id };
    } catch { fail(400, 'Invalid Live history cursor.'); }
  }
  const rows = core.state.liveItems.filter(row => row.state !== 'running' && canRead(row.project) && (!before || order(row, before) > 0)).sort(order);
  const page = rows.slice(0, limit), last = page.at(-1);
  return { items: page.map(row => core.view(row, false, person, false)),
    nextBefore: rows.length > limit ? Buffer.from(JSON.stringify([last.endedAt, last.project, last.id])).toString('base64url') : null };
}
