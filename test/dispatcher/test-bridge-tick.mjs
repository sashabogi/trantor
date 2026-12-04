import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { verifySnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { pgTest as test, postgresConnection } from './pg-fixture.mjs';

const owner = { pubkey: 'owner' };
const grant = { scope: 'org', revoked: false, kinds: ['account-window', 'machine', 'seat', 'model'],
  sources: ['balances', 'machine-beats', 'presence', 'discovery-catalog'] };

async function fixture(t, dispatcherBridgeGrant = null) {
  const connection = await postgresConnection();
  const schema = `bridge_tick_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: owner.pubkey, kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  let nowMs = 10_000;
  let reads = 0;
  const evidenceSources = { balances: () => [], machines: () => [], discovery: () => [],
    seats: () => {
      reads++;
      return [{ session: 'codex-8:trantor', kind: 'agent', machine: 'host', llm: 'codex', model: 'model',
        lastSeen: nowMs, online: true, status: 'working' }];
    } };
  const create = () => createDispatcherOperations({ durableStore, orgId: 'local',
    clock: () => nowMs, evidenceSources, dispatcherBridgeGrant });
  const service = create();
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  const policy = createPolicy({ ...raw, version: 'bridge-tick', machineTtlMs: 1000, modeByProject: { trantor: 'shadow' } });
  await service.activatePolicy('local', { expectedVersion: null, policy, reason: 'tick fixture', approvalId: 'shadow' }, owner);
  return { service, create, pool, durableStore, reads: () => reads, advance: (elapsed = 1) => { nowMs += elapsed; },
    register: (grantId, overrides = {}) => service.registerBridgeGrant('local', { ...grant, grantId, ...overrides }, owner),
    evidence: async () => (await pool.query('SELECT grant_id,revision,registered_by,source FROM dispatcher_evidence ORDER BY revision,source')).rows,
    snapshot: async () => service.store.locked('local', async client => {
      const { snapshot } = await service.readAdvice(client, { orgId: 'local', request: {} });
      return verifySnapshot(snapshot);
    }) };
}

test('configured grant is exact; missing, revoked and expired never fall back to another grant', async t => {
  const f = await fixture(t, 'selected');
  await f.register('other');
  await f.service.tick();
  assert.equal(f.reads(), 0);
  assert.ok((await f.snapshot()).degraded.includes('bridge_grant_missing'));
  await f.register('selected');
  await f.service.tick();
  assert.equal(f.reads(), 1);
  assert.deepEqual(await f.evidence(), [
    { grant_id: 'selected', revision: '1', registered_by: 'owner', source: 'machine-beats' },
    { grant_id: 'selected', revision: '1', registered_by: 'owner', source: 'presence' },
  ]);
  assert.ok(!(await f.snapshot()).degraded.some(code => code.startsWith('bridge_grant_')));
  await f.register('selected', { revoked: true });
  f.advance();
  await f.service.tick();
  assert.equal(f.reads(), 1);
  assert.ok((await f.snapshot()).degraded.includes('bridge_grant_missing'));
  await f.register('selected', { expiresAtMs: 10_002 });
  f.advance();
  await f.service.tick();
  assert.equal(f.reads(), 1);
  assert.ok((await f.snapshot()).degraded.includes('bridge_grant_missing'));
  assert.equal((await f.evidence()).length, 2);
  assert.ok(!(await f.snapshot()).degraded.includes('seat_unknown'));
  f.advance(1000);
  assert.ok((await f.snapshot()).degraded.includes('seat_unknown'));
});

test('single active org grant ingests through operations tick and dedupes across service restarts', async t => {
  const f = await fixture(t);
  await f.register('only');
  await f.register('revoked', { revoked: true });
  await f.register('expired', { expiresAtMs: 10_001 });
  f.advance();
  const foreignOwner = { pubkey: 'foreign-owner' };
  await f.durableStore.createOrg({ id: 'another-org', name: 'Foreign org', ownerPubkey: foreignOwner.pubkey });
  await f.durableStore.upsertIdentity('another-org', { pubkey: foreignOwner.pubkey, kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await f.service.registerBridgeGrant('another-org', { ...grant, grantId: 'foreign' }, foreignOwner);
  await f.service.tick();
  await f.create().tick();
  assert.equal(f.reads(), 2);
  assert.deepEqual(await f.evidence(), [
    { grant_id: 'only', revision: '1', registered_by: 'owner', source: 'machine-beats' },
    { grant_id: 'only', revision: '1', registered_by: 'owner', source: 'presence' },
  ]);
  assert.ok(!(await f.snapshot()).degraded.includes('seat_unknown'));
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_collectors')).rows[0].n, 0);
});

test('zero or ambiguous active grants disable ingestion and expose degradation', async t => {
  const f = await fixture(t);
  await f.service.tick();
  assert.equal(f.reads(), 0);
  assert.ok((await f.snapshot()).degraded.includes('bridge_grant_missing'));
  await f.register('first');
  await f.register('second');
  await f.service.tick();
  assert.equal(f.reads(), 0);
  assert.ok((await f.snapshot()).degraded.includes('bridge_grant_ambiguous'));
  assert.deepEqual(await f.evidence(), []);
});
