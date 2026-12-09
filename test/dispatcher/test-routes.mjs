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
import { dispatcherUnavailable, routeDispatcherOperations } from '../../hub/routes/dispatcher-operations.mjs';
import { requireIdentity, storedScopeAllows } from '../../lib/dispatcher/admission.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { DEFAULT_POLICY, createPolicy } from '../../lib/dispatcher/policy.mjs';
import { canonicalHash, projectSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { fixture } from './b5-fixture.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { routeDispatcher } from '../../hub/routes/dispatcher.mjs';
import { FIRST_WAVE_DRILLS, rolloutPolicyHash } from '../../lib/dispatcher/rollout.mjs';

async function integrationDatabase(t, clock = Date.now) {
  const connection = await postgresConnection();
  const schema = `b6_runtime_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: 'writer', kind: 'agent', scopes: [{ project: 'p', role: 'write' }] });
  await durableStore.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock });
  return { pool, durableStore, service, connection, schema };
}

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

pgTest('PG authority registration is owner-only, revisioned, and missing sources remain unknown', async t => {
  let nowMs = 4000000000;
  const f = await integrationDatabase(t, () => nowMs);
  const { hash: _hash, ...rawPolicy } = DEFAULT_POLICY;
  const policy = createPolicy({ ...rawPolicy, version: 'shadow-1', createdAtMs: nowMs, modeByProject: { p: 'shadow' } });
  const activate = { expectedVersion: null, policy, reason: 'shadow test', approvalId: 'shadow-only' };
  await assert.rejects(f.service.activatePolicy('local', activate, { pubkey: 'writer' }), { status: 403 });
  await f.service.activatePolicy('local', activate, { pubkey: 'owner' });
  const envelope = await f.service.capacity('local', { project: 'p' }, { pubkey: 'writer' });
  assert.deepEqual(envelope.snapshot.accounts, []);
  assert.ok(envelope.degraded.includes('account_unknown'));
  assert.equal(envelope.snapshotHash, envelope.projectionHash);
  const record = { id: 'account', provider: 'provider', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [] };
  const input = { kind: 'account', id: 'account', expectedRevision: 0, source: 'balances', sourceRef: 'collector:receipt:1',
    observedAtMs: nowMs, expiresAtMs: nowMs + 1000, record };
  await assert.rejects(f.service.registerEvidence('local', input, { pubkey: 'writer' }), { status: 403 });
  assert.deepEqual(await f.service.registerEvidence('local', input, { pubkey: 'owner' }), { id: 'account', revision: 1 });
  await assert.rejects(f.service.registerEvidence('local', input, { pubkey: 'owner' }), { code: 'evidence_stale' });
  assert.equal((await f.service.capacity('local', { project: 'p' }, { pubkey: 'writer' })).snapshot.accounts.length, 1);
  nowMs += 1001;
  assert.deepEqual((await f.service.capacity('local', { project: 'p' }, { pubkey: 'writer' })).snapshot.accounts, []);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_evidence')).rows[0].n, 1);
  await assert.rejects(f.service.capacity('local', { project: 'private' }, { pubkey: 'writer' }), { status: 403 });
  const admitPolicy = createPolicy({ ...rawPolicy, version: 'admit-1', createdAtMs: nowMs, modeByProject: { p: 'admit' } });
  await assert.rejects(f.service.activatePolicy('local', { ...activate, expectedVersion: policy.version, policy: admitPolicy }, { pubkey: 'owner' }), { code: 'promotion_unknown' });
});

pgTest('managed card updates commit before returning, race by revision, and fence stale PG projections', async t => {
  const f = await integrationDatabase(t);
  const upstream = await fixture(t);
  const card = { ...upstream.snapshot.readyQueue[0], revision: 0, readySinceMs: null };
  await f.durableStore.upsertTask('local', { id: card.card, project: 'p', title: 'managed', status: 'todo',
    assignee: 'writer', difficulty: card.difficulty, deps: [], drill: card.drill });
  await f.service.registerCard('local', { card, expectedRevision: null }, { pubkey: 'writer' });
  const input = { id: card.card, expectedRevision: 0, drill: 'Updated drill' };
  const results = await Promise.allSettled([f.service.mutateCard('local', input, { pubkey: 'writer' }),
    f.service.mutateCard('local', { ...input, drill: 'Other drill' }, { pubkey: 'writer' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'card_stale');
  const stored = (await f.durableStore.readTasks('local', { project: 'p' }))[0];
  assert.equal(stored.dispatcherRevision, 1);
  await assert.rejects(f.pool.query("UPDATE tasks SET status='done' WHERE org_id='local' AND id=1"), { code: '40001' });
  await assert.rejects(f.service.mutateCard('local', { id: 1, expectedRevision: 1, status: 'done' }, { pubkey: 'writer' }), { code: 'acceptance_required' });
  assert.equal((await f.durableStore.readTasks('local', { project: 'p' }))[0].status, 'todo');
});

pgTest('capacity and decision projections hide other project cards and seat identities', async t => {
  const upstream = await fixture(t, { count: 2, projects: ['p', 'q'] });
  const envelope = projectSnapshot(upstream.snapshot, ['p']);
  const encoded = JSON.stringify(envelope);
  assert.ok(!encoded.includes('file-1'));
  assert.ok(!encoded.includes('seat-1'));
  assert.ok(!encoded.includes('"project":"q"'));
  assert.equal(envelope.snapshot.readyQueue.length, 1);
  const expectedHash = canonicalHash({ schemaVersion: 1, projectionVersion: 1, snapshotId: upstream.snapshot.id,
    asOfMs: upstream.snapshot.asOfMs, policyVersion: upstream.snapshot.policyVersion,
    plannerVersion: upstream.snapshot.plannerVersion, visibility: envelope.visibility, payload: envelope.snapshot });
  assert.equal(envelope.projectionHash, expectedHash);
});

pgTest('real signed PG hub serves scoped capacity and rejects unrelated mutations', async t => {
  const f = await integrationDatabase(t);
  const owner = generate();
  const writer = generate();
  await f.durableStore.upsertIdentity('local', { ...owner, name: 'operator', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await f.durableStore.upsertIdentity('local', { ...writer, name: 'worker:p', kind: 'agent', scopes: [{ project: 'p', role: 'write' }] });
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  const dir = mkdtempSync(`${output}b6-signed-hub-`);
  let hub;
  t.after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });
  const url = new URL(f.connection.connectionString || 'postgresql://trantor@localhost/postgres');
  if (f.connection.host) url.searchParams.set('host', f.connection.host);
  if (f.connection.port) url.port = String(f.connection.port);
  url.searchParams.set('options', `-c search_path=${f.schema}`);
  hub = await startTestHub({ dir, env: { RELAY_AUTH: 'enforce', RELAY_STORE: 'pg', RELAY_HOST: '127.0.0.1',
    RELAY_DATABASE_URL: url.toString(), RELAY_ORG_ID: 'local' } });
  const call = async (identity, method, path, input) => {
    const body = input === undefined ? '' : JSON.stringify(input);
    const options = { method, headers: { 'content-type': 'application/json', ...signRequest(identity, { method, path, body }) } };
    if (method === 'POST') options.body = body;
    const response = await fetch(hub.base + path, options);
    return { status: response.status, body: await response.json() };
  };
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  const policy = createPolicy({ ...raw, version: 'live-shadow', modeByProject: { p: 'shadow' } });
  assert.equal((await call(owner, 'POST', '/dispatcher/policy/activate', { expectedVersion: null, policy,
    reason: 'live PG test', approvalId: 'shadow' })).status, 200);
  const capacity = await call(writer, 'GET', '/capacity?version=1&project=p');
  assert.equal(capacity.status, 200);
  assert.equal(capacity.body.hashKind, 'projection');
  assert.equal((await call(writer, 'GET', '/capacity?version=1&project=private')).status, 403);
  assert.equal((await call(writer, 'POST', '/dispatch', { schemaVersion: 1, project: 'private', decisionId: 'unknown',
    card: 1, cardRevision: 1, idempotencyKey: 'forbidden', expectedPolicyVersion: policy.version })).status, 403);
  assert.equal((await call(writer, 'POST', '/dispatcher/control', { project: 'p', enabled: true, reason: 'not owner' })).status, 403);
  assert.equal((await call(writer, 'POST', '/advise', { schemaVersion: 1, project: 'p', cards: [] })).status, 200);
});

pgTest('registered PG authority composes a snapshot and admits exactly once with bounded holds', async t => {
  const upstream = await fixture(t);
  const { hash: _policyHash, ...rawPolicy } = upstream.policy;
  upstream.policy = createPolicy({ ...rawPolicy, modeByProject: { p: 'admit' } });
  const f = await integrationDatabase(t, upstream.clock);
  const service = createDispatcherOperations({ durableStore: f.durableStore, orgId: 'local', clock: upstream.clock,
    adapters: new Map([['host', {}]]) });
  const register = (kind, id, record, source) => service.registerEvidence('local', { kind, id, record, source,
    expectedRevision: 0, observedAtMs: upstream.clock(), expiresAtMs: upstream.clock() + 60000,
    sourceRef: `fixture:${kind}:${id}` }, { pubkey: 'owner' });
  const day = 86400_000;
  const startedAtMs = upstream.clock() - 7 * day;
  for (let tick = 0; tick < 5; tick++) {
    await service.store.audit(f.pool, 'local', { action: 'rollout-shadow', id: `fixture-tick-${tick}`,
      project: 'p', atMs: startedAtMs + tick * day, policyFingerprint: rolloutPolicyHash(upstream.policy),
      comparisons: Array.from({ length: 4 }, (_, i) => ({ project: 'p', card: tick * 4 + i + 1, category: 'agreement' })) });
  }
  const owner = { pubkey: 'owner' };
  const baseline = await service.freezeBaseline('local', { project: 'p', fromMs: startedAtMs, throughMs: upstream.clock() }, owner);
  const cohort = await service.freezeRollout('local', { project: 'p' }, owner);
  const testedSha = 'a'.repeat(40);
  const drills = [];
  for (const id of FIRST_WAVE_DRILLS) {
    const receipt = await service.recordDrill('local', { drill: id, result: 'pass', testedSha,
      evidenceRef: `fixture:${id}`, reason: 'route fixture' }, owner);
    drills.push({ id, result: 'pass', evidenceRef: receipt.evidenceRef });
  }
  await register('promotion', 'approval', { policyHash: upstream.policy.hash, result: 'pass', approvalId: 'approval', drills,
    rollout: { cohortId: cohort.id, baselineId: baseline.id, testedSha, checks: {
      crewMatrix: 'fixture:matrix', healthyCanaries: 'fixture:canaries', accountMappings: 'fixture:accounts',
      spendReconciliation: 'fixture:spend' } } }, 'owner');
  await service.activatePolicy('local', { expectedVersion: null, policy: upstream.policy, reason: 'fixture promotion', approvalId: 'approval' }, { pubkey: 'owner' });
  for (const account of upstream.snapshot.accounts) await register('account', account.id, account, 'balances');
  for (const machine of upstream.snapshot.machines) await register('machine', machine.id, machine, 'machine-beat');
  for (const seat of upstream.snapshot.seats) await register('seat', seat.id, seat, 'machine-beat');
  await register('model', 'model', upstream.snapshot.models[0], 'machine-beat');
  for (const schedule of upstream.snapshot.projectScheduling) await register('projectSchedule', schedule.project, schedule, 'owner');
  const authority = await upstream.readAuthority(upstream.pool, { request: { card: 1 } });
  for (const ledger of authority.windowLedgers) await register('ledger', ledger.windowId, ledger, 'balances');
  const card = { ...authority.card, revision: 0, readySinceMs: null };
  await f.durableStore.upsertTask('local', { id: 1, project: 'p', title: 'admit', status: 'todo', difficulty: card.difficulty, deps: [], drill: card.drill });
  await service.registerCard('local', { card, expectedRevision: null }, { pubkey: 'writer' });
  await f.pool.query(`INSERT INTO dispatcher_account_bindings VALUES('local','seat-0',1,'account',false,'{"bindingRevision":"r1","history":[]}')`);
  await f.pool.query('UPDATE dispatcher_scheduling SET revision=1,row=$1', [upstream.snapshot.schedulingCounters]);
  const pinned = await service.store.locked('local', client => service.readAdvice(client, { orgId: 'local', request: {} }));
  const auth = { ok: true, pubkey: 'writer', identity: { scopes: [{ project: 'p', role: 'write' }] } };
  const call = input => routeDispatcher({ req: { method: 'POST' }, res: { setHeader() {} }, P: '/advise', q: {}, auth,
    ctx: { AUTH_MODE: 'enforce', dispatcher: service, body: async () => input, json: (_res, status, body) => ({ status, body }) } });
  const advice = await call({ schemaVersion: 1, project: 'p', snapshotId: pinned.snapshot.id, cards: pinned.snapshot.readyQueue });
  assert.equal(advice.status, 200);
  const candidate = advice.body.decision.assignments[0].candidate;
  assert.ok(candidate);
  await register('launch', 'launch-1', { project: 'p', card: 1, cardRevision: 0, candidateId: candidate.id,
    adapter: authority.adapter, launch: authority.launch, producerIdentityIds: authority.producerIdentityIds, orchestrator: false }, 'adapter-record');
  const current = await service.store.locked('local', client => service.readAdvice(client, { orgId: 'local', request: {} }));
  const updated = await call({ schemaVersion: 1, project: 'p', snapshotId: current.snapshot.id, cards: current.snapshot.readyQueue });
  assert.equal(updated.status, 200);
  const request = { schemaVersion: 1, project: 'p', decisionId: updated.body.decision.id, card: 1, cardRevision: 0,
    idempotencyKey: 'live-authority', expectedPolicyVersion: upstream.policy.version };
  const receipt = await service.admission.dispatch('local', request, { pubkey: 'writer' });
  assert.equal(receipt.state, 'reserved');
  assert.equal((await service.admission.dispatch('local', request, { pubkey: 'writer' })).attemptId, receipt.attemptId);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_attempts')).rows[0].n, 1);
  assert.ok((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount > 0);
});


async function pacingFixture(t) {
  let nowMs = Date.UTC(2026, 11, 4, 12);
  const f = await integrationDatabase(t, () => nowMs);
  await f.durableStore.upsertIdentity('local', { pubkey: 'reader', kind: 'human', scopes: [{ project: 'p', role: 'read' }] });
  const { hash: _hash, ...rawPolicy } = DEFAULT_POLICY;
  const policy = createPolicy({ ...rawPolicy, version: 'pacing', createdAtMs: nowMs, modeByProject: { p: 'shadow' } });
  await f.service.activatePolicy('local', { expectedVersion: null, policy, reason: 'pacing test', approvalId: 'shadow' }, { pubkey: 'owner' });
  const day = 86400_000;
  const window = (id, kind, value) => ({ id, accountId: 'account', kind, unit: 'usdMicros',
    startsAtMs: Math.floor(nowMs / day) * day, resetsAtMs: (Math.floor(nowMs / day) + 1) * day,
    capacity: 10_000_000, remaining: { value, observedAtMs: nowMs, receivedAtMs: nowMs,
      source: 'balances', status: value == null ? 'unknown' : 'ok', reason: value == null ? 'not reported' : null,
      sourceRevision: '1' }, accountedThroughEvent: null, reserve: 0, heldLiability: 0, dailyTimeZone: 'UTC' });
  const account = { id: 'account', provider: 'provider', bindingRevision: '1', status: 'verified', orchestratorCount: 0,
    windows: [window('daily:UTC:2026-12-04', 'daily', 1_000_000), window('cash', 'prepaid', 4_000_000)] };
  let revision = 0;
  const register = async () => {
    await f.service.registerEvidence('local', { kind: 'account', id: account.id, expectedRevision: revision++,
      source: 'balances', sourceRef: 'fixture', observedAtMs: nowMs, expiresAtMs: nowMs + day, record: account }, { pubkey: 'owner' });
  };
  await register();
  const call = (project = 'p', service = f.service, auth = { ok: true, pubkey: 'reader', identity: {} }) =>
    routeDispatcherOperations({ req: { method: 'GET' }, res: {}, P: '/dispatcher/pacing',
      q: project == null ? {} : { project }, auth, ctx: { AUTH_MODE: 'enforce', dispatcher: service,
        json: (_res, status, body) => ({ status, body }) } });
  return { ...f, account, register, call, now: () => nowMs, advance: () => { nowMs += 60_000; } };
}

pgTest('pacing route allows project readers, denies other projects and preserves unknowns', async t => {
  const f = await pacingFixture(t);
  const result = await f.call();
  assert.equal(result.status, 200);
  assert.equal(result.body.asOfMs, f.now());
  const account = result.body.accounts[0];
  assert.equal(account.forecast, null);
  assert.equal(account.forecastReason, 'burn_unknown');
  assert.equal(account.lowBalance.warning.action, 'top-up');
  assert.equal(account.proposal.status, 'insufficient');
  assert.equal(account.proposal.proposedLimitMicros, null);
  assert.equal(account.proposal.missingDays.length, 7);
  assert.equal((await f.call('private')).status, 403);
  assert.equal((await f.call(null)).status, 422);
  assert.equal((await f.call('p', f.service, { ok: true, pubkey: 'reader', identity: { orgId: 'other' } })).status, 403);
  for (const w of f.account.windows) { w.remaining.value = null; w.remaining.status = 'unknown'; }
  await f.register();
  const unknown = (await f.call()).body.accounts[0];
  assert.equal(unknown.balanceMicros, null);
  assert.equal(unknown.balanceReason, 'cash_unknown');
  assert.equal(unknown.remainingMicros, null);
  assert.equal(unknown.forecast, null);
  assert.equal(unknown.forecastReason, 'remaining_unknown');
  assert.equal(unknown.lowBalance.warning, null);
  await f.pool.query("UPDATE identities SET revoked_at=$1 WHERE pubkey='reader'", [f.now()]);
  assert.equal((await f.call()).status, 403);
});

pgTest('pacing samples persist across service restart and advance once per minute through alert and clear', async t => {
  const f = await pacingFixture(t);
  const upstream = await fixture(t);
  await f.pool.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4)', ['local', upstream.policy.version, upstream.policy.hash, upstream.policy]);
  await f.pool.query('INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6)',
    ['local', upstream.snapshot.id, upstream.snapshot.hash, upstream.policy.version, upstream.clock(), upstream.snapshot]);
  await f.pool.query('INSERT INTO dispatcher_decisions VALUES($1,$2,$3,$4,$5,$6,$7)',
    ['local', upstream.decision.id, 'p', upstream.snapshot.id, upstream.policy.version, upstream.clock(), upstream.decision]);
  await f.pool.query(`INSERT INTO dispatcher_attempts VALUES('local','usage-attempt','p',1,1,$1,'lease',1,'key','hash','token','accepted',$2)`,
    [upstream.decision.id, { id: 'usage-attempt', project: 'p', card: 1 }]);
  let sequence = 0;
  const receipt = async (ts, amount) => {
    const id = `event-${sequence++}`;
    const row = { id, attemptId: 'usage-attempt', accountId: 'account', requestId: id, generation: 1,
      occurredAtMs: ts, receivedAtMs: ts, requestSequence: 1, measurement: 'delta',
      charges: [{ accountId: 'account', windowId: f.account.windows[0].id, unit: 'usdMicros', amount, confidence: 'billed', eventIds: [id] }] };
    await f.pool.query('INSERT INTO dispatcher_usage VALUES($1,$2,$3,$4,$5,1,$6)',
      ['local', id, 'usage-attempt', 'account', id, row]);
  };
  for (let back = 15; back >= 1; back--) await receipt(f.now() - back * 60_000, 100_000);
  const first = (await f.call()).body.accounts[0];
  assert.equal(first.forecast.runsOutBeforeReset, true);
  assert.equal(first.pacing.consecutiveRunsOut, 1);
  assert.deepEqual((await f.call()).body.accounts[0].pacing, first.pacing);
  const restarted = createDispatcherOperations({ durableStore: f.durableStore, orgId: 'local', clock: f.now });
  assert.deepEqual((await f.call('p', restarted)).body.accounts[0].pacing, first.pacing);
  for (let sample = 0; sample < 2; sample++) {
    await receipt(f.now(), 100_000);
    f.advance();
    await f.call();
  }
  const alert = (await f.call()).body.accounts[0];
  assert.equal(alert.pacing.status, 'alert');
  assert.equal(alert.pacing.alertedAtMs, f.now());
  for (let sample = 0; sample < 5; sample++) {
    await receipt(f.now(), 100_000);
    f.advance();
    f.account.windows[0].remaining.value = 1_000_000_000;
    for (const w of f.account.windows) w.remaining.observedAtMs = f.now();
    await f.register();
    const safe = (await f.call()).body.accounts[0];
    assert.equal(safe.pacing.status, sample === 4 ? 'ok' : 'alert');
  }
  assert.equal((await f.call()).body.accounts[0].pacing.clearedAtMs, f.now());
  const count = (await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE row->>'action'='pacing-sample'")).rows[0].n;
  assert.equal(count, 8);
});
