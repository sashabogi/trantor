import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { currentEvidence } from '../../lib/dispatcher/snapshot.mjs';
import { pgTest as test, postgresConnection } from './pg-fixture.mjs';

const owner = { pubkey: 'owner' };
const actor = { grant: 'bridge' };
const grant = { grantId: 'bridge', scope: 'org', revoked: false,
  kinds: ['account-window', 'machine', 'seat', 'model'],
  sources: ['balances', 'machine-beats', 'presence', 'discovery-catalog'] };
const observation = (value, source) => ({ value, source, observedAtMs: 10_000,
  receivedAtMs: 10_001, status: value === null ? 'unknown' : 'ok', reason: null, sourceRevision: 'r1' });
const records = {
  account: { id: 'account', provider: 'provider', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [] },
  ledger: { accountId: 'account', windowId: 'daily', unit: 'usdMicros', availableBeforeReserve: null,
    externalHold: 0, reflection: [], evidenceId: 'balance-receipt' },
  machine: { id: 'machine', health: observation(null, 'machine-beats'), tools: [], credentialBindings: [],
    maxSeats: 1, activeSeats: 0, adapterVersions: [] },
  seat: { id: 'seat', machine: 'machine', accountId: null, harness: 'crew', model: null,
    busy: false, lastBeatMs: 10_000, lastTurnMs: null },
  model: { provider: 'provider', model: 'model', accountId: null, catalog: observation(true, 'discovery-catalog'),
    entitlement: observation(null, 'discovery-catalog'), invocation: observation(null, 'presence'),
    liveUse: null, capabilities: [], efforts: [], breakerId: null },
};
function input(kind = 'account', overrides = {}) {
  return { kind, id: kind, source: { account: 'balances', ledger: 'balances', machine: 'machine-beats',
    seat: 'presence', model: 'discovery-catalog' }[kind], sourceRef: `${kind}:receipt`,
  observedAtMs: 10_000, expiresAtMs: 12_000, record: structuredClone(records[kind]), ...overrides };
}

async function fixture(t) {
  const connection = await postgresConnection();
  const schema = `bridge_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await durableStore.upsertIdentity('local', { pubkey: 'writer', kind: 'agent', scopes: [{ project: 'p', role: 'write' }] });
  await migrateDispatcher({ store: durableStore });
  let nowMs = 10_001;
  const service = () => createDispatcherOperations({ durableStore, orgId: 'local', clock: () => nowMs });
  return { pool, durableStore, service: service(), anotherService: service, time: value => { nowMs = value; } };
}

test('only a live wildcard owner can approve a scoped bridge grant; approval identity is derived', async t => {
  const f = await fixture(t);
  await assert.rejects(f.service.registerBridgeGrant('local', grant, { pubkey: 'writer' }), { status: 403 });
  await assert.rejects(f.service.registerBridgeGrant('another-org', grant, owner), { status: 403 });
  await assert.rejects(f.service.registerBridgeGrant('local', { ...grant, approvedBy: 'writer' }, owner));
  await assert.rejects(f.service.registerBridgeGrant('local', { ...grant, kinds: ['launch'] }, owner));
  await assert.rejects(f.service.registerBridgeGrant('local', { ...grant, expiresAtMs: 10_000 }, owner), { code: 'grant_expired' });
  assert.deepEqual(await f.service.registerBridgeGrant('local', grant, owner), { ...grant, expiresAtMs: null, approvedBy: 'owner' });
  const audit = (await f.pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='bridge-grant-registered'")).rows;
  assert.equal(audit.length, 1);
  assert.equal(audit[0].row.approvedBy, 'owner');
});

test('bridge writes account/window, machine, presence and catalog with grant and owner provenance', async t => {
  const f = await fixture(t);
  await f.service.registerBridgeGrant('local', grant, owner);
  for (const kind of Object.keys(records)) {
    assert.deepEqual(await f.service.registerEvidence('local', input(kind), actor), { id: kind, revision: 1, replayed: false });
  }
  const rows = (await f.pool.query('SELECT * FROM dispatcher_evidence ORDER BY kind')).rows;
  assert.equal(rows.length, 5);
  assert.ok(rows.every(row => row.grant_id === 'bridge' && row.registered_by === 'owner'));
  assert.equal(rows.find(row => row.kind === 'model').source, 'discovery-catalog');
  assert.equal((await f.pool.query('SELECT revision FROM dispatcher_window_balances')).rows[0].revision, '1');
  const audits = (await f.pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='evidence-registered'")).rows;
  assert.equal(audits.length, 5);
  assert.ok(audits.every(({ row }) => row.grantId === 'bridge' && row.approvedBy === 'owner' && row.actor === 'owner'));
  assert.equal((await currentEvidence(f.pool, 'local', 10_001)).length, 5);
});

test('concurrent bridge services allocate once and dedupe without refreshing observation expiry', async t => {
  const f = await fixture(t);
  await f.service.registerBridgeGrant('local', grant, owner);
  const other = f.anotherService();
  const results = await Promise.all([f.service.registerEvidence('local', input('model'), actor),
    other.registerEvidence('local', input('model'), actor)]);
  assert.deepEqual(results.map(result => result.revision), [1, 1]);
  assert.equal(results.filter(result => result.replayed).length, 1);
  const retry = input('model', { expiresAtMs: 20_000 });
  retry.record.catalog.receivedAtMs++;
  assert.equal((await other.registerEvidence('local', retry, actor)).replayed, true);
  assert.equal((await f.pool.query('SELECT expires_at_ms FROM dispatcher_evidence')).rows[0].expires_at_ms, '12000');
  const next = input('model', { observedAtMs: 10_001 });
  assert.equal((await other.registerEvidence('local', next, actor)).revision, 2);
  await assert.rejects(f.service.registerEvidence('local', input('model'), actor), { code: 'evidence_stale' });
  const conflict = structuredClone(next);
  conflict.record.catalog.value = false;
  await assert.rejects(f.service.registerEvidence('local', conflict, actor), { code: 'evidence_conflict' });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_evidence')).rows[0].n, 2);
  f.time(12_001);
  assert.equal((await other.registerEvidence('local', { ...next, expiresAtMs: 20_000 }, actor)).replayed, true);
  assert.deepEqual(await currentEvidence(f.pool, 'local', 12_001), []);
});

test('grant kind, source and org scope cannot be widened by the bridge caller', async t => {
  const f = await fixture(t);
  await f.service.registerBridgeGrant('local', { ...grant, kinds: ['model'], sources: ['discovery-catalog'] }, owner);
  await assert.rejects(f.service.registerEvidence('local', input(), actor), { status: 403 });
  await assert.rejects(f.service.registerEvidence('local', input('model', { source: 'presence' }), actor), { status: 403 });
  await assert.rejects(f.service.registerEvidence('another-org', input('model'), actor), { status: 403 });
  await assert.rejects(f.service.registerEvidence('local', input('model'), { grant: 'missing' }), { status: 403 });
  await assert.rejects(f.service.registerEvidence('local', input('model'), { ...actor, pubkey: 'owner' }));
  await assert.rejects(f.service.registerEvidence('local', { ...input('model'), grant: 'bridge' }, { pubkey: 'writer' }));
  assert.equal((await f.service.registerEvidence('local', input('model'), actor)).revision, 1);
});

test('revocation, expiration and loss of approving owner authority stop writes and existing evidence ages out', async t => {
  const f = await fixture(t);
  await f.service.registerBridgeGrant('local', grant, owner);
  await f.service.registerEvidence('local', input(), actor);
  await f.service.registerBridgeGrant('local', { ...grant, revoked: true }, owner);
  await assert.rejects(f.service.registerEvidence('local', input(), actor), { status: 403 });
  assert.equal((await currentEvidence(f.pool, 'local', 10_001)).length, 1);
  await f.service.registerBridgeGrant('local', { ...grant, expiresAtMs: 11_000 }, owner);
  f.time(11_000);
  await assert.rejects(f.service.registerEvidence('local', input(), actor), { status: 403 });
  await f.service.registerBridgeGrant('local', grant, owner);
  await f.pool.query("UPDATE identities SET revoked_at=1 WHERE pubkey='owner'");
  await assert.rejects(f.service.registerEvidence('local', input(), actor), { status: 403 });
  assert.deepEqual(await currentEvidence(f.pool, 'local', 12_001), []);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_evidence')).rows[0].n, 1);
});

test('owner CAS remains strict and grant writes reject future, expired and mismatched evidence', async t => {
  const f = await fixture(t);
  const request = input('account', { expectedRevision: 0 });
  assert.deepEqual(await f.service.registerEvidence('local', request, owner), { id: 'account', revision: 1 });
  await assert.rejects(f.service.registerEvidence('local', request, owner), { code: 'evidence_stale' });
  await assert.rejects(f.service.registerEvidence('local', input(), owner), { code: 'schema_invalid' });
  await assert.rejects(f.service.registerEvidence('local', request, { pubkey: 'writer' }), { status: 403 });
  await f.service.registerBridgeGrant('local', grant, owner);
  await assert.rejects(f.service.registerEvidence('local', input('seat', { observedAtMs: 11_000 }), actor), { code: 'evidence_unverified' });
  await assert.rejects(f.service.registerEvidence('local', input('seat', { expiresAtMs: 10_000 }), actor), { code: 'evidence_unverified' });
  await assert.rejects(f.service.registerEvidence('local', input('seat', { id: 'other' }), actor), { code: 'schema_invalid' });
  const rows = (await f.pool.query('SELECT grant_id,registered_by FROM dispatcher_evidence')).rows;
  assert.deepEqual(rows, [{ grant_id: null, registered_by: 'owner' }]);
});

test('rerunning migration upgrades legacy evidence in place and keeps the grant API usable', async t => {
  const f = await fixture(t);
  await f.service.registerEvidence('local', input('account', { expectedRevision: 0 }), owner);
  await f.pool.query('ALTER TABLE dispatcher_evidence DROP COLUMN grant_id');
  await f.pool.query('DROP TABLE dispatcher_bridge_grants');
  await migrateDispatcher({ store: f.durableStore });
  await migrateDispatcher({ store: f.durableStore });
  const rows = (await f.pool.query('SELECT id,revision,grant_id FROM dispatcher_evidence')).rows;
  assert.deepEqual(rows, [{ id: 'account', revision: '1', grant_id: null }]);
  await f.service.registerBridgeGrant('local', grant, owner);
  assert.equal((await f.service.registerEvidence('local', input('model'), actor)).revision, 1);
});
