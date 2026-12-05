import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISPATCHER_INTEGRATION_SQL } from '../../lib/store-contract.mjs';
import { captureShadow, createRolloutOperations, createShadowScheduler, SHADOW_INTERVAL_MS } from '../../lib/dispatcher/rollout.mjs';
import { requireRole } from '../../lib/dispatcher/operations.mjs';
import { createPolicy } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { routeDispatcherOperations } from '../../hub/routes/dispatcher-operations.mjs';
import { fixture, NOW } from './b5-fixture.mjs';
import { pgTest } from './pg-fixture.mjs';

const owner = { pubkey: 'owner' };
const grant = { grantId: 'shadow', projects: ['p'], expiresAtMs: null, revoked: false };
async function runtime(t, intervalMs = SHADOW_INTERVAL_MS) {
  const f = await fixture(t);
  await f.pool.query('CREATE TABLE tasks(org_id text,id bigint,project text,title text)');
  await f.pool.query(DISPATCHER_INTEGRATION_SQL);
  const { hash: _hash, ...raw } = f.policy;
  const policy = createPolicy({ ...raw, version: 'shadow', modeByProject: { p: 'shadow', q: 'off' }, shadowIntervalMs: intervalMs });
  await f.pool.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4)', ['org', policy.version, policy.hash, policy]);
  await f.pool.query("INSERT INTO dispatcher_authority_state VALUES('org',1,'shadow')");
  const { id: _id, hash: _snapshotHash, ...rawSnapshot } = f.snapshot;
  const snapshot = createSnapshot({ ...rawSnapshot, policyVersion: policy.version, readyQueue: [] });
  const service = { store: f.store, readAdvice: async () => ({ policy, snapshot }) };
  Object.assign(service, createRolloutOperations({ service, requireRole, clock: f.clock,
    advisorWorld: async () => ({ profile: {}, registry: { models: {} }, caps: {}, roster: {}, agents: [], scrooge: false, record: {} }) }));
  const logs = [];
  const tick = createShadowScheduler({ service, orgId: 'org', clock: f.clock, log: line => logs.push(line) });
  return { ...f, service, tick, logs };
}

pgTest('scheduler requires a distinct owner grant and records durable read-only ticks at the policy interval', async t => {
  const f = await runtime(t, 60_000);
  await assert.rejects(f.service.registerShadowGrant('org', grant, f.actor), { code: 'permission_denied' });
  await f.pool.query('INSERT INTO dispatcher_bridge_grants VALUES($1,$2,$3,NULL,NULL,$4)',
    ['org', 'evidence-only', 'owner', { scope: 'org', kinds: ['seat'], sources: ['presence'] }]);
  await f.tick();
  assert.match(f.logs[0], /shadow_grant_missing/);
  await f.service.registerShadowGrant('org', grant, owner);
  f.setNow(NOW + 30_000);
  const before = (await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_decisions')).rows[0].n;
  await f.tick();
  let rows = (await f.pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='rollout-shadow'")).rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].row.approvedBy, owner.pubkey);
  assert.equal(rows[0].row.grantId, grant.grantId);
  assert.deepEqual(rows[0].row.comparisons, []);
  await f.tick();
  const restarted = createShadowScheduler({ service: f.service, orgId: 'org', clock: f.clock, log: () => {} });
  await restarted();
  f.setNow(NOW + 90_000);
  await restarted();
  rows = (await f.pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='rollout-shadow'")).rows;
  assert.equal(rows.length, 2);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_decisions')).rows[0].n, before);
  for (const table of ['dispatcher_attempts', 'dispatcher_outbox']) {
    assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
  }
});

pgTest('each tick checks project, revocation, expiry and the approving owner; manual ticks remain owner-only', async t => {
  const f = await runtime(t, 1000);
  await f.service.registerShadowGrant('org', { ...grant, projects: ['q'] }, owner);
  assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, 'shadow_grant_wrong_project');
  for (const [change, expected] of [
    [{ revoked: true }, 'shadow_grant_revoked'],
    [{ expiresAtMs: NOW }, 'shadow_grant_expired'],
  ]) {
    await f.service.registerShadowGrant('org', { ...grant, ...change }, owner);
    assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, expected);
  }
  await f.service.registerShadowGrant('org', grant, owner);
  await f.service.scheduledShadowTick('org', 'p');
  f.setNow(NOW + 1000);
  await f.service.registerShadowGrant('org', { ...grant, revoked: true }, owner);
  assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, 'shadow_grant_revoked');
  await f.service.registerShadowGrant('org', { ...grant, expiresAtMs: NOW + 1001 }, owner);
  f.setNow(NOW + 1001);
  assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, 'shadow_grant_expired');
  await f.service.registerShadowGrant('org', grant, owner);
  await f.pool.query("UPDATE identities SET scopes='{}' WHERE pubkey='owner'");
  assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, 'shadow_grant_owner_revoked');
  await f.pool.query("UPDATE identities SET scopes='{\"*\":\"owner\"}',revoked_at=1 WHERE pubkey='owner'");
  assert.equal((await f.service.scheduledShadowTick('org', 'p')).skipped, 'shadow_grant_owner_revoked');
  await f.pool.query("UPDATE identities SET revoked_at=NULL WHERE pubkey='owner'");
  await f.service.registerShadowGrant('org', { ...grant, revoked: true }, owner);
  const manual = await f.service.shadowTick('org', { project: 'p' }, owner);
  assert.equal(manual.grantId, undefined);
  await assert.rejects(f.service.shadowTick('org', { project: 'p' }, f.actor), { code: 'permission_denied' });
});

test('scheduler backs off contention, isolates projects and logs once per episode', async () => {
  let now = 0;
  let busy = true;
  const calls = [];
  const logs = [];
  const service = {
    shadowProjects: async () => ['p', 'q'].map(project => ({ project, policyVersion: 'v1' })),
    scheduledShadowTick: async (_org, project) => {
      calls.push([project, now]);
      if (project === 'p' && busy) throw Object.assign(new Error('busy'), { code: 'admission_busy' });
      return { nextAtMs: now + 1000 };
    },
  };
  const tick = createShadowScheduler({ service, orgId: 'org', clock: () => now, log: line => logs.push(line) });
  await tick();
  now = 999; await tick();
  assert.equal(calls.length, 2);
  now = 1000; await tick();
  now = 2000; await tick();
  assert.deepEqual(calls.filter(([project]) => project === 'p').map(([, at]) => at), [0, 1000]);
  assert.equal(logs.length, 1);
  busy = false; now = 3000; await tick();
  busy = true; now = 4000; await tick();
  assert.equal(logs.length, 2);
});

test('scheduler coalesces overlapping calls and logs missing authority once until recovery', async () => {
  let release;
  let now = 0;
  const logs = [];
  let calls = 0;
  const service = { shadowProjects: async () => [{ project: 'p', policyVersion: 'v1' }],
    scheduledShadowTick: async () => { calls++; await new Promise(resolve => { release = resolve; }); return { skipped: 'shadow_grant_missing' }; } };
  const tick = createShadowScheduler({ service, orgId: 'org', clock: () => now, log: line => logs.push(line) });
  const first = tick();
  await Promise.resolve();
  await tick();
  assert.equal(calls, 1);
  release(); await first;
  now = 30_000;
  const second = tick(); await Promise.resolve(); release(); await second;
  assert.equal(logs.length, 1);
});

test('shadow grant registration route requires authenticated dispatch service', async () => {
  const calls = [];
  const invoke = auth => routeDispatcherOperations({ req: { method: 'POST' }, res: {}, q: {}, P: '/dispatcher/shadow-grants', auth,
    ctx: { AUTH_MODE: 'enforce', body: async () => grant, json: (_res, status, body) => ({ status, body }),
      dispatcher: { orgId: () => 'org', registerShadowGrant: async (...args) => { calls.push(args); return grant; } } } });
  assert.equal((await invoke(null)).status, 403);
  assert.equal((await invoke({ ok: true, pubkey: 'owner', identity: {} })).status, 200);
  assert.deepEqual(calls, [['org', grant, owner]]);
});

pgTest('legacy executor types bind unique crew seats and compare multiple matches at CLI level', async t => {
  const f = await fixture(t, { count: 2 });
  const { hash: _policyHash, ...rawPolicy } = f.policy;
  const policy = createPolicy({ ...rawPolicy, modeByProject: { p: 'shadow' } });
  const { id: _id, hash: _hash, ...rawSnapshot } = f.snapshot;
  const seats = rawSnapshot.seats.map(seat => ({ ...seat, project: 'p', agent: 'codex' }));
  const world = { profile: {}, registry: { models: {} }, caps: {},
    roster: { codex: { session: 'codex', cli: 'codex', provider: 'provider' } },
    agents: ['codex'], scrooge: false, record: {} };
  const capture = sourceSeats => {
    const snapshot = createSnapshot({ ...rawSnapshot, seats: sourceSeats });
    return captureShadow({ snapshot, policy, cards: snapshot.readyQueue,
      packages: snapshot.readyQueue.map(card => ({ title: 'work', difficulty: card.difficulty, kind: card.kind })), world });
  };
  const multiple = capture(seats);
  assert.equal(multiple.companion.mapping.version, 2);
  assert.equal(multiple.companion.mapping.bindings.codex.matchBy, 'cli');
  assert.equal(multiple.companion.mapping.bindings.codex.seats.length, 2);
  assert.ok(multiple.comparisons.every(row => row.category === 'agreement'));
  assert.equal(capture([seats[0], { ...seats[1], agent: 'kimi' }]).companion.mapping.bindings.codex.seatId, 'seat-0');
  assert.ok(capture(seats.map(seat => ({ ...seat, project: 'other' }))).comparisons.every(row => row.category === 'not-comparable'));
});

test('policy changes reschedule shadow ticks and discovery contention logs once while backing off', async () => {
  let now = 0;
  let busy = true;
  let version = 'old';
  let reads = 0;
  let ticks = 0;
  const logs = [];
  const service = { shadowProjects: async () => {
    reads++;
    if (busy) throw Object.assign(new Error('busy'), { code: 'admission_busy' });
    return [{ project: 'p', policyVersion: version }];
  }, scheduledShadowTick: async () => { ticks++; return { nextAtMs: now + 30_000 }; } };
  const tick = createShadowScheduler({ service, orgId: 'org', clock: () => now, log: line => logs.push(line) });
  await tick(); now = 999; await tick();
  assert.equal(reads, 1);
  now = 1000; await tick();
  assert.equal(logs.length, 1);
  busy = false; now = 3000; await tick();
  assert.equal(ticks, 1);
  version = 'new'; await tick();
  assert.equal(ticks, 2);
});
