import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { projectBoardCards } from '../../lib/dispatcher/board-bridge.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { fixture as admissionFixture } from './b5-fixture.mjs';
import { plan, nextAdmission } from '../../lib/dispatcher/planner.mjs';
import { pgTest as test, postgresConnection } from './pg-fixture.mjs';

async function fixture(t, evidenceSources) {
  const connection = await postgresConnection();
  const schema = `board_bridge_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  const owner = { pubkey: 'owner' };
  await durableStore.upsertIdentity('local', { ...owner, kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  let nowMs = 10_000;
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock: () => nowMs, evidenceSources });
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  const policy = createPolicy({ ...raw, version: 'board-bridge', modeByProject: { p: 'shadow', a: 'shadow', off: 'off' } });
  await service.activatePolicy('local', { expectedVersion: null, policy, reason: 'board fixture', approvalId: 'shadow' }, owner);
  const grant = overrides => service.registerBridgeGrant('local', { grantId: 'board', scope: 'org', revoked: false,
    kinds: ['card'], sources: ['board'], ...overrides }, owner);
  await grant();
  const put = (id, extra = {}) => durableStore.upsertTask('local', { id, project: 'p', title: 'Work',
    status: 'todo', difficulty: 'easy', created: 100, updated: 100, deps: [], history: [], drill: 'Inspect result', ...extra });
  const rows = async () => (await pool.query('SELECT * FROM dispatcher_cards ORDER BY card')).rows;
  const snapshot = () => service.store.locked('local', async client => (await service.readAdvice(client, { orgId: 'local', request: {} })).snapshot);
  return { pool, service, policy, grant, put, rows, snapshot, advance: () => { nowMs++; } };
}

test('tick projects ready cards under card/board grant, keeps off projects untouched and removes departures', async t => {
  const f = await fixture(t);
  await f.put(1);
  await f.put(2, { project: 'off' });
  await f.put(3, { drill: '' });
  await f.put(4, { status: 'doing' });
  await f.put(5, { project: 'a', difficulty: 'hard', kind: 'code', subsystem: 'core' });
  const { hash: _hash, ...raw } = f.policy;
  const admitPolicy = createPolicy({ ...raw, modeByProject: { ...raw.modeByProject, a: 'admit' } });
  await f.pool.query('UPDATE dispatcher_policies SET row=$1 WHERE version=$2', [admitPolicy, admitPolicy.version]);
  await f.service.tick();
  let rows = await f.rows();
  assert.deepEqual(rows.map(row => Number(row.card)), [1, 5]);
  const card = rows[0].row;
  assert.equal(card.kind, 'unknown');
  assert.equal(card.subsystem, 'unknown');
  assert.equal(card.size, 's');
  assert.equal(card.readySinceMs, 100);
  assert.equal(card.depsBasis, 'board');
  assert.equal(card.drillSpecId, `board:p#1:${createHash('sha256').update('Inspect result').digest('hex').slice(0, 16)}`);
  assert.match(card.featureRegistryHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(card.features, []);
  assert.deepEqual(card.resources, [{ repoId: 'p', kind: 'tree', key: '.', mode: 'write' }]);
  assert.equal(rows[1].row.size, 'l');
  assert.equal(rows[1].row.kind, 'code');
  assert.deepEqual(rows[1].row.resources, []);
  assert.deepEqual((await f.snapshot()).readyQueue.map(card => card.card), [1]);
  await f.put(1, { status: 'done', history: [{ from: 'todo', to: 'done', ts: 200 }] });
  await f.service.tick();
  rows = await f.rows();
  assert.deepEqual(rows.map(row => Number(row.card)), [5]);
  assert.deepEqual((await f.snapshot()).readyQueue, []);
});

test('board deps use last close time only for shadow planning and never admission', async t => {
  const f = await fixture(t);
  await f.put(1, { status: 'done', history: [{ to: 'done', ts: 200 }] });
  await f.put(2, { status: 'done', history: [{ to: 'done', ts: 300 }] });
  await f.put(3, { deps: [1, 2] });
  await f.put(4, { deps: [99] });
  await f.put(5, { deps: [3] });
  await f.service.tick();
  const snapshot = await f.snapshot();
  assert.deepEqual(snapshot.readyQueue.map(card => card.card), [3]);
  assert.equal(snapshot.readyQueue[0].readySinceMs, 300);
  assert.deepEqual(snapshot.acceptedDependencies, []);
  const input = { policy: f.policy, snapshot, cards: snapshot.readyQueue };
  const decision = plan(input);
  assert.ok(decision.waiting.every(row => !row.reasons.some(reason => reason.startsWith('dependency_pending'))));
  assert.equal(nextAdmission(input), null);
  await f.put(2, { status: 'doing' });
  await f.service.tick();
  assert.deepEqual((await f.snapshot()).readyQueue, []);
});

test('revision survives changes, deletion, reopen and service ticks without churn', async t => {
  const f = await fixture(t);
  await f.put(1, { history: [{ to: 'todo', ts: 100 }] });
  await f.service.tick();
  const first = (await f.rows())[0].row.revision;
  assert.equal(first, 1);
  await f.service.tick();
  assert.equal((await f.rows())[0].row.revision, first);
  await f.put(1, { drill: 'Inspect changed result' });
  await f.service.tick();
  const changed = (await f.rows())[0].row.revision;
  assert.ok(changed > first);
  await f.put(1, { status: 'blocked' });
  await f.service.tick();
  assert.equal((await f.rows()).length, 0);
  await f.put(1, { drill: 'Inspect changed result' });
  await f.service.tick();
  assert.ok((await f.rows())[0].row.revision > changed);
  await f.pool.query('DELETE FROM tasks WHERE id=1');
  await f.service.tick();
  assert.equal((await f.rows()).length, 0);
});

test('missing, wrong-kind, revoked and expired grants never project cards', async t => {
  const f = await fixture(t);
  await f.put(1);
  for (const overrides of [{ kinds: ['seat'] }, { sources: ['presence'] }, { revoked: true }, { expiresAtMs: 10_001 }]) {
    await f.grant(overrides);
    if (overrides.expiresAtMs) f.advance();
    await f.service.tick();
    assert.equal((await f.rows()).length, 0);
  }
  await f.pool.query('DELETE FROM dispatcher_bridge_grants');
  await f.service.tick();
  assert.equal((await f.rows()).length, 0);
  await f.grant({});
  await f.service.tick();
  assert.equal((await f.rows()).length, 1);
});

test('off projection rows and managed cards are preserved; absent registry claims stay empty', async t => {
  const f = await fixture(t);
  await f.put(1);
  await f.service.tick();
  const original = (await f.rows())[0];
  await f.pool.query("UPDATE dispatcher_cards SET project='off',row=jsonb_set(row,'{project}','\"off\"') WHERE card=1");
  const off = (await f.rows())[0];
  await f.service.store.locked('local', client => projectBoardCards(client, 'local', f.policy, { featureRegistryHash: 'unregistered' }));
  const rows = await f.rows();
  assert.deepEqual(rows.find(row => row.project === 'off'), off);
  const projected = rows.find(row => row.project === 'p');
  assert.equal(projected.row.featureRegistryHash, 'unregistered');
  assert.deepEqual(projected.row.features, []);
  await f.pool.query("UPDATE dispatcher_cards SET row=row-'depsBasis' WHERE project='p'");
  const managed = (await f.rows()).find(row => row.project === 'p');
  await f.service.tick();
  assert.deepEqual((await f.rows()).find(row => row.project === 'p'), managed);
  await assert.rejects(f.put(1, { status: 'done' }), /managed card requires dispatcher transaction/);
  assert.equal(original.row.revision, 0);
});


test('board shadow planning selects a candidate but cannot reserve an attempt, even with no deps', async t => {
  const f = await admissionFixture(t);
  const { hash: _policyHash, ...policyFields } = f.policy;
  const policy = createPolicy({ ...policyFields, modeByProject: { p: 'shadow' } });
  const { id: _id, hash: _snapshotHash, ...snapshotFields } = f.snapshot;
  const card = { ...f.snapshot.readyQueue[0], depsBasis: 'board', deps: [{ project: 'p', card: 99 }] };
  const snapshot = createSnapshot({ ...snapshotFields, readyQueue: [card] });
  const input = { policy, snapshot, cards: [card] };
  assert.equal(plan(input).assignments.filter(row => row.candidate).length, 1);
  assert.equal(nextAdmission(input), null);
  await f.change(1, authority => { authority.card.depsBasis = 'board'; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'board_projection_only' });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_attempts')).rows[0].n, 0);
});


test('a selected card-only grant does not invoke unrelated evidence sources', async t => {
  const forbidden = () => { throw new Error('card grant must not collect unrelated evidence'); };
  const f = await fixture(t, { balances: forbidden, machines: forbidden, seats: forbidden, discovery: forbidden });
  await f.put(1);
  await f.service.tick();
  assert.equal((await f.snapshot()).readyQueue[0].card, 1);
});

test('pre-lock projection discards a concurrent task edit and retries on the next tick', async t => {
  const f = await fixture(t);
  await f.put(1);
  const lock = f.service.store.locked;
  let raced = false;
  f.service.store.locked = async (...args) => {
    if (!raced) { raced = true; await f.put(1, { status: 'blocked' }); }
    return lock(...args);
  };
  await f.service.tick();
  assert.deepEqual(await f.rows(), [], 'stale todo never becomes a projected card');
  await f.service.tick();
  assert.deepEqual(await f.rows(), []);
  await f.put(1, { drill: 'Newest drill' });
  await f.service.tick();
  assert.equal((await f.rows())[0].row.drill, 'Newest drill');
});

test('unchanged ticks skip task reads; policy, dependency edits and deletion invalidate the cache', async t => {
  const f = await fixture(t);
  await f.put(1, { status: 'done', history: [{ to: 'done', ts: 123 }] });
  await f.put(2, { deps: [1] });
  let reads = 0;
  const query = f.pool.query.bind(f.pool);
  f.pool.query = (...args) => { if (/FROM tasks WHERE/.test(args[0])) reads++; return query(...args); };
  await f.service.tick();
  assert.ok(reads > 0);
  reads = 0;
  await f.service.tick();
  assert.equal(reads, 0);
  await f.put(1, { status: 'done', history: [{ to: 'done', ts: 456 }] });
  await f.service.tick();
  assert.equal((await f.rows())[0].row.readySinceMs, 456);
  const { hash: _hash, ...raw } = f.policy;
  const policy = createPolicy({ ...raw, version: 'next', modeByProject: { p: 'admit' } });
  await f.pool.query('UPDATE dispatcher_policies SET row=$1 WHERE version=$2', [policy, f.policy.version]);
  await f.service.tick();
  assert.deepEqual((await f.rows())[0].row.resources, []);
  await f.pool.query('DELETE FROM tasks WHERE id=1');
  await f.service.tick();
  assert.deepEqual(await f.rows(), []);
});

test('change token is transactional, follows org moves and catches dispatcher row changes', async t => {
  const f = await fixture(t);
  const version = async org => (await f.pool.query('SELECT revision FROM dispatcher_board_changes WHERE org_id=$1', [org])).rows[0]?.revision;
  await f.put(1);
  await f.service.tick();
  const before = await version('local');
  const client = await f.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE tasks SET title='rolled back'");
    await client.query('ROLLBACK');
  } finally { client.release(); }
  assert.equal(await version('local'), before);
  await f.pool.query("UPDATE dispatcher_cards SET row=row-'depsBasis'");
  assert.notEqual(await version('local'), before);
  await f.service.tick();
  assert.equal((await f.rows())[0].row.depsBasis, undefined, 'managed row remains untouched after cache invalidation');
  await f.pool.query('DELETE FROM dispatcher_cards');
  await f.pool.query("UPDATE tasks SET org_id='other' WHERE id=1");
  assert.ok(await version('other'));
  await f.service.tick();
  assert.deepEqual(await f.rows(), []);
});
