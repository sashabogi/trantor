import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { createLive } from '../../hub/live.mjs';
import { routeLive } from '../../hub/routes/live.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { startTestHub, freePort } from '../lib/test-hub.mjs';

const scratch = resolve(import.meta.dirname, '../../.agent-bus-out');
mkdirSync(scratch, { recursive: true });
function fixture() {
  let time = 100 * 86400e3;
  const state = { peers: {}, identities: {}, capturePeople: [], inviteTokens: {} }, events = [];
  const dir = mkdtempSync(join(scratch, 'live-seen-unit-'));
  const options = { state, dir, markDirty() {}, stored: async () => {}, emit: e => events.push(e), now: () => time };
  const live = createLive(options);
  const add = (id, patch = {}) => live.update('alpha', { id, title: id, ...patch }, { name: 'maker', key: 'key' }).item;
  return { live, state, events, options, add, advance: ms => { time += ms; }, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test('seen is private, per person and revision; idempotent across restart and removed with the item', async t => {
  const f = fixture(); t.after(f.close);
  const row = f.add('film', { state: 'done' });
  assert.equal(f.live.list('alpha', 'alice')[0].seen, false);
  f.live.seen('alpha', 'film', 'alice');
  assert.equal(f.live.list('alpha', 'alice')[0].seen, true);
  assert.equal(f.live.list('alpha', 'bob')[0].seen, false);
  assert.equal(f.live.list('alpha', 'alice')[0]._seen, undefined);
  assert.equal(f.live.item('alpha', 'film').rev, row.rev);
  const count = f.events.length;
  f.live.seen('alpha', 'film', 'alice');
  assert.equal(f.events.length, count);
  assert.equal(createLive(f.options).list('alpha', 'alice')[0].seen, true);
  f.add('film', { note: 'New cut' });
  assert.equal(f.live.list('alpha', 'alice')[0].seen, false);
  f.live.remove('alpha', 'film'); f.add('film', { state: 'done' });
  assert.equal(f.live.list('alpha', 'alice')[0].seen, false);
});

test('all defaults to the legacy hour; the eye keeps unseen finished work for a day', t => {
  const f = fixture(); t.after(f.close);
  for (const person of ['alice', 'bob']) f.live.all(() => true, person, true);
  f.add('done', { state: 'done' }); f.add('stopped', { state: 'stopped', progress: .4 });
  f.live.seen('alpha', 'done', 'alice');
  assert.deepEqual(f.live.all(() => true, 'alice').map(i => i.id), ['done']);
  assert.equal(f.live.all(() => true, 'alice')[0].seen, true);
  assert.equal(f.live.all(() => true, 'alice')[0].startedAt, undefined);
  assert.equal(f.live.all(() => true, 'alice', true).length, 2);
  assert.equal(f.live.all(() => true, 'alice', true)[0].startedAt, 100 * 86400e3);
  f.advance(3600e3);
  assert.deepEqual(f.live.all(() => true, 'alice'), []);
  assert.deepEqual(f.live.all(() => true, 'bob'), []);
  assert.deepEqual(f.live.all(() => true, 'alice', true).map(i => i.id), ['stopped']);
  assert.equal(f.live.all(() => true, 'bob', true).length, 2);
  assert.equal(f.live.all(() => false, 'bob', true).length, 0);
  f.advance(23 * 3600e3 - 1);
  assert.equal(f.live.all(() => true, 'bob', true).length, 2);
  f.advance(1);
  assert.equal(f.live.all(() => true, 'bob', true).length, 0);
  assert.equal(f.live.list('alpha', 'bob').length, 2);
  f.add('running');
  assert.equal(f.live.all(() => true, 'bob')[0].state, 'running');
  assert.equal(f.live.all(() => true, 'bob', true)[0].state, 'running');
});

test('nobody starts with a pile: what was over before the first look counts as seen, a later result does not', t => {
  const f = fixture(); t.after(f.close);
  f.add('before', { state: 'done' }); f.add('grows', { state: 'done' }); f.add('running');
  f.advance(1000);
  assert.equal(f.live.list('alpha', 'alice').find(i => i.id === 'before').seen, false);
  assert.deepEqual(f.live.all(() => true, 'alice', true).map(i => [i.id, i.seen]), [['before', true], ['grows', true], ['running', false]]);
  assert.equal(f.live.list('alpha', 'alice').find(i => i.id === 'before').seen, true);
  f.advance(1000);
  f.add('grows', { note: 'New cut' }); f.add('running', { state: 'done' });
  f.advance(3600e3);
  assert.deepEqual(createLive(f.options).all(() => true, 'alice', true).map(i => i.id), ['grows', 'running']);
  assert.deepEqual(f.live.all(() => true, '', true).length, 3, 'a reader without a name keeps the plain list');
});

test('a person who looked before first looks were kept loses nothing that came after', t => {
  const f = fixture(); t.after(f.close);
  f.add('older', { state: 'done' }); f.advance(1000);
  f.add('looked', { state: 'done' }); f.advance(1000);
  f.add('after', { state: 'done' }); f.advance(3600e3);
  f.live.item('alpha', 'looked')._seen = [{ person: 'alice', rev: 1 }];
  assert.deepEqual(f.live.all(() => true, 'alice', true).map(i => i.id), ['after']);
});

test('GET /live/all opts in only with unseen=1 and still scopes rows and seen to the caller', async t => {
  const f = fixture(); t.after(f.close);
  f.live.all(() => true, 'identity:owner', true);
  f.add('expired', { state: 'done' }); f.advance(3600e3);
  f.add('old-done', { state: 'done' }); f.add('old-stopped', { state: 'stopped' });
  f.advance(23 * 3600e3);
  f.add('recent-done', { state: 'done' }); f.add('recent-stopped', { state: 'stopped' }); f.add('running');
  f.live.update('beta', { id: 'foreign', title: 'Foreign', state: 'done' }, { name: 'maker', key: 'key' });
  let response;
  const ctx = { live: f.live, state: f.state, canRead: (_auth, project) => project === 'alpha',
    json: (_res, status, body) => { response = { status, ...body }; } };
  const read = async q => {
    await routeLive({ req: { method: 'GET' }, res: {}, P: '/live/all', q, auth: { identity: { name: 'owner', kind: 'human', pubkey: 'mac' } }, ctx });
    assert.equal(response.status, 200);
    return response.items;
  };
  for (const q of [{}, { unseen: '' }, { unseen: '0' }, { unseen: 'true' }]) {
    assert.deepEqual((await read(q)).map(i => i.id), ['recent-done', 'running']);
  }
  assert.deepEqual((await read({ unseen: '1' })).map(i => i.id), ['old-done', 'old-stopped', 'recent-done', 'recent-stopped', 'running']);
  f.live.seen('alpha', 'old-done', 'identity:owner');
  f.live.seen('alpha', 'recent-done', 'identity:owner');
  assert.deepEqual((await read({ unseen: '1' })).map(i => i.id), ['old-stopped', 'recent-done', 'recent-stopped', 'running']);
  assert.equal((await read({}))[0].seen, true);
});

test('finished pagination is bounded, scoped and stable for equal end times', t => {
  const f = fixture(); t.after(f.close);
  for (const id of ['a', 'b', 'c']) f.add(id, { state: 'done' });
  f.add('running');
  const first = f.live.finished(() => true, 'alice', { limit: '2' });
  const next = f.live.finished(() => true, 'alice', { limit: '2', before: first.nextBefore });
  assert.equal(first.items.length, 2); assert.equal(next.items.length, 1);
  assert.equal(new Set([...first.items, ...next.items].map(i => i.id)).size, 3);
  assert.equal(next.nextBefore, null);
  assert.equal(f.live.finished(() => false, 'alice', {}).items.length, 0);
  assert.throws(() => f.live.finished(() => true, 'alice', { limit: '1000' }), /limit/i);
  assert.throws(() => f.live.finished(() => true, 'alice', { before: 'bad' }), /cursor/i);
});

test('a delayed view cannot mark a new revision seen; reader storage is bounded without forgetting earlier readers', t => {
  const f = fixture(); t.after(f.close);
  const first = f.add('film', { state: 'done' }); f.add('film', { note: 'New result' });
  assert.equal(f.live.seen('alpha', 'film', 'alice', first.rev).seen, false);
  for (let i = 0; i < 256; i++) f.live.seen('alpha', 'film', `reader-${i}`);
  assert.throws(() => f.live.seen('alpha', 'film', 'one-too-many'), /reader limit/);
  assert.equal(f.live.list('alpha', 'reader-0')[0].seen, true);
  assert.equal(f.live.item('alpha', 'film')._seen.length, 256);
});

test('route resolves paired phone to owner and never accepts a supplied person', async t => {
  const f = fixture(); t.after(f.close); f.add('film', { state: 'done' });
  const owner = { name: 'owner', kind: 'human', pubkey: 'mac' };
  const phone = { name: 'phone', kind: 'human', pubkey: 'phone' };
  f.state.identities.mac = owner;
  f.state.inviteTokens.pair = { used: true, kind: 'human', pubkey: 'phone', createdBy: 'mac' };
  let response;
  const ctx = { live: f.live, state: f.state, AUTH_MODE: 'enforce', canon: p => p, canRead: () => true,
    scopeAllows: () => true, body: async () => ({ project: 'alpha', id: 'film', person: 'someone-else' }), json: (_r, status, body) => { response = { status, ...body }; } };
  await routeLive({ req: { method: 'POST' }, res: {}, P: '/live/seen', q: {}, auth: { identity: phone }, ctx });
  assert.equal(response.status, 200);
  await routeLive({ req: { method: 'GET' }, res: {}, P: '/live', q: { project: 'alpha' }, auth: { identity: owner }, ctx });
  assert.equal(response.items[0].seen, true);
});

test('signed seen route: phone approver allowed; unsigned, agents, readers and other projects refused; persists', { timeout: 45000 }, async t => {
  const dir = mkdtempSync(join(scratch, 'live-seen-http-')), publicPort = await freePort();
  const env = { AGENT_BUS_DIR: join(dir, '.agent-bus'), RELAY_STORE: 'json', RELAY_AUTH: 'enforce', RELAY_BOOTSTRAP_TOKEN: 'live-seen-test', RELAY_PUBLIC_PORT: String(publicPort) };
  let hub = await startTestHub({ dir, env });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  async function request(key, path, data, publicRead = false) {
    const method = data === undefined ? 'GET' : 'POST', body = data === undefined ? undefined : JSON.stringify(data);
    const headers = { 'content-type': 'application/json' };
    if (key) Object.assign(headers, signRequest(key, { method, path, body }));
    const res = await fetch((publicRead ? `http://127.0.0.1:${publicPort}` : hub.base) + path, { method, body, headers, signal: AbortSignal.timeout(5000) });
    return { status: res.status, ...await res.json() };
  }
  const owner = generate();
  assert.equal((await request(owner, '/enroll', { name: 'owner', kind: 'human', token: 'live-seen-test' })).status, 200);
  async function enroll(name, role, kind = 'human', project = 'alpha') {
    const invite = await request(owner, '/invite', { name, kind, scopes: [{ project, role }] });
    const key = generate();
    assert.equal((await request(key, '/enroll', { name, kind, token: invite.token })).status, 200);
    return key;
  }
  const phone = await enroll('', 'approver'), reader = await enroll('reader', 'read');
  const agent = await enroll('maker:alpha', 'owner', 'agent'), other = await enroll('other', 'approver', 'human', 'beta');
  const created = await request(owner, '/live/item', { project: 'alpha', title: 'Film', state: 'done' });
  assert.equal(created.status, 200);
  const body = { project: 'alpha', id: created.item.id };
  for (const [key, status] of [[null, 401], [agent, 403], [reader, 403], [other, 403]]) {
    assert.equal((await request(key, '/live/seen', body)).status, status);
  }
  assert.equal((await request(phone, '/live/seen', body, true)).status, 200);
  assert.equal((await request(owner, '/live?project=alpha')).items[0].seen, true);
  assert.equal((await request(reader, '/live?project=alpha')).items[0].seen, false);
  assert.equal((await request(phone, '/live/finished?limit=1', undefined, true)).items[0].seen, true);
  const newcomer = await enroll('newcomer', 'approver');
  assert.deepEqual((await request(newcomer, '/live/all?unseen=1')).items.filter(i => !i.seen), []);
  assert.equal((await request(owner, '/live/item', { project: 'beta', title: 'Later write', state: 'done' })).status, 200);
  await hub.stop(); hub = await startTestHub({ dir, env });
  assert.equal((await request(owner, '/live?project=alpha')).items[0].seen, true);
  assert.equal((await request(newcomer, '/live?project=alpha')).items[0].seen, true, 'the first look outlives a restart');
});
