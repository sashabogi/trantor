import { z } from 'zod';

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
export const wasSeen = (row, person) => !!person && row._seen?.some(v => v.person === person && v.rev === row.rev) === true;

export function markSeen(core, project, id, person, rev) {
  const row = core.item(project, id);
  if (!person) fail(403, 'A person must look at this item.');
  if (rev !== undefined && (!Number.isSafeInteger(rev) || rev < 0)) fail(400, 'Invalid Live revision.');
  // A delayed acknowledgement must not hide a newer result that the person has not opened.
  if (rev !== undefined && rev !== row.rev) return { ok: true, seen: false };
  if (wasSeen(row, person)) return { ok: true, seen: true };
  const seen = (row._seen || []).filter(v => v.person !== person);
  if (seen.length >= 256) fail(409, 'This item has reached its reader limit.');
  row._seen = [...seen, { person, rev: row.rev }];
  core.markDirty();
  core.emit({ type: 'live.updated', project, id, rev: row.rev, state: row.state });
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
  return { items: page.map(row => core.view(row, false, person)),
    nextBefore: rows.length > limit ? Buffer.from(JSON.stringify([last.endedAt, last.project, last.id])).toString('base64url') : null };
}
