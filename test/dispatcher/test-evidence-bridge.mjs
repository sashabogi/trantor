import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { buildEvidence, createEvidenceBridge } from '../../lib/dispatcher/evidence-bridge.mjs';
import { DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

async function integrationDatabase(t, clock) {
  const connection = await postgresConnection();
  const schema = `evidence_bridge_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await durableStore.upsertIdentity('local', { pubkey: 'reader', kind: 'agent', scopes: [{ project: 'trantor', role: 'read' }] });
  await durableStore.upsertIdentity('local', { pubkey: 'bridge-tool', kind: 'tool', scopes: [] });
  await migrateDispatcher({ store: durableStore });
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock });
  await service.activatePolicy('local', { expectedVersion: null, policy: DEFAULT_POLICY,
    reason: 'evidence bridge fixture', approvalId: 'shadow-only' }, { pubkey: 'owner' });
  return { pool, service };
}

function sourceData(nowMs) {
  return {
    balances: [{ machine: 'netcup', ts: nowMs - 1000, entries: [{ provider: 'openrouter',
      subject: 'billing-subject-1', kind: 'prepaid', ok: true, remaining: 12.5, currency: 'USD' }] }],
    machines: [{ machine: 'netcup', ts: nowMs - 1000, cores: 8, cpuPct: 25, memUsed: 1000,
      memTotal: 4000, memPressurePct: 20, diskFree: 2000, diskTotal: 5000 }],
    seats: [{ session: 'kimi-9:trantor', project: 'trantor', machine: 'netcup', llm: 'kimi',
      model: 'kimi-code/default', status: 'working', online: true, lastSeen: nowMs - 1000,
      lastTurn: { ts: nowMs - 2000, model: 'kimi-code/default' } }],
    discovery: [{ provider: 'kimi-code', models: [{ id: 'kimi-code/default', state: 'listed',
      source: 'fixture discovery', checkedAt: new Date(nowMs - 1000).toISOString(), reason: 'listed by fixture' }] }],
  };
}

test('balance translation uses B1 account binding and never turns an unmapped login into a funded account', () => {
  const nowMs = 2_000_000_000_000;
  const [evidence] = buildEvidence({ orgId: 'local', nowMs,
    balances: [{ machine: 'netcup', ts: nowMs, entries: [{ provider: 'openrouter', kind: 'prepaid',
      ok: true, remaining: 50, currency: 'USD' }] }] });
  assert.equal(evidence.kind, 'account');
  assert.equal(evidence.record.status, 'unmapped');
  assert.deepEqual(evidence.record.windows, []);
});

pgTest('PG evidence bridge publishes fresh known evidence, expires stale input, and writes only through operations', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  const owner = { pubkey: 'owner' };
  const collector = { pubkey: 'bridge-tool', machine: 'netcup' };
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  let collectorCalls = 0;
  let insideOperations = 0;
  let insideBridge = 0;
  const directQueries = [];
  const registerCollector = f.service.registerCollector.bind(f.service);
  f.service.registerCollector = async (...args) => {
    collectorCalls++;
    insideOperations++;
    try { return await registerCollector(...args); } finally { insideOperations--; }
  };
  const registerEvidence = f.service.registerEvidence.bind(f.service);
  f.service.registerEvidence = async (...args) => {
    insideOperations++;
    try { return await registerEvidence(...args); } finally { insideOperations--; }
  };
  const locked = f.service.store.locked.bind(f.service.store);
  f.service.store.locked = (orgId, operation) => locked(orgId, client => operation({
    query: (...args) => {
      if (insideBridge && !insideOperations) directQueries.push(args[0]);
      return client.query(...args);
    },
  }));
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', owner, collector, sources,
    clock: () => nowMs });
  const runTick = async instance => {
    insideBridge++;
    try { return await instance.tick(); } finally { insideBridge--; }
  };

  const first = await runTick(bridge);
  assert.equal(first.registered, true);
  assert.equal(first.written, 5);
  assert.equal(collectorCalls, 1);
  const envelope = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual(envelope.degraded, []);
  assert.equal(envelope.snapshot.accounts.length, 1);
  assert.equal(envelope.snapshot.accounts[0].status, 'verified');
  assert.equal(envelope.snapshot.accounts[0].windows[0].remaining.value, 12_500_000);
  assert.equal(envelope.snapshot.machines[0].health.value.cores, 8);
  assert.equal(envelope.snapshot.models[0].model, 'kimi-code/default');

  const rows = await f.pool.query(`SELECT kind,id,revision,row FROM dispatcher_evidence ORDER BY kind,id`);
  assert.deepEqual([...new Set(rows.rows.map(row => row.kind))].sort(), ['account', 'ledger', 'machine', 'model', 'seat']);
  assert.equal(rows.rows.find(row => row.kind === 'ledger').row.availableBeforeReserve, null);
  assert.equal(rows.rows.find(row => row.kind === 'seat').row.lastTurnMs, nowMs - 2000);
  assert.equal(rows.rows.find(row => row.kind === 'model').row.invocation.value.seatId, 'kimi-9:trantor');
  assert.ok(directQueries.length > 0);
  for (const sql of directQueries) {
    assert.match(sql, /SELECT kind,id,revision FROM dispatcher_evidence/);
    assert.doesNotMatch(sql, /^\s*(INSERT|UPDATE|DELETE|ALTER|CREATE|DROP)/i);
  }

  await runTick(bridge);
  assert.equal(collectorCalls, 1);
  assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM dispatcher_evidence`)).rows[0].n, 10);

  const restarted = createEvidenceBridge({ service: f.service, orgId: 'local', owner, collector, sources,
    clock: () => nowMs });
  await runTick(restarted);
  assert.equal((await f.pool.query(`SELECT max(revision)::int AS revision FROM dispatcher_evidence`)).rows[0].revision, 3);

  nowMs += DEFAULT_POLICY.discoveryTtlMs + 1;
  const stale = await runTick(restarted);
  assert.equal(stale.observed, 0);
  assert.equal(stale.written, 0);
  const expired = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual(expired.snapshot.accounts, []);
  assert.deepEqual(expired.snapshot.machines, []);
  assert.deepEqual(expired.snapshot.models, []);
  assert.deepEqual([...expired.degraded].sort(), ['account_unknown', 'machine_unknown', 'model_unknown', 'seat_unknown']);
});
