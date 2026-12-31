import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync, statSync, existsSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { startTestHub, freePort } from '../lib/test-hub.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';
const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.agent-bus-out');
mkdirSync(scratch, { recursive: true });
const digest = bytes => createHash('sha256').update(bytes).digest('hex');

async function transferModel({ request, writer, phone, id, dir, restart }) {
    const bytes = Buffer.alloc(20 * 1024 * 1024, 7); bytes.write('glTF'); bytes.writeUInt32LE(2, 4); bytes.writeUInt32LE(bytes.length, 8);
    const upload = { project: 'alpha', item: id, upload: 'model-upload', name: 'model.glb', type: 'model', title: 'Round one', size: bytes.length, sha256: digest(bytes) };
    const piece = offset => ({ ...upload, offset, data: bytes.subarray(offset, offset + 2 * 1024 * 1024).toString('base64') });
    assert.equal((await request(writer, '/live/file', { ...piece(0), name: '../bad' })).status, 400);
    assert.equal((await request(writer, '/live/file', { ...piece(0), size: 64 * 1024 * 1024 + 1 })).status, 413);
    assert.equal((await request(writer, '/live/file', piece(0))).status, 200);
    assert.equal((await request(writer, '/live/file', piece(0))).status, 200);
    await restart();
    assert.equal((await request(writer, '/live/file', piece(0))).status, 200);
    for (let offset = 2 * 1024 * 1024; offset < bytes.length; offset += 2 * 1024 * 1024) {
      assert.equal((await request(writer, '/live/file', piece(offset))).status, 200);
    }
    const repeated = await request(writer, '/live/file', piece(bytes.length - 2 * 1024 * 1024));
    assert.equal(repeated.status, 200);
    const item = (await request(writer, `/live/item?project=alpha&id=${id}`)).item;
    assert.equal(item.entries.length, 1);
    const entry = item.entries[0];
    const chunks = [];
    for (let offset = 0; offset < bytes.length; offset += 2 * 1024 * 1024) {
      const got = await request(phone, `/live/file?project=alpha&item=${id}&entry=${entry.id}&offset=${offset}&length=2097152`, undefined, true);
      assert.equal(got.status, 200); chunks.push(Buffer.from(got.data, 'base64'));
    }
    assert.deepEqual(Buffer.concat(chunks), bytes);
    const file = join(dir, 'live', 'alpha', id, entry.sha256);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    return { file, upload };
}

async function unfinishedBody(base, key, read) {
  const path = '/live/item', body = JSON.stringify({ project: 'alpha', title: 'Unfinished' });
  const req = httpRequest(base + path, { method: 'POST', headers: {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...signRequest(key, { method: 'POST', path, body }),
  } });
  req.on('error', () => {});
  const closed = new Promise(resolve => req.once('close', resolve));
  try {
    await new Promise(resolve => req.write('{', resolve));
    const result = await Promise.race([read(), new Promise(resolve => setTimeout(() => resolve(null), 500))]);
    assert.equal(result?.status, 200, 'an upload whose body never ends must not delay a read');
  } finally { req.destroy(); await closed; }
}

async function settingsChecks(request, dir, owner, phone, writer, restart) {
  const get = () => request(phone, '/live/settings');
  assert.deepEqual(await get(), { status: 200, enabled: true, keepDays: 30, phone: true, autoPutAway: true });
  assert.equal((await request(null, '/live/settings')).status, 401);
  assert.equal((await request(writer, '/live/settings', { enabled: false })).status, 403);
  for (const input of [{ enabled: 'false' }, { keepDays: 1 }, { keepDays: null }, { phone: 0 }, { autoPutAway: 'yes' }]) {
    assert.equal((await request(owner, '/live/settings', input)).status, 400);
    assert.deepEqual(await get(), { status: 200, enabled: true, keepDays: 30, phone: true, autoPutAway: true });
  }
  writeFileSync(join(dir, '.agent-bus/config.json'), JSON.stringify({ live: { enabled: false, phone: false, keepDays: 7 } }));
  assert.equal((await request(phone, '/live?project=alpha', undefined, true)).status, 200);
  const running = await request(writer, '/live/item', { project: 'alpha', title: 'Running' });
  const before = (await request(phone, '/live?project=alpha')).items.length;
  const off = await request(owner, '/live/settings', { enabled: false, keepDays: 7, phone: false, autoPutAway: false });
  assert.deepEqual(off, { status: 200, enabled: false, keepDays: 7, phone: false, autoPutAway: false });
  assert.equal((await request(phone, `/live/item?project=alpha&id=${running.item.id}`)).item.state, 'done');
  for (const path of ['/live?project=alpha', '/live/all', '/live/settings', `/live/item?project=alpha&id=${running.item.id}`, '/live/file?project=alpha&item=missing&entry=missing']) {
    assert.deepEqual(await request(phone, path, undefined, true), { status: 200, off: true, items: [] });
  }
  for (const path of ['/live/item', '/live/file']) {
    assert.deepEqual(await request(writer, path, { project: 'alpha', title: 'Ignored', item: 'absent' }), { status: 200, off: true });
  }
  assert.equal((await request(phone, '/live?project=alpha')).items.length, before);
  await restart();
  assert.deepEqual(await get(), { status: 200, enabled: false, keepDays: 7, phone: false, autoPutAway: false });
  assert.equal((await request(owner, '/project/delete', { project: 'alpha' })).status, 200);
  assert.deepEqual(await get(), { status: 200, enabled: false, keepDays: 7, phone: false, autoPutAway: false });
  assert.deepEqual(await request(owner, '/live/settings', { enabled: true, keepDays: 0, phone: true, autoPutAway: true }), { status: 200, enabled: true, keepDays: 0, phone: true, autoPutAway: true });
  await restart();
  assert.deepEqual(await get(), { status: 200, enabled: true, keepDays: 0, phone: true, autoPutAway: true });
}

async function exercise(store, connection = '') {
  const dir = mkdtempSync(join(scratch, 'live-'));
  const publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: store, RELAY_DATABASE_URL: connection, RELAY_ORG_ID: `live-${process.pid}`,
    RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'live-test', RELAY_PUBLIC_PORT: String(publicPort) };
  let hub;
  const boot = async () => { hub = await startTestHub({ dir, env }); };
  async function request(key, path, data, phone = false) {
    const method = data === undefined ? 'GET' : 'POST';
    const body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const response = await fetch((phone ? `http://127.0.0.1:${publicPort}` : hub.base) + path,
      { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { status: response.status, ...await response.json() };
  }
  try {
    await boot();
    const owner = generate();
    assert.equal((await request(owner, '/enroll', { name: 'owner', kind: 'human', token: 'live-test' })).status, 200);
    async function enroll(name, project, role, kind = 'agent') {
      const invite = await request(owner, '/invite', { scopes: [{ project, role }] });
      const key = generate();
      assert.equal((await request(key, '/enroll', { name, kind, token: invite.token })).status, 200);
      return key;
    }
    const writer = await enroll('maker:alpha', 'alpha', 'write');
    const sibling = await enroll('second:alpha', 'alpha', 'write');
    const other = await enroll('maker:beta', 'beta', 'write');
    const phone = await enroll('phone', 'alpha', 'read', 'human');
    const orch = await enroll('coordinator:alpha', 'alpha', 'write');
    assert.equal((await request(orch, '/register', { session: 'coordinator:alpha', project: 'alpha', kind: 'orch' })).status, 200);
    const created = await request(writer, '/live/item', { project: 'alpha', title: 'A model', kind: 'model', ignored: true });
    assert.equal(created.status, 200, JSON.stringify(created));
    const id = created.item.id;
    await unfinishedBody(hub.base, writer, () => request(phone, '/live?project=alpha'));
    const seatOwner = await enroll('old-owner:alpha', 'alpha', 'owner');
    assert.equal((await request(seatOwner, '/live/remove', { project: 'alpha', id })).status, 403);
    assert.equal(created.item.ignored, undefined);
    const path = `/live/item?project=alpha&id=${id}`;
    assert.equal((await request(orch, '/live/item', { project: 'alpha', id, step: 'Orchestrator update' })).status, 200);
    assert.equal((await request(owner, '/live/item', { project: 'alpha', id, step: 'Owner update' })).status, 200);
    assert.equal((await request(null, path)).status, 401);
    assert.equal((await request(phone, '/live/item', { project: 'alpha', id, step: 'Read only' })).status, 403);
    assert.equal((await request(sibling, '/live/item', { project: 'alpha', id, step: 'stolen' })).status, 403);
    assert.equal((await request(other, path)).status, 403);
    assert.equal((await request(phone, path, undefined, true)).item.id, id);
    assert.equal((await request(phone, '/live/item', { project: 'alpha', id, title: 'no' }, true)).status, 404);
    assert.equal((await request(writer, '/live/remove', { project: 'alpha', id })).status, 403);
    const { file, upload } = await transferModel({ request, writer, phone, id, dir, restart: async () => { await hub.stop(); await boot(); } });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    const photo = { ...upload, upload: 'photo', name: 'picture.png', type: 'image', size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64') };
    assert.equal((await request(writer, '/live/file', { ...photo, sha256: '0'.repeat(64) })).status, 400);
    assert.equal((await request(writer, '/live/file', { ...photo, upload: 'wrong-type', type: 'film' })).status, 400);
    assert.equal((await request(phone, '/live/file', photo, true)).status, 404);
    assert.equal((await request(sibling, '/live/file', photo)).status, 403);
    assert.equal((await request(writer, '/live/file', photo)).status, 200);
    assert.equal((await request(writer, '/live/file', { ...photo, upload: 'photo2' })).status, 200);
    assert.equal((await request(writer, '/live/item', { project: 'alpha', id, log: ['one'], state: 'done', savedIn: 'output/' })).status, 200);
    const listed = await request(phone, '/live?project=alpha', undefined, true);
    assert.equal(listed.items[0].log, undefined);
    assert.equal((await request(other, '/live/all')).items.length, 0);
    await hub.stop(); await boot();
    const item = (await request(writer, path)).item;
    assert.equal(item.entries.length, 3); assert.deepEqual(item.log, ['one']); assert.equal(item.state, 'done');
    await settingsChecks(request, dir, owner, phone, writer, async () => { await hub.stop(); await boot(); });
    assert.equal((await request(owner, '/project/delete', { project: 'alpha' })).status, 200);
    assert.equal((await request(owner, path)).status, 404); assert.equal(existsSync(file), false);
  } finally { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); }
}
test('Live JSON routes, rights, durable chunks, restart and project removal', { timeout: 90000 }, () => exercise('json'));
pgTest('Live Postgres routes, rights, durable chunks, restart and project removal', async () => {
  const c = await postgresConnection();
  const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
  await exercise('pg', url);
});

const { createLive, LIVE_LIMITS, liveFormat } = await import('../../hub/live.mjs');
function fixture(options = {}) {
  const dir = mkdtempSync(join(scratch, 'live-unit-'));
  const state = { peers: {}, liveItems: [], liveUploads: [] }, events = [];
  let now = 1000000;
  const setup = () => createLive({ state, dir, now: () => now, markDirty() {}, stored: async () => {}, emit: e => events.push(e), ...options });
  const live = setup();
  const make = () => live.update('alpha', { title: 'Example' }, { name: 'maker', key: 'maker-key' }).item.id;
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
  const upload = (id, upload, extra = {}) => live.upload(live.item('alpha', id), { upload, name: 'picture.png', title: '', size: png.length, sha256: digest(png), offset: 0, data: png.toString('base64'), ...extra });
  return { dir, state, events, live, make, upload, png, setup, advance: ms => { now += ms; }, configure: value => { live.setSettings(value); }, close: () => rmSync(dir, { recursive: true, force: true }) };
}
test('Live limits, first/newest preservation, metadata validation and partial expiry', () => {
  const f = fixture();
  try {
    const id = f.make(), first = f.upload(id, 'first').entry.id;
    for (let i = 0; i < 65; i++) f.upload(id, `image-${i}`);
    const row = f.live.item('alpha', id);
    // #18964: nothing is dropped; 61 and more files stay, the cap is 500 with a clear 413.
    assert.equal(row.entries.length, 66); assert.equal(row.entries[0].id, first); assert.equal(row.entries.at(-1)._upload, 'image-64');
    for (let i = 0; i < 500 - 66; i++) f.upload(id, `fill-${i}`);
    assert.equal(row.entries.length, 500);
    assert.throws(() => f.upload(id, 'over-limit'), /500 file/);
    assert.equal(row.entries.length, 500);
    assert.throws(() => f.upload(id, 'huge', { size: LIVE_LIMITS.file + 1 }), /64 MiB/);
    assert.throws(() => f.upload(id, 'large-piece', { size: LIVE_LIMITS.file, data: Buffer.alloc(LIVE_LIMITS.piece + 1).toString('base64') }), /2 MiB/);
    for (const bad of [{ place: 'x'.repeat(61) }, { step: 'x'.repeat(121) }, { costText: 'x'.repeat(61) },
      { leftText: 'x'.repeat(61) }, { note: 'x'.repeat(501) }, { savedIn: 'x'.repeat(121) }, { offers: ['a', 'b', 'c'] },
      { problem: { title: 'x', lines: Array(6).fill('a') } }, { progress: 2 }, { log: ['x'.repeat(201)] }, { log: Array(501).fill('a') }]) {
      assert.throws(() => f.live.update('alpha', { id, ...bad }, {}), /invalid|long/);
    }
    for (const name of ['../x', 'a/b', 'a\\b', '..', 'x\0y']) assert.throws(() => f.upload(id, 'path', { name }), /invalid/);
    f.live.update('alpha', { id, log: Array(500).fill('first') }, {});
    f.live.update('alpha', { id, log: ['last'], kind: 'future-kind', unknown: true }, {});
    assert.equal(row.log.length, 500); assert.equal(row.log.at(-1), 'last'); assert.equal(row.kind, 'job');
    // Round 2: a full item refuses a new upload in reserve, before a byte is sent.
    assert.throws(() => f.upload(id, 'full-partial', { size: LIVE_LIMITS.file, data: 'iQ==' }), /500 file/);
    // The project limit: 31 partial uploads of 64 MiB nearly fill the 2 GiB, the next is refused.
    const fresh = f.make();
    for (let i = 0; i < 31; i++) f.upload(fresh, `partial-${i}`, { size: LIVE_LIMITS.file, data: 'iQ==' });
    assert.throws(() => f.upload(fresh, 'over-project', { size: LIVE_LIMITS.file, data: 'iQ==' }), /2 GiB/);
    f.advance(10 * 60e3); f.live.sweep(); assert.equal(f.state.liveUploads.length, 0);
    assert.equal(f.upload(fresh, 'after-expiry', { size: LIVE_LIMITS.file, data: 'iQ==' }).offset, 1);
    assert.deepEqual(Object.keys(f.events[0]).sort(), ['id', 'project', 'rev', 'state', 'type']);
  } finally { f.close(); }
});
test('Live retention and silent sessions use a fake clock; never means never', () => {
  const f = fixture();
  try {
    const id = f.make(); f.advance(30 * 60e3); f.live.sweep();
    assert.equal(f.live.item('alpha', id).state, 'stopped');
    assert.equal(f.live.item('alpha', id).step, 'The agent stopped without saying how it ended.');
    f.configure({ keepDays: 0 }); assert.deepEqual(f.events.at(-1), { type: 'live.settings' }); f.advance(31 * 86400e3); f.live.sweep(); assert.ok(f.live.item('alpha', id));
    f.configure({ keepDays: 30 }); f.live.sweep(); assert.throws(() => f.live.item('alpha', id), /no longer/);
    const week = f.make(); f.live.update('alpha', { id: week, state: 'done' }, {});
    f.configure({ keepDays: 7 }); f.advance(7 * 86400e3); f.live.sweep(); assert.throws(() => f.live.item('alpha', week), /no longer/);
    const active = f.make(); f.advance(31 * 60e3); f.state.peers.maker = { lastSeen: 1000000 + 62 * 86400e3 };
    f.live.sweep(); assert.equal(f.live.item('alpha', active).state, 'running');
  } finally { f.close(); }
});
test('Live recovers when final rename happened before its facts were stored', () => {
  const f = fixture();
  try {
    const id = f.make();
    const common = { size: f.png.length, sha256: digest(f.png) };
    f.upload(id, 'interrupted', { ...common, data: f.png.subarray(0, 8).toString('base64') });
    const saved = structuredClone(f.state);
    f.upload(id, 'interrupted', { ...common, offset: 8, data: f.png.subarray(8).toString('base64') });
    Object.assign(f.state, saved);
    const resumed = f.setup();
    const answer = resumed.upload(resumed.item('alpha', id), { upload: 'interrupted', name: 'picture.png', title: '', ...common, offset: 8, data: f.png.subarray(8).toString('base64') });
    assert.equal(answer.complete, true); assert.equal(resumed.item('alpha', id).entries.length, 1);
  } finally { f.close(); }
});
test('Live accepts only recognized media signatures and loopback page URLs', () => {
  const f = fixture();
  try {
    const id = f.make();
    for (const url of ['https://example.com', 'file:///tmp/a', 'http://localhost.example.com', 'http://user@localhost']) {
      assert.throws(() => f.live.update('alpha', { id, kind: 'page', url }, {}), /invalid/);
    }
    assert.equal(f.live.update('alpha', { id, kind: 'page', url: 'http://127.0.0.1:3000' }, {}).item.url, 'http://127.0.0.1:3000');
    assert.equal(liveFormat(Buffer.from('<html>bad</html>')), null);
    assert.equal(liveFormat(Buffer.from('GIF89a')), null);
    const signatures = [
      [Buffer.from('ffd8ff', 'hex'), 'image/jpeg'], [Buffer.from('RIFF0000WEBP'), 'image/webp'],
      [Buffer.from('0000ftypheic'), 'image/heic'], [Buffer.from('0000ftypmp42'), 'video/mp4'],
      [Buffer.from('0000ftypqt  '), 'video/quicktime'], [Buffer.from('0000ftypM4A '), 'audio/mp4'],
      [Buffer.from('RIFF0000WAVE'), 'audio/wav'], [Buffer.from('ID3'), 'audio/mpeg'],
      [Buffer.concat([Buffer.from('1a45dfa3', 'hex'), Buffer.from('webm')]), 'video/webm'],
    ];
    for (const [bytes, mime] of signatures) assert.equal(liveFormat(bytes)?.[1], mime);
  } finally { f.close(); }
});

const { routeLive } = await import('../../hub/routes/live.mjs');
const { accessTo, decide } = await import('../../hub/access-table.mjs');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function routeFixture(f, body = async req => req.input) {
  const ctx = { live: f.live, body, canon: value => value, canRead: () => true, AUTH_MODE: 'off',
    json: (_res, status, answer) => ({ status, ...answer }) };
  return (method, P, input = {}) => routeLive({ req: { method, input }, res: {}, q: input, P, ctx });
}

test('Live reads neither sweep nor save, even while the store is stalled', async () => {
  let saves = 0, changes = 0;
  const f = fixture({ stored: () => { saves++; return new Promise(() => {}); }, markDirty: () => { changes++; } });
  try {
    const id = f.make(), call = routeFixture(f); changes = 0; f.advance(31 * 60e3);
    const answer = await Promise.race([call('GET', '/live/item', { project: 'alpha', id }), pause(100).then(() => null)]);
    assert.ok(answer, 'a GET must not wait for stored()');
    assert.equal(answer.item.state, 'running', 'reads must not run expiry');
    assert.equal(saves, 0); assert.equal(changes, 0);
  } finally { f.close(); }
});

test('an unfinished Live body does not queue reads or another project write', async () => {
  let finishBody;
  const body = new Promise(resolve => { finishBody = resolve; });
  const f = fixture(); const call = routeFixture(f, req => req.input.stalled ? body : req.input);
  const pending = call('POST', '/live/item', { stalled: true });
  try {
    await pause(0);
    const answers = await Promise.race([Promise.all([
      call('GET', '/live', { project: 'alpha' }), call('POST', '/live/item', { project: 'beta', title: 'Independent' }),
    ]), pause(100).then(() => null)]);
    assert.ok(answers, 'a request body must be read before entering a write queue');
    assert.deepEqual(answers.map(answer => answer.status), [200, 200]);
  } finally { finishBody({ project: 'alpha', title: 'Finished body' }); await pending; f.close(); }
});

test('Live serializes writes per project while another project saves', async () => {
  let finishSave, saves = 0;
  const firstSave = new Promise(resolve => { finishSave = resolve; });
  const f = fixture({ stored: () => ++saves === 1 ? firstSave : Promise.resolve() });
  const call = routeFixture(f), first = call('POST', '/live/item', { project: 'alpha', title: 'First' });
  let same;
  try {
    await pause(0);
    same = call('POST', '/live/item', { project: 'alpha', title: 'Second' });
    const other = await Promise.race([call('POST', '/live/item', { project: 'beta', title: 'Other' }), pause(100).then(() => null)]);
    assert.equal(other?.status, 200, 'one project must not hold another project queue');
    assert.equal(f.live.list('alpha').length, 1, 'same project waits until its prior write is saved');
    finishSave(); await Promise.all([first, same]); assert.equal(f.live.list('alpha').length, 2);
  } finally { finishSave(); await Promise.all([first, same]); f.close(); }
});

test('Live remove is refused by the access table for seat keys, including old owner grants', () => {
  for (const role of ['write', 'owner']) {
    const signer = { identity: { kind: 'agent' }, grants: [{ project: 'alpha', role }], home: 'alpha' };
    assert.equal(decide({ mode: 'enforce', method: 'POST', entry: accessTo('POST', '/live/remove'), signer, project: 'alpha' }).code, 403);
  }
});
