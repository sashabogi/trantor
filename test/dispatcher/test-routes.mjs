import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startTestHub } from '../lib/test-hub.mjs';
import { dispatcherUnavailable } from '../../hub/routes/dispatcher-operations.mjs';
import { requireIdentity, storedScopeAllows } from '../../lib/dispatcher/admission.mjs';

function transactionPool({ rollbackError = null, commitError = null } = {}) {
  const calls = [];
  const releases = [];
  let connections = 0;
  const pool = { async connect() {
    const id = ++connections;
    return { async query(sql) {
      calls.push([id, sql]);
      if (sql === 'ROLLBACK' && rollbackError) throw rollbackError;
      if (sql === 'COMMIT' && commitError) throw commitError;
    }, release(error) { releases.push([id, error]); } };
  } };
  return { store: new PgStore({ pool }), calls, releases };
}

test('PgStore transaction commits each allowed isolation and returns the callback value', async () => {
  for (const isolation of ['serializable', 'repeatable read', 'read committed']) {
    const f = transactionPool();
    assert.equal(await f.store.transaction(async client => { await client.query('WORK'); return 42; }, { isolation }), 42);
    assert.deepEqual(f.calls, [[1, `BEGIN ISOLATION LEVEL ${isolation.toUpperCase()}`], [1, 'WORK'], [1, 'COMMIT']]);
    assert.deepEqual(f.releases, [[1, undefined]]);
  }
  const f = transactionPool();
  await assert.rejects(f.store.transaction(() => {}, { isolation: 'serializable; DROP TABLE tasks' }), RangeError);
  assert.deepEqual(f.calls, []);
});

test('transaction rolls back callback and commit errors without replacing the original failure', async () => {
  const original = new Error('callback failed');
  const rollbackError = new Error('connection lost');
  const f = transactionPool({ rollbackError });
  await assert.rejects(f.store.transaction(() => { throw original; }), error => error === original);
  assert.deepEqual(f.calls, [[1, 'BEGIN ISOLATION LEVEL SERIALIZABLE'], [1, 'ROLLBACK']]);
  assert.deepEqual(f.releases, [[1, rollbackError]]);
  const g = transactionPool({ commitError: original });
  await assert.rejects(g.store.transaction(() => 1), error => error === original);
  assert.equal(g.calls.at(-1)[1], 'ROLLBACK');
  assert.equal(g.releases.length, 1);
});

test('serialization and deadlock retry the whole callback on fresh clients, at most three attempts', async () => {
  for (const code of ['40001', '40P01']) {
    const f = transactionPool();
    let attempts = 0;
    const failure = Object.assign(new Error(code), { code });
    assert.equal(await f.store.transaction(() => { if (++attempts < 3) throw failure; return 'ok'; }), 'ok');
    assert.equal(attempts, 3);
    assert.equal(f.releases.length, 3);
    const g = transactionPool();
    await assert.rejects(g.store.transaction(() => { throw failure; }), error => error === failure);
    assert.equal(g.releases.length, 3);
    assert.equal(g.calls.filter(([, sql]) => sql === 'COMMIT').length, 0);
  }
});

test('dispatcher store uses the bound PgStore transaction hook', async () => {
  const f = transactionPool();
  assert.equal(await f.store.createDispatcherStore().locked('org', () => 7), 7);
  assert.equal(f.calls[0][1], 'BEGIN ISOLATION LEVEL SERIALIZABLE');
  assert.equal(f.calls.at(-1)[1], 'COMMIT');
});

pgTest('migration runner resumes a committed batch and preserves all raw telemetry', async t => {
  const connection = await postgresConnection();
  const schema = `b6_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  await pool.query(`CREATE TABLE identities(org_id text,pubkey text PRIMARY KEY);
    CREATE TABLE turns(org_id text,id text,ts bigint,row jsonb,PRIMARY KEY(org_id,id));
    INSERT INTO turns VALUES('org','one',1,'{"outcome":"completed"}'),('org','two',2,'{"outcome":"failed"}')`);
  const original = (await pool.query('SELECT id,md5(row::text) AS hash FROM turns ORDER BY id')).rows;
  const store = new PgStore({ pool });
  await assert.rejects(migrateDispatcher({ store, batchSize: 1,
    onCheckpoint: () => { throw new Error('interrupted after commit'); } }), /interrupted after commit/);
  const partial = (await pool.query('SELECT checkpoint,completed_at_ms FROM dispatcher_migrations')).rows[0];
  assert.equal(partial.checkpoint.scanned, 1);
  assert.equal(partial.completed_at_ms, null);
  assert.deepEqual(await migrateDispatcher({ store, batchSize: 1 }),
    { lastKey: { orgId: 'org', id: 'two' }, scanned: 2, complete: true });
  assert.equal((await migrateDispatcher({ store })).scanned, 2);
  assert.deepEqual((await pool.query('SELECT id,md5(row::text) AS hash FROM turns ORDER BY id')).rows, original);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM dispatcher_attempts')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM dispatcher_acceptances')).rows[0].n, 0);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM dispatcher_legacy_turns')).rows[0].n, 2);
});

pgTest('real PgStore identity scope arrays authorize only the granted project and financial owner', async t => {
  const connection = await postgresConnection();
  const schema = `b6_auth_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const store = new PgStore({ pool });
  await store.init();
  await store.upsertIdentity('local', { pubkey: 'writer', kind: 'agent', scopes: [{ project: 'p', role: 'write' }] });
  await store.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  const row = await requireIdentity(pool, 'local', { pubkey: 'writer' }, 'p');
  assert.equal(storedScopeAllows(row, 'p', ['read', 'write']), true);
  await assert.rejects(requireIdentity(pool, 'local', { pubkey: 'writer' }, 'q'), { status: 403 });
  await assert.rejects(requireIdentity(pool, 'local', { pubkey: 'writer' }, 'p', true), { status: 403 });
  await requireIdentity(pool, 'local', { pubkey: 'owner' }, 'p', true);
  await assert.rejects(requireIdentity(pool, 'local', { pubkey: 'owner' }, 'p', true, ['owner']), { status: 403 });
});

test('JSON hub retains legacy capacity and returns 503 for dispatcher interfaces', async t => {
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(`${output}b6-hub-`);
  let hub;
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  hub = await startTestHub({ dir, env: { RELAY_AUTH: 'off', RELAY_STORE: 'json', RELAY_HOST: '127.0.0.1' } });
  const capacity = await fetch(`${hub.base}/capacity`);
  assert.equal(capacity.status, 200);
  const legacy = await capacity.json();
  for (const field of ['ts', 'budgets', 'burn', 'machines', 'staleAfterMs', 'seats']) assert.ok(field in legacy);
  for (const [method, path] of [['GET', '/capacity?version=1&project=p'], ['POST', '/advise'],
    ['POST', '/dispatch'], ['POST', '/dispatcher/control'], ['POST', '/dispatch/id/acceptance']]) {
    const response = await fetch(`${hub.base}${path}`, { method });
    assert.equal(response.status, 503, path);
    assert.deepEqual(await response.json(), { schemaVersion: 1, code: 'dispatch_unavailable',
      reasons: [{ code: 'dispatch_unavailable', resource: null, retryAtMs: null }], retryable: true });
  }
});

test('auth-off is unavailable even with PG service; authenticated durable service proceeds', () => {
  let status;
  const ctx = { AUTH_MODE: 'off', dispatcher: {}, json: (_res, code) => { status = code; return true; } };
  const request = { req: { method: 'POST' }, res: {}, P: '/dispatch', q: {}, ctx };
  assert.equal(dispatcherUnavailable(request), true);
  assert.equal(status, 503);
  ctx.AUTH_MODE = 'enforce';
  assert.equal(dispatcherUnavailable(request), false);
});
