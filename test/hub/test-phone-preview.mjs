import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { createPhonePreviewRuntime } from '../../hub/routes/phone-preview.mjs';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const dir = mkdtempSync(join(root, '.agent-bus-out/phone-preview-'));
const publicPort = await freePort();
const hub = await startTestHub({ dir, env: { RELAY_AUTH: 'enforce', RELAY_ENROLL: 'invite',
  RELAY_BOOTSTRAP_TOKEN: 'phone-preview-test', RELAY_PUBLIC_PORT: String(publicPort),
  RELAY_OVERSEER_TICK_MS: '600000', RELAY_STORE: 'json' } });
let passed = 0;
function check(value, message) { assert.ok(value, message); console.log(`ok ${++passed} - ${message}`); }
try {
  const request = async (key, path, data, publicOnly = false) => {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const response = await fetch((publicOnly ? `http://127.0.0.1:${publicPort}` : hub.base) + path,
      { method, body, headers });
    return { status: response.status, data: await response.json(), cache: response.headers.get('cache-control') };
  };
  const owner = generate();
  assert.equal((await request(owner, '/enroll', { name: 'desktop', kind: 'human', token: 'phone-preview-test' })).status, 200);
  const enroll = async (name, project, role) => {
    const invite = await request(owner, '/invite', { scopes: [{ project, role }] });
    const key = generate();
    assert.equal((await request(key, '/enroll', { name, kind: 'human', token: invite.data.token })).status, 200);
    return key;
  };
  const phone = await enroll('phone', 'alpha', 'approver');
  const other = await enroll('other', 'beta', 'approver');
  const writer = await enroll('seat', 'alpha', 'write');
  const target = { project: 'alpha', id: 'app', machine: 'machine-a', seat: 'seat-a', worktree: 'checkout',
    url: 'http://localhost:3000/', port: 3000, title: 'App' };
  const register = await request(writer, '/phone/preview/target', target);
  check(register.status === 200 && register.data.target.host === 'seat', 'write-scoped seat registers target with signer identity');
  check((await request(owner, '/phone/preview/target', target)).status === 403, 'other publisher cannot overwrite target');
  const path = '/phone/preview/targets?project=alpha';
  check((await request(null, path, undefined, true)).status === 401, 'unsigned public read denied');
  check((await request(other, path, undefined, true)).status === 403, 'other-project phone denied');
  check((await request(writer, path)).status === 403, 'writer cannot use phone approver reads');
  check((await request(phone, '/phone/preview/targets')).status === 403, 'missing project cannot broaden scoped read');
  const list = await request(phone, path, undefined, true);
  check(list.status === 200 && list.data.targets.length === 1 && list.cache === 'no-store', 'public phone lists scoped targets without caching');
  check((await request(phone, '/phone/preview/target', target, true)).status === 404, 'public listener excludes publisher route');
  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=';
  const frame = { project: 'alpha', id: 'app', sequence: 1, capturedAt: Date.now(), mimeType: 'image/png', data: image };
  check((await request(owner, '/phone/preview/snapshot', frame)).status === 403, 'snapshot upload belongs to registering key');
  check((await request(writer, '/phone/preview/snapshot', frame)).status === 200, 'PNG snapshot accepted');
  check((await request(writer, '/phone/preview/snapshot', frame)).status === 409, 'replayed sequence rejected');
  const snapshotPath = '/phone/preview/snapshot?project=alpha&id=app';
  const snapshot = await request(phone, snapshotPath, undefined, true);
  check(snapshot.status === 200 && snapshot.data.data === image && !snapshot.data.snapshot.stale && snapshot.data.snapshot.ageMs < 10000, 'latest frame round trips fresh with host and time');
  check((await request(other, '/phone/preview/snapshot?project=beta&id=app', undefined, true)).status === 404, 'known target id cannot read another project');
  check((await request(writer, '/phone/preview/snapshot', { ...frame, sequence: 2, data: 'not base64' })).status === 400, 'invalid image rejected');
  check((await request(writer, '/phone/preview/snapshot', { ...frame, sequence: 2, mimeType: 'image/jpeg' })).status === 400, 'MIME mismatch rejected');
  check((await request(writer, '/phone/preview/snapshot', { ...frame, sequence: 2, capturedAt: Date.now() + 60000 })).status === 400, 'future capture rejected');
  check((await request(writer, '/phone/preview/snapshot', { ...frame, sequence: 2, data: Buffer.alloc(2 * 1024 * 1024 + 1).toString('base64') })).status === 413, 'oversized image rejected');
  assert.equal((await request(writer, '/phone/preview/snapshot', { ...frame, sequence: 2, capturedAt: Date.now() - 11000 })).status, 200);
  check((await request(phone, snapshotPath)).data.snapshot.stale, 'old capture marked stale despite recent upload');
  const file = { path: 'src/app.ts', status: 'modified', additions: 1, deletions: 1, diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1 +1 @@\n-old\n+new\n', binary: false, truncated: false };
  const changes = { project: 'alpha', machine: 'machine-a', worktree: 'checkout', sequence: 1, capturedAt: Date.now(), files: [file] };
  check((await request(owner, '/phone/changes', changes)).status === 200, 'desktop publishes changes');
  check((await request(owner, '/phone/changes', changes)).status === 409, 'changes replay rejected');
  const files = await request(phone, '/phone/changes?project=alpha', undefined, true);
  check(files.data.files[0].path === file.path && !('diff' in files.data.files[0]), 'file listing omits diff payload');
  const diff = await request(phone, '/phone/changes/diff?project=alpha&path=src%2Fapp.ts', undefined, true);
  check(diff.data.file.diff === file.diff && diff.data.host === 'desktop', 'public file diff identifies publishing host');
  check((await request(other, '/phone/changes?project=alpha', undefined, true)).status === 403, 'changes cross-project read denied');
  check((await request(owner, '/phone/changes', { ...changes, sequence: 2, files: [{ ...file, path: '../secret' }] })).status === 400, 'unsafe path rejected');
  const comment = { project: 'alpha', text: 'Simplify this?', diffComment: { path: file.path, line: 1, side: 'new', sequence: 1 } };
  check((await request(owner, '/session/prompt', { ...comment, project: '*' })).status === 400, 'comment rejects wildcard project');
  check((await request(writer, '/session/prompt', comment)).status === 403, 'comment requires approver');
  check((await request(other, '/session/prompt', comment, true)).status === 403, 'comment cannot cross projects');
  check((await request(phone, '/session/prompt', { ...comment, diffComment: { ...comment.diffComment, line: 0 } }, true)).status === 400, 'invalid comment line rejected');
  const queued = await request(phone, '/session/prompt', comment, true);
  check(queued.status === 200 && queued.data.status === 'queued', 'comment enters durable prompt queue');
  const prompts = await request(owner, '/session/prompts?project=alpha');
  const row = prompts.data.prompts.find(p => p.id === queued.data.id);
  check(row.text === 'Diff comment on src/app.ts:1 (new, changes 1):\n\nSimplify this?' && row.diffComment.path === file.path && row.kind === 'prompt', 'desktop receives compatible prompt with structured file/line context');
  check((await request(phone, '/session/prompt/claim', { id: queued.data.id, host: 'desktop' })).status === 403, 'phone cannot claim desktop delivery');
  const claim = await request(owner, '/session/prompt/claim', { id: queued.data.id, host: 'desktop' });
  check(claim.status === 200 && claim.data.prompt.diffComment.line === 1, 'desktop claims comment through existing queue');
  check((await request(owner, '/session/prompt/ack', { id: queued.data.id, host: 'desktop', outcome: 'delivered' })).status === 200, 'desktop acknowledges comment delivery');
  check((await request(phone, `/session/prompt?id=${queued.data.id}`, undefined, true)).data.status === 'delivered', 'phone sees acknowledged delivery');
  const plain = await request(phone, '/session/prompt', { project: 'alpha', text: 'Plain chat' }, true);
  check(plain.status === 200, 'ordinary prompt preserved');
  const plainRows = await request(owner, '/session/prompts?project=alpha');
  check(plainRows.data.prompts.find(p => p.id === plain.data.id).text === 'Plain chat', 'plain prompt text is unchanged');
  const jpeg = { ...frame, sequence: 3, capturedAt: Date.now(), mimeType: 'image/jpeg', data: Buffer.from([255,216,255,217]).toString('base64') };
  check((await request(writer, '/phone/preview/snapshot', jpeg)).status === 200, 'JPEG signature accepted');
  check((await request(writer, '/phone/preview/target', target)).data.target.snapshot.sequence === 3, 'heartbeat retains newest snapshot');
  check((await request(owner, '/phone/changes', { ...changes, sequence: 2, files: [] })).status === 200, 'empty changes publication accepted');
  check((await request(phone, '/phone/changes?project=alpha')).data.files.length === 0, 'empty publication clears project files');
  check((await request(phone, '/phone/changes/diff?project=alpha&path=src%2Fapp.ts')).status === 404, 'cleared file diff disappears');

  check((await request(owner, '/phone/preview/stop', { project: 'alpha', id: 'app' })).status === 403, 'other signer cannot clear target');
  check((await request(writer, '/phone/preview/stop', { project: 'alpha', id: 'app' })).status === 200, 'publisher clears stopped server');
  check((await request(phone, snapshotPath)).status === 404, 'stop removes stored snapshot');
  check((await request(writer, '/phone/preview/stop', { project: 'alpha', id: 'app' })).status === 200, 'stop retry is idempotent');
} finally {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
// A controlled clock exercises sleep and retention without leaving a server running for 30 minutes.
let clock = 1800000000000;
const runtime = createPhonePreviewRuntime({ now: () => clock });
const call = async (method, path, data) => {
  let result;
  await runtime.route({ req: { method }, res: { setHeader() {} }, P: path, q: data,
    auth: { pubkey: 'publisher', identity: { name: 'host' } },
    ctx: { body: async () => data, json: (_res, status, payload) => { result = { status, data: payload }; return true; },
      canon: p => p, scopeAllows: () => true, AUTH_MODE: 'enforce' } });
  return result;
};
const fixture = { project: 'alpha', id: 'app', machine: 'machine', worktree: 'checkout', title: 'App', url: 'http://localhost:3000', port: 3000 };
assert.equal((await call('POST', '/phone/preview/target', fixture)).status, 200);
clock += 15000;
check((await call('GET', '/phone/preview/targets', { project: 'alpha' })).data.targets[0].stale, 'host sleep expires target heartbeat at 15 seconds');
assert.equal((await call('POST', '/phone/preview/target', fixture)).status, 200);
check(!(await call('GET', '/phone/preview/targets', { project: 'alpha' })).data.targets[0].stale, 'heartbeat restores live target state');
clock += 30 * 60 * 1000;
check((await call('GET', '/phone/preview/targets', { project: 'alpha' })).data.targets.length === 0, 'inactive target expires at retention boundary');
for (let i = 0; i < 128; i++) assert.equal((await call('POST', '/phone/preview/target', { ...fixture, id: `target-${i}` })).status, 200);
check((await call('POST', '/phone/preview/target', fixture)).status === 429, 'global target count is bounded');
await call('POST', '/phone/preview/stop', { project: 'alpha', id: 'target-0' });
check((await call('POST', '/phone/preview/target', fixture)).status === 200, 'stop frees target capacity');
const view = { project: 'alpha', machine: 'machine', worktree: 'checkout', sequence: 1, capturedAt: clock, files: [] };
assert.equal((await call('POST', '/phone/changes', view)).status, 200);
clock += 30000;
check((await call('GET', '/phone/changes', { project: 'alpha' })).data.stale, 'changes become stale after publisher sleep');
clock += 30 * 60 * 1000;
check((await call('GET', '/phone/changes', { project: 'alpha' })).data.sequence === 0, 'expired changes return the empty stale shape');
for (let i = 0; i < 32; i++) assert.equal((await call('POST', '/phone/changes', { ...view, capturedAt: clock, project: `project-${i}` })).status, 200);
check((await call('POST', '/phone/changes', { ...view, capturedAt: clock })).status === 429, 'global changes view count is bounded');
console.log(`${passed} passed, 0 failed`);
