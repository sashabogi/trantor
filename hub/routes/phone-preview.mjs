import { z } from 'zod';

const MiB = 1024 * 1024;
const KEEP_MS = 30 * 60 * 1000;
const TARGET_STALE_MS = 15000;
const SNAPSHOT_STALE_MS = 10000;
const label = z.string().trim().min(1).max(240);
const idSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,120}$/);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sequence = integer.positive();
// Paths become prompt text, so control characters and traversal are rejected at the wire boundary.
const filePath = z.string().min(1).max(1024).refine(p => !p.startsWith('/') && !p.includes('\\')
  && !p.split('/').some(part => !part || part === '..' || part === '.')
  && [...p].every(c => c.charCodeAt(0) >= 32 && c.charCodeAt(0) !== 127));
const targetSchema = z.object({ id: idSchema, machine: label, seat: label.optional().default(''),
  worktree: label.optional().default(''), url: z.string().max(2048).url(),
  port: z.number().int().min(1).max(65535), title: label }).refine(t => t.seat || t.worktree);
const frameSchema = z.object({ id: idSchema, sequence, capturedAt: integer,
  mimeType: z.enum(['image/png', 'image/jpeg']), data: z.string().min(1) });
const fileSchema = z.object({ path: filePath, oldPath: filePath.optional(),
  status: z.enum(['added', 'modified', 'deleted', 'renamed', 'untracked', 'conflicted']),
  additions: integer, deletions: integer, diff: z.string(), binary: z.boolean(), truncated: z.boolean() });
const changesSchema = z.object({ machine: label, worktree: label, sequence, capturedAt: integer,
  files: z.array(fileSchema).max(1000) });
const commentSchema = z.object({ path: filePath, line: sequence, side: z.enum(['old', 'new']), sequence });
export function parseDiffComment(value) { return commentSchema.safeParse(value); }

export function createPhonePreviewRuntime({ now = Date.now } = {}) {
  const targets = new Map();
  const changes = new Map();
  const keyOf = (project, id) => JSON.stringify([project, id]);
  function prune() {
    const cutoff = now() - KEEP_MS;
    for (const [key, row] of targets) if (row.updatedAt <= cutoff) targets.delete(key);
    for (const [key, row] of changes) if (row.receivedAt <= cutoff) changes.delete(key);
  }
  function bytesUsed() {
    let size = 0;
    for (const row of targets.values()) size += row.frame?.bytes || 0;
    for (const row of changes.values()) size += row.bytes;
    return size;
  }
  const freshCapture = ts => ts >= now() - 30000 && ts <= now() + 5000;
  function snapshotView(target) {
    if (!target.frame) return null;
    const { data: _data, bytes: _bytes, ...meta } = target.frame;
    const ageMs = Math.max(0, now() - meta.capturedAt);
    return { ...meta, ageMs, stale: ageMs >= SNAPSHOT_STALE_MS || now() - target.updatedAt >= TARGET_STALE_MS };
  }
  function targetView(row) {
    const { signer: _signer, frame: _frame, ...meta } = row;
    return { ...meta, stale: now() - row.updatedAt >= TARGET_STALE_MS, snapshot: snapshotView(row) };
  }
  function changesView(row) {
    const { signer: _signer, files: _files, bytes: _bytes, ...meta } = row;
    return { ...meta, stale: now() - row.capturedAt >= 30000 };
  }
  async function route({ req, res, q, P, auth, ctx }) {
    if (!['/phone/preview/targets', '/phone/preview/target', '/phone/preview/stop',
      '/phone/preview/snapshot', '/phone/changes', '/phone/changes/diff'].includes(P)) return false;
    const { body, json, canon, scopeAllows, AUTH_MODE } = ctx;
    res.setHeader('Cache-Control', 'no-store');
    const b = req.method === 'POST' ? await body(req) : q;
    const project = canon(String(b.project || '').slice(0, 80));
    if (!project || project === '*' || project === 'all') return json(res, 400, { error: 'one explicit project required' });
    const role = req.method === 'GET' ? 'approver' : 'write';
    if (AUTH_MODE !== 'off' && !scopeAllows(auth?.identity, project, role)) return json(res, 403, { error: `${role} project scope required` });
    prune();
    const signer = auth?.pubkey || '';
    const host = String(auth?.identity?.name || '');
    const key = keyOf(project, b.id);
    const target = targets.get(key);
    if (req.method === 'GET' && P === '/phone/preview/targets') {
      return json(res, 200, { project, targets: [...targets.values()].filter(t => t.project === project).map(targetView),
        staleAfterMs: TARGET_STALE_MS, serverTime: now() });
    }
    if (req.method === 'POST' && P === '/phone/preview/target') {
      const parsed = targetSchema.safeParse(b);
      if (!parsed.success) return json(res, 400, { error: 'invalid preview target fields' });
      const url = new URL(parsed.data.url);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || (Number(url.port) || (url.protocol === 'https:' ? 443 : 80)) !== parsed.data.port) {
        return json(res, 400, { error: 'preview requires credential-free HTTP(S) URL matching port' });
      }
      if (target && target.signer !== signer) return json(res, 403, { error: 'target belongs to another publisher' });
      if (!target && targets.size >= 128) return json(res, 429, { error: 'preview target capacity reached' });
      const row = { ...parsed.data, project, host, signer, updatedAt: now(), frame: target?.frame || null };
      targets.set(key, row);
      return json(res, 200, { target: targetView(row) });
    }
    if (req.method === 'POST' && P === '/phone/preview/stop') {
      if (!idSchema.safeParse(b.id).success) return json(res, 400, { error: 'target id required' });
      if (target && target.signer !== signer) return json(res, 403, { error: 'target belongs to another publisher' });
      targets.delete(key);
      return json(res, 200, { ok: true });
    }
    if (P === '/phone/preview/snapshot') {
      if (!target) return json(res, 404, { error: 'preview target not found' });
      if (req.method === 'GET') {
        if (!target.frame) return json(res, 404, { error: 'no snapshot published' });
        return json(res, 200, { snapshot: snapshotView(target), data: target.frame.data });
      }
      if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
      if (target.signer !== signer) return json(res, 403, { error: 'target belongs to another publisher' });
      const parsed = frameSchema.safeParse(b);
      if (!parsed.success) return json(res, 400, { error: 'invalid snapshot fields' });
      const frame = parsed.data;
      if (frame.data.length > Math.ceil(2 * MiB / 3) * 4) return json(res, 413, { error: 'snapshot exceeds 2 MiB' });
      const bytes = Buffer.from(frame.data, 'base64');
      if (bytes.length > 2 * MiB) return json(res, 413, { error: 'snapshot exceeds 2 MiB' });
      const magic = frame.mimeType === 'image/png' ? Buffer.from([137,80,78,71,13,10,26,10]) : Buffer.from([255,216,255]);
      if (bytes.toString('base64') !== frame.data || !bytes.subarray(0, magic.length).equals(magic)) {
        return json(res, 400, { error: 'snapshot must contain base64 PNG/JPEG matching MIME type' });
      }
      if (!freshCapture(frame.capturedAt)) return json(res, 400, { error: 'capture time outside allowed window' });
      if (frame.sequence <= (target.frame?.sequence || 0)) return json(res, 409, { error: 'snapshot sequence must increase' });
      if (bytesUsed() - (target.frame?.bytes || 0) + frame.data.length > 64 * MiB) return json(res, 429, { error: 'preview cache capacity reached' });
      target.frame = { targetId: target.id, project, machine: target.machine, host: target.host,
        sequence: frame.sequence, capturedAt: frame.capturedAt, receivedAt: now(),
        mimeType: frame.mimeType, size: bytes.length, data: frame.data, bytes: frame.data.length };
      target.updatedAt = now();
      return json(res, 200, { snapshot: snapshotView(target) });
    }
    if (req.method === 'POST' && P === '/phone/changes') {
      const parsed = changesSchema.safeParse(b);
      if (!parsed.success) return json(res, 400, { error: 'invalid changes fields' });
      const view = parsed.data;
      const bytes = Buffer.byteLength(JSON.stringify(view));
      if (bytes > 2 * MiB || view.files.some(f => Buffer.byteLength(f.diff) > 256 * 1024)) return json(res, 413, { error: 'changes exceed payload limit' });
      if (new Set(view.files.map(f => f.path)).size !== view.files.length || view.files.some(f => f.binary && f.diff)) {
        return json(res, 400, { error: 'duplicate paths or binary diff text' });
      }
      if (!freshCapture(view.capturedAt)) return json(res, 400, { error: 'capture time outside allowed window' });
      const previous = changes.get(project);
      if (previous && previous.signer === signer && previous.machine === view.machine && previous.worktree === view.worktree
        && view.sequence <= previous.sequence) return json(res, 409, { error: 'changes sequence must increase' });
      if ((!previous && changes.size >= 32) || bytesUsed() - (previous?.bytes || 0) + bytes > 64 * MiB) return json(res, 429, { error: 'changes cache capacity reached' });
      const row = { ...view, project, signer, host, receivedAt: now(), bytes };
      changes.set(project, row);
      return json(res, 200, { ok: true, ...changesView(row) });
    }
    if (req.method === 'GET' && (P === '/phone/changes' || P === '/phone/changes/diff')) {
      const row = changes.get(project);
      if (P === '/phone/changes/diff') {
        const file = row?.files.find(f => f.path === q.path);
        if (!file) return json(res, 404, { error: 'changed file not found' });
        return json(res, 200, { ...changesView(row), file });
      }
      if (!row) return json(res, 200, { project, machine: '', worktree: '', host: '', sequence: 0,
        capturedAt: 0, receivedAt: 0, stale: true, files: [] });
      return json(res, 200, { ...changesView(row), files: row.files.map(({ diff: _diff, ...file }) => file) });
    }
    return json(res, 405, { error: 'method not allowed' });
  }
  return { route };
}
