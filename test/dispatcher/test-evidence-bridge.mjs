import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { drillEnv } from '../drill-env.mjs';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { buildEvidence, createEvidenceBridge } from '../../lib/dispatcher/evidence-bridge.mjs';
import { providerSubject } from '../../lib/dispatcher/accounts.mjs';
import { projectSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { calibrateQuotaRates } from '../../lib/dispatcher/quota-calibration.mjs';
import { SeatSchema } from '../../lib/dispatcher/schemas.mjs';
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
  await migrateDispatcher({ store: durableStore });
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock });
  await service.activatePolicy('local', { expectedVersion: null, policy: DEFAULT_POLICY,
    reason: 'evidence bridge fixture', approvalId: 'shadow-only' }, { pubkey: 'owner' });
  return { pool, service };
}

const owner = { pubkey: 'owner' };
const bridgeGrant = { grantId: 'bridge', scope: 'org', revoked: false,
  kinds: ['account-window', 'machine', 'seat', 'model'],
  sources: ['balances', 'machine-beats', 'presence', 'discovery-catalog'] };

function sourceData(nowMs) {
  return {
    balances: [{ machine: 'remotehost', ts: nowMs - 1000, entries: [{ provider: 'openrouter',
      subject: providerSubject({ provider: 'openrouter', loginId: 'fixture-user' }), kind: 'prepaid', ok: true, remaining: 12.5, currency: 'USD' }] }],
    machines: [{ machine: 'remotehost', ts: nowMs - 1000, cores: 8, cpuPct: 25, memUsed: 1000,
      memTotal: 4000, memPressurePct: 20, diskFree: 2000, diskTotal: 5000 }],
    seats: [{ kind: 'agent', session: 'kimi-9:trantor', project: 'trantor', machine: 'remotehost', llm: 'kimi',
      accountIdentity: { provider: 'openrouter', subject: providerSubject({ provider: 'openrouter', loginId: 'fixture-user' }) },
      model: 'kimi-code/default', status: 'working', online: true, lastSeen: nowMs - 1000,
      lastTurn: { ts: nowMs - 2000, model: 'kimi-code/default' } }],
    discovery: [{ provider: 'kimi-code', models: [{ id: 'kimi-code/default', state: 'listed',
      source: 'fixture discovery', checkedAt: new Date(nowMs - 1000).toISOString(), reason: 'listed by fixture' }] }],
  };
}

test('presence translation keeps crew seats and lists machines without health beats', () => {
  const nowMs = 2_000_000_000_000;
  const evidence = buildEvidence({ orgId: 'local', nowMs,
    machines: [{ machine: 'remotehost', ts: nowMs - 1000, cores: 8 }],
    seats: [
      { session: 'kimi-9:trantor', machine: 'remotehost', llm: 'kimi', kind: 'agent', online: true, lastSeen: nowMs - 1000 },
      { session: 'claude-3:trantor', machine: 'workstation-a', llm: 'claude', kind: 'agent', online: true, lastSeen: nowMs - 1000 },
      { session: 'Workstation-A:trantor', machine: '', llm: 'claude', kind: 'orch', online: true, lastSeen: nowMs - 1000 },
      { session: 'operator@mac', machine: '', llm: '', kind: '', online: true, lastSeen: nowMs - 1000 },
      { session: 'old-7:trantor', machine: 'remotehost', llm: 'codex', kind: 'agent', online: false, lastSeen: nowMs - DEFAULT_POLICY.machineTtlMs },
    ] });
  const seats = evidence.filter(row => row.kind === 'seat');
  assert.deepEqual(seats.map(row => row.id).sort(), ['claude-3:trantor', 'kimi-9:trantor']);
  assert.ok(seats.every(row => row.record.accountId === null));
  assert.ok(seats.every(row => row.record.harness === 'crew'));
  assert.deepEqual(seats.map(row => row.record.agent).sort(), ['claude', 'kimi']);
  const machines = evidence.filter(row => row.kind === 'machine');
  assert.deepEqual(machines.map(row => row.id).sort(), ['Workstation-A', 'remotehost']);
  const mac = machines.find(row => row.id === 'Workstation-A');
  assert.equal(mac.source, 'machine-beats');
  assert.match(mac.sourceRef, /^presence:/);
  assert.equal(mac.record.health.source, 'presence');
  assert.equal(mac.record.activeSeats, 2);
  assert.equal(mac.record.health.status, 'unknown');
  assert.equal(mac.record.health.value, null);
  assert.equal(machines.find(row => row.id === 'remotehost').record.activeSeats, 1);
});

test('only runner-registered presence becomes a seat without degrading projected capacity', () => {
  const nowMs = 2_000_000_000_000;
  for (const kind of ['orch', '', undefined]) {
    const data = sourceData(nowMs);
    data.seats.push({ ...data.seats[0], session: 'Workstation-A:trantor',
      kind, accountIdentity: undefined });
    const evidence = buildEvidence({ ...data, orgId: 'local', nowMs });
    const records = type => evidence.filter(row => row.kind === type).map(row => row.record);
    assert.deepEqual(records('seat').map(seat => seat.id), ['kimi-9:trantor']);
    const projected = projectSnapshot({ id: 'fixture', asOfMs: nowMs,
      policyVersion: 'fixture', plannerVersion: 'fixture', accounts: records('account'),
      seats: records('seat'), machines: records('machine'), models: records('model'),
      readyQueue: [], projectScheduling: [], acceptedDependencies: [], degraded: [] }, ['trantor']);
    assert.equal(projected.snapshot.seats.length, 1);
    assert.equal(projected.snapshot.seats[0].accountId, projected.snapshot.accounts[0].id);
    assert.deepEqual(projected.degraded, []);
  }
});

test('balance translation uses B1 account binding and never turns an unmapped login into a funded account', () => {
  const nowMs = 2_000_000_000_000;
  const [evidence] = buildEvidence({ orgId: 'local', nowMs,
    balances: [{ machine: 'remotehost', ts: nowMs, entries: [{ provider: 'openrouter', kind: 'prepaid',
      ok: true, remaining: 50, currency: 'USD' }] }] });
  assert.equal(evidence.kind, 'account');
  assert.equal(evidence.record.status, 'unmapped');
  assert.deepEqual(evidence.record.windows, []);
});

pgTest('PG evidence bridge clears unknowns with fresh grant evidence and expires stale input', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const registerEvidenceBatch = f.service.registerEvidenceBatch.bind(f.service);
  f.service.registerEvidenceBatch = async (orgId, entries, actor) => {
    assert.equal(orgId, 'local');
    assert.ok(entries.every(({ envelope }) => envelope.expectedRevision === undefined));
    assert.deepEqual(actor, { grant: 'bridge' });
    return registerEvidenceBatch(orgId, entries, actor);
  };
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources,
    clock: () => nowMs });

  const initial = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual([...initial.degraded].sort(), ['account_unknown', 'machine_unknown', 'model_unknown', 'seat_unknown']);
  const first = await bridge.tick();
  assert.deepEqual(first, { observed: 6, written: 6, skipped: 0, rejected: 0 });
  const envelope = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual(envelope.degraded, []);
  assert.equal(envelope.snapshot.seats.length, 1);
  assert.equal(envelope.snapshot.seats[0].accountId, envelope.snapshot.accounts[0].id);
  assert.equal(envelope.snapshot.accounts.length, 1);
  assert.equal(envelope.snapshot.accounts[0].status, 'verified');
  assert.equal(envelope.snapshot.accounts[0].windows[0].remaining.value, 12_500_000);
  assert.equal(envelope.snapshot.machines[0].health.value.cores, 8);
  assert.equal(envelope.snapshot.models[0].model, 'kimi-code/default');

  const rows = await f.pool.query(`SELECT kind,id,revision,source,row,grant_id,registered_by FROM dispatcher_evidence ORDER BY kind,id`);
  assert.deepEqual([...new Set(rows.rows.map(row => row.kind))].sort(), ['account', 'ledger', 'machine', 'model', 'seat']);
  assert.ok(rows.rows.every(row => row.grant_id === 'bridge' && row.registered_by === 'owner'));
  assert.deepEqual(Object.fromEntries(rows.rows.map(row => [row.kind, row.source])), {
    account: 'balances', ledger: 'balances', machine: 'machine-beats', model: 'discovery-catalog', seat: 'presence',
  });
  assert.equal(rows.rows.find(row => row.kind === 'ledger').row.availableBeforeReserve, null);
  assert.equal(rows.rows.find(row => row.kind === 'seat').row.lastTurnMs, nowMs - 2000);
  assert.equal(rows.rows.find(row => row.kind === 'seat').row.harness, 'crew');
  assert.equal(rows.rows.find(row => row.kind === 'seat').row.agent, 'kimi');
  assert.equal(rows.rows.find(row => row.kind === 'model' && row.row.invocation.value).row.invocation.value.seatId, 'kimi-9:trantor');
  assert.equal(rows.rows.find(row => row.kind === 'model' && row.row.invocation.value).row.invocation.value.harness, 'crew');

  assert.deepEqual(await bridge.tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM dispatcher_evidence`)).rows[0].n, 6);

  const restarted = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources,
    clock: () => nowMs });
  assert.deepEqual(await restarted.tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  assert.equal((await f.pool.query(`SELECT max(revision)::int AS revision FROM dispatcher_evidence`)).rows[0].revision, 1);

  nowMs += DEFAULT_POLICY.discoveryTtlMs + 1;
  const stale = await restarted.tick();
  assert.equal(stale.observed, 0);
  assert.equal(stale.written, 0);
  const expired = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual(expired.snapshot.accounts, []);
  assert.deepEqual(expired.snapshot.machines, []);
  assert.deepEqual(expired.snapshot.models, []);
  assert.deepEqual([...expired.degraded].sort(), ['account_unknown', 'machine_unknown', 'model_unknown', 'seat_unknown']);
});

pgTest('presence-only machine evidence registers under the existing machine grant contract', async t => {
  const nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', clock: () => nowMs,
    sources: { balances: () => [], machines: () => [], discovery: () => [], seats: () => [{
      kind: 'agent', session: 'Workstation-A:trantor', machine: 'Workstation-A', llm: 'claude',
      online: true, status: 'working', lastSeen: nowMs - 1000,
    }] } });
  assert.deepEqual(await bridge.tick(), { observed: 2, written: 2, skipped: 0, rejected: 0 });
  const rows = (await f.pool.query(`SELECT kind,source,source_ref FROM dispatcher_evidence ORDER BY kind`)).rows;
  assert.deepEqual(rows, [
    { kind: 'machine', source: 'machine-beats', source_ref: `presence:Workstation-A:${nowMs - 1000}` },
    { kind: 'seat', source: 'presence', source_ref: `presence:Workstation-A:trantor:${nowMs - 1000}` },
  ]);
  const current = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.equal(current.snapshot.machines[0].health.status, 'unknown');
  assert.equal(current.snapshot.machines[0].health.source, 'presence');
  assert.ok(!current.snapshot.degraded.includes('seat_unknown'));
});

pgTest('revoked bridge grant refuses writes and existing snapshot evidence ages to unknown', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources,
    clock: () => nowMs });
  assert.equal((await bridge.tick()).written, 6);

  await f.service.registerBridgeGrant('local', { ...bridgeGrant, revoked: true }, owner);
  // Unchanged envelopes stay off the lock (#15698); the first changed one meets the revocation.
  assert.deepEqual(await bridge.tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  data.seats[0].lastTurn.ts += 1;
  const refused = await bridge.tick();
  assert.equal(refused.written, 0);
  assert.ok(refused.rejected >= 1, JSON.stringify(refused));
  assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM dispatcher_evidence`)).rows[0].n, 6);
  const current = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  // #14735: a revoked grant turns the bridge off, which the snapshot names while the evidence is still fresh.
  assert.deepEqual(current.degraded, ['bridge_grant_missing']);

  nowMs += DEFAULT_POLICY.discoveryTtlMs + 1;
  assert.deepEqual(await bridge.tick(), { observed: 0, written: 0, skipped: 0, rejected: 0 });
  const expired = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.deepEqual(expired.snapshot.accounts, []);
  assert.deepEqual(expired.snapshot.machines, []);
  assert.deepEqual(expired.snapshot.models, []);
  assert.deepEqual([...expired.degraded].sort(), ['account_unknown', 'bridge_grant_missing', 'machine_unknown', 'model_unknown', 'seat_unknown']);
});

test('projected capacity and CLI list matching seats without exposing subjects', async t => {
  const nowMs = 2_000_000_000_000;
  const data = sourceData(nowMs);
  const matched = data.seats[0];
  data.seats.push({ ...matched, session: 'unknown:trantor',
    accountIdentity: { provider: 'codex', subject: null, reason: 'subject_unavailable:codex' } },
    { ...matched, session: 'private:other', project: 'other' });
  const evidence = buildEvidence({ ...data, orgId: 'local', nowMs });
  const records = kind => evidence.filter(row => row.kind === kind).map(row => row.record);
  for (const seat of records('seat')) SeatSchema.parse(seat);
  const snapshot = { id: 'fixture', asOfMs: nowMs, policyVersion: 'fixture', plannerVersion: 'fixture',
    accounts: records('account'), seats: records('seat'), machines: records('machine'), models: records('model'),
    readyQueue: [], projectScheduling: [], acceptedDependencies: [], degraded: [] };
  snapshot.accounts[0].subject = matched.accountIdentity.subject;
  const projected = projectSnapshot(snapshot, ['trantor']);
  assert.deepEqual(projected.snapshot.seats.map(seat => seat.id), ['kimi-9:trantor']);
  assert.equal(projected.snapshot.seats[0].accountId, snapshot.accounts[0].id);
  assert.deepEqual(projected.degraded, ['subject_unavailable:codex']);
  assert.ok(!JSON.stringify(projected).includes('private:other'));
  const stale = buildEvidence({ ...data, balances: data.balances.map(row => ({ ...row, ts: nowMs - DEFAULT_POLICY.balanceTtlMs })), orgId: 'local', nowMs });
  assert.equal(stale.find(row => row.kind === 'seat').record.accountBindingReason, 'subject_unmatched:openrouter');
  assert.ok(!JSON.stringify(projected).includes(matched.accountIdentity.subject));
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const output = join(root, '.agent-bus-out');
  mkdirSync(output, { recursive: true });
  const home = mkdtempSync(join(output, 'capacity-subject-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(projected));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, [join(root, 'bin/capacity.mjs'), '--version', '1', '--json'], {
      cwd: root, env: { ...drillEnv(), HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'),
        RELAY_URL: `http://127.0.0.1:${server.address().port}`, RELAY_SESSION: 'reader:trantor', RELAY_PROJECT: 'trantor' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('exit', code => resolve({ code, out, err }));
  });
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(JSON.parse(result.out).snapshot.seats.map(seat => seat.id), ['kimi-9:trantor']);
  assert.ok(!result.out.includes(matched.accountIdentity.subject));
  assert.doesNotMatch(result.out, /"s-[a-f0-9]{32}"/);

});

pgTest('changed presence fields at fixed source times conflict, then bridge observations recover across ticks and restarts', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const make = (service = f.service) => createEvidenceBridge({ service, orgId: 'local', grant: 'bridge', sources,
    clock: () => nowMs });
  assert.equal((await make().tick()).written, 6);
  const before = make().build(data);
  data.seats[0].online = false;
  nowMs += 1000;
  const after = make().build(data);
  for (const kind of ['machine', 'seat']) {
    const old = before.find(row => row.kind === kind);
    const changed = after.find(row => row.kind === kind);
    assert.equal(changed.observedAtMs, old.observedAtMs);
    if (kind === 'machine') {
      assert.equal(old.record.activeSeats, 1);
      assert.equal(changed.record.activeSeats, 0);
      assert.equal(changed.record.health.value.seatsRunning, 0);
    } else {
      assert.equal(old.record.busy, true);
      assert.equal(changed.record.busy, false);
    }
    await assert.rejects(f.service.registerEvidence('local', changed, { grant: 'bridge' }), { code: 'evidence_conflict' });
  }
  assert.deepEqual(await make().tick(), { observed: 6, written: 2, skipped: 4, rejected: 0 });
  nowMs += 1000;
  assert.deepEqual(await make().tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  const rows = (await f.pool.query(`SELECT kind,observed_at_ms,expires_at_ms,row FROM dispatcher_evidence
    WHERE kind IN ('machine','seat') AND revision=2 ORDER BY kind`)).rows;
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.equal(Number(row.observed_at_ms), nowMs - 1000);
    assert.equal(Number(row.expires_at_ms), after.find(e => e.kind === row.kind).expiresAtMs);
  }
  const restarted = createDispatcherOperations({ durableStore: new PgStore({ pool: f.pool }), orgId: 'local', clock: () => nowMs });
  // Restarted bridge recovers from stale source times without minting duplicate revisions for unchanged machine/seat beats (#15199).
  assert.deepEqual(await make(restarted).tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  nowMs += 1000;
  assert.deepEqual(await make(restarted).tick(), { observed: 6, written: 0, skipped: 6, rejected: 0 });
  data.seats[0].lastTurn.ts += 1;
  data.seats[0].accountIdentity = null;
  assert.equal((await make(restarted).tick()).rejected, 0);
  const latest = (await f.pool.query(`SELECT revision,row FROM dispatcher_evidence WHERE kind='seat' ORDER BY revision DESC LIMIT 1`)).rows[0];
  assert.equal(Number(latest.revision), 3);
  assert.equal(latest.row.lastTurnMs, data.seats[0].lastTurn.ts);
  assert.equal(latest.row.accountId, null);
  nowMs += DEFAULT_POLICY.discoveryTtlMs + 1;
  assert.deepEqual(await make(restarted).tick(), { observed: 0, written: 0, skipped: 0, rejected: 0 });
});

test('one rejected envelope leaves later writes running and logs once until recovery', async () => {
  let nowMs = 2_000_000_000_000;
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const logs = [];
  const writes = [];
  let rejectMachine = true;
  const service = { registerEvidenceBatch: async (_orgId, entries) => entries.map(({ envelope }) => {
    if (rejectMachine && envelope.kind === 'machine') return { error: { code: 'evidence_conflict' } };
    writes.push(envelope.kind);
    return { result: { replayed: false }, observedAtMs: envelope.observedAtMs };
  }) };

  const tick = () => createEvidenceBridge({ service, orgId: 'local', grant: 'bridge', sources,
    clock: () => nowMs, log: message => logs.push(message) }).tick();
  for (let i = 0; i < 3; i++) {
    // Accepted, unchanged envelopes are skipped after the first tick; the rejected one is retried every tick.
    assert.deepEqual(await tick(), i ? { observed: 6, written: 0, skipped: 5, rejected: 1 } : { observed: 6, written: 5, skipped: 0, rejected: 1 });
    nowMs++;
  }
  assert.equal(logs.length, 1);
  assert.match(logs[0], /machine:remotehost: evidence_conflict/);
  assert.equal(writes.filter(kind => kind === 'seat').length, 1);
  assert.equal(writes.filter(kind => kind === 'model').length, 2);
  rejectMachine = false;
  assert.equal((await tick()).rejected, 0);
  rejectMachine = true;
  data.machines[0].cpuPct += 1;
  assert.equal((await tick()).rejected, 1);
  assert.equal(logs.length, 2);
});

pgTest('49-envelope bridge measures lock holders, batches once, and survives capacity contention', async t => {
  const nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  data.seats = Array.from({ length: 44 }, (_, i) => ({ ...data.seats[0], session: `seat-${i}:trantor` }));
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const envelopes = buildEvidence({ ...data, orgId: 'local', nowMs });
  assert.equal(envelopes.length, 49);
  const samples = [];
  let caller = 'single-envelope';
  const locked = f.service.store.locked;
  f.service.store.locked = (orgId, operation) => {
    const label = caller;
    const queued = performance.now();
    return locked(orgId, async client => {
      const acquired = performance.now();
      try { return await operation(client); }
      finally { samples.push({ caller: label, waitMs: acquired - queued, heldMs: performance.now() - acquired }); }
    });
  };
  for (const envelope of envelopes) await f.service.registerEvidence('local', envelope, { grant: 'bridge' });
  assert.equal(samples.length, 49);
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources, clock: () => nowMs });
  await f.pool.query('DELETE FROM dispatcher_evidence');
  caller = 'bridge-batch';
  const before = samples.length;
  assert.deepEqual(await bridge.tick(), { observed: 49, written: 49, skipped: 0, rejected: 0 });
  assert.equal(samples.length - before, 1);
  caller = 'unchanged-tick';
  const unchangedBefore = samples.length;
  assert.deepEqual(await bridge.tick(), { observed: 49, written: 0, skipped: 49, rejected: 0 });
  assert.equal(samples.length - unchangedBefore, 0, 'an unchanged bridge tick must not take the admission lock (#15698)');
  caller = 'capacity';
  await f.service.capacity('local', { project: 'trantor' }, owner);
  for (const label of ['single-envelope', 'bridge-batch', 'capacity']) {
    const rows = samples.filter(row => row.caller === label);
    t.diagnostic(`${label}: locks=${rows.length}, heldTotalMs=${rows.reduce((n, row) => n + row.heldMs, 0).toFixed(1)}, heldMaxMs=${Math.max(...rows.map(row => row.heldMs)).toFixed(1)}`);
  }
  let acquired;
  const holding = new Promise(resolve => { acquired = resolve; });
  caller = 'slow-capacity';
  const holder = f.service.store.locked('local', async client => {
    acquired();
    await client.query('SELECT pg_sleep(0.30)');
  });
  await holding;
  data.seats.splice(0, data.seats.length,
    ...data.seats.map(seat => ({ ...seat, lastTurn: { ...seat.lastTurn, ts: seat.lastTurn.ts + 1 } })));
  await assert.rejects(bridge.tick(), { code: 'admission_busy' });
  await holder;
  const retried = await bridge.tick();
  assert.equal(retried.observed, 49);
  assert.equal(retried.rejected, 0);
  assert.ok(retried.written >= 44, `changed seats are written after contention clears: ${JSON.stringify(retried)}`);
  assert.deepEqual(await bridge.tick(), { observed: 49, written: 0, skipped: 49, rejected: 0 });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_evidence')).rows[0].n, 49 + retried.written);
});

pgTest('batch savepoints preserve valid evidence and audits while rollback leaves bridge retryable', async t => {
  const nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const envelopes = buildEvidence({ ...data, orgId: 'local', nowMs });
  const invalid = { ...envelopes[0], record: {} };
  const outcomes = await f.service.registerEvidenceBatch('local', [{ envelope: invalid },
    ...envelopes.map(envelope => ({ envelope }))], { grant: 'bridge' });
  assert.ok(outcomes[0].error);
  assert.equal(outcomes.slice(1).filter(outcome => outcome.result).length, 6);
  assert.equal((await f.pool.query("SELECT count(*)::int n FROM dispatcher_audit WHERE row->>'action'='evidence-registered'")).rows[0].n, 6);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_window_balances')).rows[0].n, 1);
  await f.pool.query('DELETE FROM dispatcher_evidence');
  const locked = f.service.store.locked;
  let abort = true;
  f.service.store.locked = (orgId, operation) => locked(orgId, async client => {
    const result = await operation(client);
    if (abort) throw Object.assign(new Error('admission_busy'), { code: 'admission_busy', status: 503 });
    return result;
  });
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources, clock: () => nowMs });
  await assert.rejects(bridge.tick(), { code: 'admission_busy' });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_evidence')).rows[0].n, 0);
  abort = false;
  let attempts = 0;
  f.service.store.locked = (orgId, operation) => locked(orgId, async client => {
    const result = await operation(client);
    if (++attempts === 1) throw Object.assign(new Error('serialization'), { code: '40001' });
    return result;
  });
  assert.equal((await bridge.tick()).written, 6);
  assert.equal(attempts, 2);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_evidence')).rows[0].n, 6);
  assert.equal((await f.pool.query("SELECT count(*)::int n FROM dispatcher_audit WHERE row->>'action'='evidence-registered'")).rows[0].n, 12);
});

test('machine adapter versions come only from fresh online runner reports, with or without health beats', () => {
  const nowMs = 2_000_000_000_000;
  const runner = { session: 'codex-8:p', machine: 'remotehost', kind: 'agent', online: true, llm: 'codex',
    lastSeen: nowMs - 1000, adapterVersion: 'crew-v3' };
  const seats = [runner, { ...runner, session: 'kimi-9:p' },
    { ...runner, session: 'older:p', adapterVersion: 'crew-v2' },
    { ...runner, session: 'stale:p', lastSeen: nowMs - DEFAULT_POLICY.machineTtlMs, adapterVersion: 'stale-v1' },
    { ...runner, session: 'offline:p', online: false, adapterVersion: 'offline-v1' },
    { ...runner, session: 'owner:p', kind: 'orch', adapterVersion: 'owner-v1' },
    { ...runner, session: 'old-runner:p', adapterVersion: undefined, hookVersion: '0.18.159' }];
  for (const machines of [[], [{ machine: 'remotehost', ts: nowMs }]]) {
    const records = buildEvidence({ orgId: 'org', nowMs, seats, machines });
    assert.deepEqual(records.find(row => row.kind === 'machine').record.adapterVersions, ['crew-v2', 'crew-v3']);
  }
  const old = buildEvidence({ orgId: 'org', nowMs, seats: [seats.at(-1)] });
  assert.deepEqual(old.find(row => row.kind === 'machine').record.adapterVersions, []);
});

test('a fresh observed attempt supplies default-model evidence bound to its seat and billing account', () => {
  const nowMs = 2_000_000_000_000;
  const data = sourceData(nowMs);
  data.seats[0].model = '';
  data.seats[0].lastTurn.attemptId = 'kimi-9:trantor:1796483834903:357';
  data.seats[0].lastTurn.effort = 'default';
  const evidence = buildEvidence({ ...data, orgId: 'local', nowMs });
  const account = evidence.find(row => row.kind === 'account').record;
  const model = evidence.find(row => row.kind === 'model' && row.record.model === null).record;
  assert.equal(model.provider, account.provider);
  assert.equal(model.accountId, account.id);
  assert.deepEqual(model.efforts, ['default']);
  assert.deepEqual(model.liveUse, { seatId: 'kimi-9:trantor', harness: 'crew', attemptId: data.seats[0].lastTurn.attemptId });
  delete data.seats[0].lastTurn.attemptId;
  const legacy = buildEvidence({ ...data, orgId: 'local', nowMs }).find(row => row.kind === 'model' && row.record.model === null);
  assert.deepEqual(legacy.record.liveUse, { seatId: 'kimi-9:trantor', harness: 'crew' });
});

pgTest('adapter version survives PG write and reload; additive migration leaves old peers unknown', async t => {
  const f = await integrationDatabase(t, () => 2_000_000_000_000);
  const store = new PgStore({ pool: f.pool });
  await store.init();
  await store.touchPeer('local', 'codex-8:p', { project: 'p', adapterVersion: 'crew-v3', lastSeen: 10 });
  await store.touchPeer('local', 'codex-8:p', { project: 'p', lastSeen: 11 });
  await f.pool.query("INSERT INTO peers(org_id,session,project) VALUES('local','old:p','p')");
  const restarted = new PgStore({ pool: f.pool });
  const loaded = await restarted.loadSnapshot('local');
  assert.equal(loaded.peers['codex-8:p'].adapterVersion, 'crew-v3');
  assert.equal(loaded.peers['old:p'].adapterVersion, null);
  assert.equal((await f.pool.query("SELECT is_nullable,column_default FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='peers' AND column_name='adapter_version'")).rows[0].column_default, null);
  assert.equal((await f.pool.query("SELECT session,model,account_identity FROM peers WHERE session='old:p'")).rowCount, 1);
});

pgTest('unchanged machine and seat beats refresh freshness without writing revisions or audit rows; changed beats write both', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const data = sourceData(nowMs);
  const sources = Object.fromEntries(Object.entries(data).map(([key, value]) => [key, () => value]));
  const bridge = createEvidenceBridge({ service: f.service, orgId: 'local', grant: 'bridge', sources, clock: () => nowMs });

  const counts = async () => ({
    evidence: (await f.pool.query(`SELECT kind,count(*)::int AS rows,max(revision)::int AS rev FROM dispatcher_evidence
      WHERE kind IN ('machine','seat') GROUP BY kind ORDER BY kind`)).rows,
    audits: (await f.pool.query(`SELECT row->>'kind' AS kind,count(*)::int AS n FROM dispatcher_audit
      WHERE row->>'action'='evidence-registered' AND row->>'kind' IN ('machine','seat') GROUP BY 1 ORDER BY 1`)).rows,
  });

  const firstBeatMs = data.seats[0].lastSeen;
  assert.deepEqual(await bridge.tick(), { observed: 6, written: 6, skipped: 0, rejected: 0 });
  assert.deepEqual(await counts(), {
    evidence: [{ kind: 'machine', rows: 1, rev: 1 }, { kind: 'seat', rows: 1, rev: 1 }],
    audits: [{ kind: 'machine', n: 1 }, { kind: 'seat', n: 1 }],
  });

  for (let i = 1; i <= 4; i++) {
    nowMs += 40_000;
    data.machines[0].ts = nowMs - 1000;
    data.seats[0].lastSeen = nowMs - 1000;
    const tick = await bridge.tick();
    assert.equal(tick.written, 0);
    assert.equal(tick.rejected, 0);
  }
  assert.deepEqual(await counts(), {
    evidence: [{ kind: 'machine', rows: 1, rev: 1 }, { kind: 'seat', rows: 1, rev: 1 }],
    audits: [{ kind: 'machine', n: 1 }, { kind: 'seat', n: 1 }],
  });

  const cap = await f.service.capacity('local', { project: 'trantor' }, { pubkey: 'reader' });
  assert.equal(cap.snapshot.machines.length, 1);
  assert.equal(cap.snapshot.machines[0].health.observedAtMs, nowMs - 1000);
  assert.equal(cap.snapshot.seats.length, 1);
  assert.equal(cap.snapshot.seats[0].lastBeatMs, nowMs - 1000);
  assert.ok(!cap.degraded.includes('machine_unknown') && !cap.degraded.includes('seat_unknown'));

  const storedSeat = (await f.pool.query(`SELECT observed_at_ms,row FROM dispatcher_evidence WHERE kind='seat'`)).rows;
  assert.equal(storedSeat.length, 1);
  assert.equal(storedSeat[0].row.lastBeatMs, firstBeatMs);
  assert.equal(Number(storedSeat[0].observed_at_ms), nowMs - 1000);
  const calibrated = calibrateQuotaRates({
    accounts: [],
    seatHistory: storedSeat.map(r => r.row),
    turns: [{ id: 'turn-mid', ts: firstBeatMs + 20_000, project: 'trantor', persona: 'kimi-9',
      usage: { input: 1000, output: 500 } }],
    nowMs,
  });
  assert.equal(calibrated.turnsAttributed, 1);
  assert.deepEqual(calibrated.turnExcluded, {});

  nowMs += 40_000;
  data.machines[0].ts = nowMs - 1000;
  data.machines[0].cpuPct = 55;
  data.seats[0].lastSeen = nowMs - 1000;
  data.seats[0].status = 'idle';
  const changed = await bridge.tick();
  assert.equal(changed.written, 2);
  assert.equal(changed.rejected, 0);
  assert.deepEqual(await counts(), {
    evidence: [{ kind: 'machine', rows: 2, rev: 2 }, { kind: 'seat', rows: 2, rev: 2 }],
    audits: [{ kind: 'machine', n: 2 }, { kind: 'seat', n: 2 }],
  });
});

pgTest('normalized beat comparison ignores unordered array order, keeps replay/conflict strict, and preserves non-beat kinds', async t => {
  let nowMs = 2_000_000_000_000;
  const f = await integrationDatabase(t, () => nowMs);
  await f.service.registerBridgeGrant('local', bridgeGrant, owner);
  const actor = { grant: 'bridge' };

  const machineAt = (ts, overrides = {}) => ({
    kind: 'machine', id: 'host-a', source: 'machine-beats', sourceRef: `machine-beats:host-a:${ts}`,
    observedAtMs: ts, expiresAtMs: ts + DEFAULT_POLICY.machineTtlMs,
    record: {
      id: 'host-a',
      health: { value: { cores: 8, cpuPct: 10, memUsed: 100, memTotal: 1000, memPressurePct: 10,
        swapUsed: 0, swapTotal: 100, diskFree: 500, diskTotal: 1000, seatsRunning: 1 },
      observedAtMs: ts, receivedAtMs: nowMs, source: 'machine-beats', status: 'ok', reason: null, sourceRevision: String(ts) },
      tools: ['git', 'node'], credentialBindings: ['acct-a', 'acct-b'],
      maxSeats: 4, activeSeats: 1, adapterVersions: ['crew-v2', 'crew-v3'],
      ...overrides,
    },
  });

  const seatAt = (ts, overrides = {}) => ({
    kind: 'seat', id: 'codex-1:trantor', source: 'presence', sourceRef: `presence:codex-1:trantor:${ts}`,
    observedAtMs: ts, expiresAtMs: ts + DEFAULT_POLICY.machineTtlMs,
    record: {
      id: 'codex-1:trantor', project: 'trantor', machine: 'host-a', accountId: 'acct-a',
      accountBindingReason: null, harness: 'crew', agent: 'codex', model: 'gpt-5.4',
      busy: false, lastBeatMs: ts, lastTurnMs: null,
      ...overrides,
    },
  });

  assert.deepEqual(await f.service.registerEvidence('local', machineAt(nowMs), actor), { id: 'host-a', revision: 1, replayed: false });
  assert.deepEqual(await f.service.registerEvidence('local', seatAt(nowMs), actor), { id: 'codex-1:trantor', revision: 1, replayed: false });

  nowMs += 30_000;
  const reorderedMachine = machineAt(nowMs, {
    tools: ['node', 'git'], credentialBindings: ['acct-b', 'acct-a'], adapterVersions: ['crew-v3', 'crew-v2'],
  });
  assert.deepEqual(await f.service.registerEvidence('local', reorderedMachine, actor), { id: 'host-a', revision: 1, replayed: true });
  assert.deepEqual(await f.service.registerEvidence('local', seatAt(nowMs), actor), { id: 'codex-1:trantor', revision: 1, replayed: true });
  assert.deepEqual(await f.service.registerEvidence('local', seatAt(nowMs), actor), { id: 'codex-1:trantor', revision: 1, replayed: true });
  await assert.rejects(f.service.registerEvidence('local', seatAt(nowMs, { busy: true }), actor), { code: 'evidence_conflict' });
  await assert.rejects(f.service.registerEvidence('local', seatAt(nowMs - 1), actor), { code: 'evidence_stale' });

  const accountAt = ts => ({
    kind: 'account', id: 'acct-a', source: 'balances', sourceRef: `balances:codex:${ts}`,
    observedAtMs: ts, expiresAtMs: ts + DEFAULT_POLICY.balanceTtlMs,
    record: { id: 'acct-a', provider: 'codex', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [] },
  });
  assert.deepEqual(await f.service.registerEvidence('local', accountAt(nowMs - 30_000), actor), { id: 'acct-a', revision: 1, replayed: false });
  assert.deepEqual(await f.service.registerEvidence('local', accountAt(nowMs), actor), { id: 'acct-a', revision: 2, replayed: false });

  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE kind='machine'")).rows[0].n, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE kind='seat'")).rows[0].n, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE kind='account'")).rows[0].n, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE row->>'action'='evidence-registered'")).rows[0].n, 4);

  nowMs += 30_000;
  const rebindAt = nowMs;
  assert.deepEqual(await f.service.registerEvidence('local', seatAt(rebindAt, { accountId: 'acct-b' }), actor),
    { id: 'codex-1:trantor', revision: 2, replayed: false });
  nowMs += 30_000;
  assert.deepEqual(await f.service.registerEvidence('local', seatAt(nowMs, { accountId: 'acct-b' }), actor),
    { id: 'codex-1:trantor', revision: 2, replayed: true });
  const seatHistory = (await f.pool.query("SELECT row FROM dispatcher_evidence WHERE kind='seat' ORDER BY revision")).rows.map(r => r.row);
  const attribution = calibrateQuotaRates({
    accounts: ['acct-a', 'acct-b'].map(id => ({ id, provider: 'codex', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [] })),
    seatHistory,
    turns: [
      { id: 'before-rebind', ts: rebindAt - 45_000, project: 'trantor', persona: 'codex-1', usage: { input: 100, output: 10 } },
      { id: 'after-rebind', ts: rebindAt + 10_000, project: 'trantor', persona: 'codex-1', usage: { input: 100, output: 10 } },
    ],
    nowMs,
  });
  assert.equal(attribution.accounts.find(a => a.accountId === 'acct-a').turnsAttributed, 1);
  assert.equal(attribution.accounts.find(a => a.accountId === 'acct-b').turnsAttributed, 1);

  assert.deepEqual(await f.service.registerEvidence('local', { ...machineAt(nowMs), source: 'machine-beat', expectedRevision: 1 }, owner),
    { id: 'host-a', revision: 2 });
  nowMs += 30_000;
  assert.deepEqual(await f.service.registerEvidence('local', { ...machineAt(nowMs), source: 'machine-beat', expectedRevision: 2 }, owner),
    { id: 'host-a', revision: 2 });
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE kind='machine'")).rows[0].n, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_evidence WHERE kind='seat'")).rows[0].n, 2);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE row->>'action'='evidence-registered'")).rows[0].n, 6);
});
