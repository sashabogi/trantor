import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { startTestHub } from '../lib/test-hub.mjs';
import { pgTest as test, postgresConnection } from './pg-fixture.mjs';

test('signed bridge grants require an owner, bind the body, and revoke bridge writes', async t => {
  const connection = await postgresConnection();
  const schema = `bridge_route_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(`${output}bridge-grant-route-`);
  let hub;
  t.after(async () => {
    await hub?.stop();
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  const owner = generate();
  const writer = generate();
  for (const [identity, name, kind, project, role] of [
    [owner, 'operator', 'human', '*', 'owner'], [writer, 'worker:p', 'agent', 'p', 'write'],
  ]) {
    await durableStore.upsertIdentity('local', { ...identity, name, kind, scopes: [{ project, role }] });
  }
  await migrateDispatcher({ store: durableStore });
  const service = createDispatcherOperations({ durableStore, orgId: 'local' });
  const url = new URL(connection.connectionString || 'postgresql://trantor@localhost/postgres');
  if (connection.host) url.searchParams.set('host', connection.host);
  if (connection.port) url.port = String(connection.port);
  url.searchParams.set('options', `-c search_path=${schema}`);
  hub = await startTestHub({ dir, env: { RELAY_AUTH: 'enforce', RELAY_STORE: 'pg', RELAY_HOST: '127.0.0.1',
    RELAY_DATABASE_URL: url.toString(), RELAY_ORG_ID: 'local' } });
  const path = '/dispatcher/bridge-grants';
  const call = async (identity, input, signedInput = input) => {
    const body = JSON.stringify(input);
    const response = await fetch(hub.base + path, { method: 'POST', body,
      headers: { 'content-type': 'application/json',
        ...signRequest(identity, { method: 'POST', path, body: JSON.stringify(signedInput) }) } });
    return { status: response.status, body: await response.json() };
  };
  const grant = { grantId: 'bridge', scope: 'org', revoked: false, kinds: ['seat'], sources: ['presence'] };
  assert.equal((await call(writer, grant)).status, 403);
  assert.equal((await call(owner, grant, { ...grant, revoked: true })).status, 401);
  assert.equal((await pool.query('SELECT count(*)::int n FROM dispatcher_bridge_grants')).rows[0].n, 0);
  const approved = await call(owner, grant);
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.body, { ...grant, expiresAtMs: null, approvedBy: owner.pubkey });
  const now = Date.now();
  const evidence = { kind: 'seat', id: 'seat', source: 'presence', sourceRef: 'seat:receipt',
    observedAtMs: now, expiresAtMs: now + 60_000,
    record: { id: 'seat', machine: 'machine', accountId: null, harness: 'crew', model: null,
      busy: false, lastBeatMs: now, lastTurnMs: null } };
  assert.equal((await service.registerEvidence('local', evidence, { grant: 'bridge' })).revision, 1);
  assert.equal((await call(writer, { ...grant, revoked: true })).status, 403);
  assert.equal((await service.registerEvidence('local', evidence, { grant: 'bridge' })).replayed, true);
  const revoked = await call(owner, { ...grant, revoked: true });
  assert.equal(revoked.status, 200);
  assert.equal(revoked.body.revoked, true);
  await assert.rejects(service.registerEvidence('local', evidence, { grant: 'bridge' }), { status: 403 });
  const audits = (await pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='bridge-grant-registered'")).rows;
  assert.equal(audits.length, 2);
  assert.ok(audits.every(({ row }) => row.actor === owner.pubkey && row.approvedBy === owner.pubkey));
});
