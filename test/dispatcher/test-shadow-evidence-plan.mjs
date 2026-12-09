import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { buildEvidence } from '../../lib/dispatcher/evidence-bridge.mjs';
import { providerSubject } from '../../lib/dispatcher/accounts.mjs';
import { createPolicy, DEFAULT_POLICY, verifyPolicy } from '../../lib/dispatcher/policy.mjs';
import { draftPolicy } from '../../lib/dispatcher/policy-draft.mjs';
import { plan, nextAdmission } from '../../lib/dispatcher/planner.mjs';
import { ModelEvidenceSchema } from '../../lib/dispatcher/schemas.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { CREW_ADAPTER_VERSION } from '../../lib/dispatcher/harness/contract.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

const nowMs = 1_796_486_400_000;
const capacity = { remotehost: 6, 'Workstation-A': 2 };
const capacitySource = 'operator, 2026-12-05';
const owner = { pubkey: 'owner' };
const identities = [
  ['codex-8', 'codex', 'remotehost', null],
  ['kimi-9', 'kimi', 'remotehost', null],
  ['glm-5', 'zai', 'remotehost', 'zai/glm-5'],
  ['claude-4', 'claude', 'Workstation-A', null],
];

function policyWith(policy, changes) {
  const { hash: _hash, ...raw } = policy;
  return createPolicy({ ...raw, ...changes });
}

function inputs() {
  const seats = identities.map(([persona, provider, machine, model]) => ({
    session: `${persona}:trantor`, project: 'trantor', kind: 'agent', machine,
    llm: persona.split('-')[0], model, online: true, status: 'idle', lastSeen: nowMs - 1000,
    accountIdentity: { provider, subject: providerSubject({ provider, loginId: persona }) },
    adapterVersion: CREW_ADAPTER_VERSION,
    lastTurn: { ts: nowMs - 2000, model: model ?? `${provider}-recorded-model`, outcome: 'completed' },
  }));
  const balances = seats.map(seat => ({ machine: seat.machine, ts: nowMs - 1000,
    entries: [{ ...seat.accountIdentity, kind: 'prepaid', remaining: 20, currency: 'USD' }] }));
  const machines = Object.keys(capacity).map(machine => ({ machine, ts: nowMs - 1000,
    cores: 8, cpuPct: 10, memUsed: 2_000_000_000, memTotal: 16_000_000_000,
    memPressurePct: 15, diskFree: 50_000_000_000, diskTotal: 100_000_000_000 }));
  const qualityPriors = seats.map(seat => {
    const prior = { provider: seat.accountIdentity.provider,
    harness: 'crew', model: seat.model, effort: 'default', kind: '*', difficulty: 'medium',
    durationMs: 1000, tokenEstimate: 1000, capabilityScorePpm: 500_000,
    successPseudoCount: 0, failurePseudoCount: 0, priceVersion: 'fixture-rates',
    source: 'fixture-measurement', sourceDateMs: nowMs - 2000,
    rates: { usdMicrosPerMTok: 1_000_000, quotaMillionthsPerMTok: null },
      rateSource: 'fixture-billing', rateAsOfMs: nowMs - 2000 };
    if (seat.model === null) prior.seatId = seat.session;
    return prior;
  });
  const policy = policyWith(DEFAULT_POLICY, { version: 'operator-capacity', modeByProject: { trantor: 'shadow' },
    machineLimits: { ...DEFAULT_POLICY.machineLimits, maxSeatsByMachine: capacity, maxSeatsSource: capacitySource },
    qualityPriors });
  const turns = seats.flatMap(seat => Array.from({ length: 5 }, (_, i) => ({
    id: `${seat.session}-${i}`, project: 'trantor', persona: seat.session.split(':')[0],
    agent: seat.llm, model: seat.lastTurn.model, ts: nowMs - 2000 - i, card: 14788,
    duration_ms: 60_000 + i, usage: { input: 1000 + i, output: 100 }, outcome: 'completed', exit: 0,
  })));
  return { seats, balances, machines, discovery: [], policy, turns };
}

async function fixture(t, data) {
  const connection = await postgresConnection();
  const schema = `shadow_plan_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { ...owner, kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  const evidenceSources = Object.fromEntries(['balances', 'machines', 'seats', 'discovery'].map(key => [key, () => data[key]]));
  const service = createDispatcherOperations({ durableStore, orgId: 'local', clock: () => nowMs, evidenceSources });
  await service.activatePolicy('local', { expectedVersion: null, policy: data.policy,
    reason: 'operator capacity', approvalId: 'fixture-operator' }, owner);
  await service.registerBridgeGrant('local', { grantId: 'bridge', scope: 'org', revoked: false,
    kinds: ['card', 'account-window', 'machine', 'seat', 'model'],
    sources: ['board', 'balances', 'machine-beats', 'presence', 'discovery-catalog'] }, owner);
  await service.registerEvidence('local', { kind: 'projectSchedule', id: 'trantor', source: 'owner', expectedRevision: 0,
    sourceRef: 'fixture-order', observedAtMs: nowMs, expiresAtMs: nowMs + 60_000,
    record: { project: 'trantor', sidebarIndex: 0, priorityRevision: 1, deadlineMs: null,
      readySinceMs: nowMs - 10_000, fairnessWaitSinceMs: nowMs - 10_000 } }, owner);
  for (let i = 0; i < 14; i++) {
    await durableStore.upsertTask('local', { id: 14788 + i, project: 'trantor', title: 'Inspect planned assignment',
      status: 'todo', difficulty: 'medium', created: nowMs - 10_000, updated: nowMs - 10_000,
      deps: [], history: [], drill: 'Observe the assignment on the board' });
  }
  await service.tick();
  await service.store.locked('local', client => service.readAdvice(client, { orgId: 'local', request: {} }));
  const snapshot = (await pool.query('SELECT row FROM dispatcher_snapshots ORDER BY as_of_ms DESC LIMIT 1')).rows[0].row;
  return { pool, snapshot };
}

pgTest('stored bridge snapshot plus draft assigns actual crew seats and serializes shadow repository work', async t => {
  const data = inputs();
  const { pool, snapshot } = await fixture(t, data);
  assert.equal(snapshot.readyQueue.length, 14);
  assert.deepEqual(snapshot.machines.map(machine => [machine.id, machine.maxSeats]).sort(), Object.entries(capacity).sort());
  const result = draftPolicy({ policy: data.policy, snapshot, turns: data.turns,
    project: 'trantor', createdBy: 'owner', nowMs });
  assert.equal(result.policy.placementByKind.default, 'remotehost');
  assert.deepEqual(result.summary.placement.excludedSeats, ['claude-4:trantor']);
  assert.deepEqual(result.summary.machineCapacity, { maxSeatsByMachine: capacity, source: capacitySource });
  assert.deepEqual(result.policy.machineLimits, data.policy.machineLimits);
  const policy = policyWith(result.policy, { version: snapshot.policyVersion, plannerVersion: snapshot.plannerVersion });
  const input = { snapshot, policy, cards: snapshot.readyQueue };
  const decision = plan(input);
  const selected = decision.assignments.filter(row => row.candidate);
  assert.equal(selected.length, 1, 'project tree writes serialize within the batch');
  assert.equal(selected[0].candidate.machine, 'remotehost');
  assert.deepEqual([...new Set(selected[0].eligible.map(row => row.seatId))].sort(),
    ['codex-8:trantor', 'glm-5:trantor', 'kimi-9:trantor']);
  assert.equal(decision.waiting.length, 13);
  assert.ok(decision.waiting.every(row => row.reasons.includes('resource_conflict')));
  assert.ok(decision.waiting.every(row => !row.reasons.some(reason =>
    ['credential_missing', 'machine_full', 'model_evidence_unknown', 'resource_scope_unknown'].includes(reason))));
  for (const card of snapshot.readyQueue) {
    const { id: _id, hash: _hash, ...raw } = snapshot;
    const single = plan({ ...input, snapshot: createSnapshot({ ...raw, readyQueue: [card] }), cards: [card] });
    assert.equal(single.assignments.filter(row => row.candidate).length, 1);
    assert.equal(single.waiting.length, 0);
    assert.deepEqual(card.resources, [{ repoId: 'trantor', kind: 'tree', key: '.', mode: 'write' }]);
  }
  assert.equal(nextAdmission(input), null);
  assert.equal((await pool.query('SELECT count(*)::int n FROM dispatcher_attempts')).rows[0].n, 0);
});

test('capacity is explicit, exact-machine keyed, and credentials require fresh bound live runners', () => {
  const data = inputs();
  const build = changes => buildEvidence({ ...data, orgId: 'local', nowMs, ...changes });
  const machine = rows => rows.find(row => row.kind === 'machine' && row.id === 'remotehost').record;
  assert.equal(machine(build({})).maxSeats, 6);
  assert.equal(machine(build({ policy: DEFAULT_POLICY })).maxSeats, 0);
  const wrongCase = policyWith(data.policy, { machineLimits: { ...data.policy.machineLimits, maxSeatsByMachine: { REMOTEHOST: 99 } } });
  assert.equal(machine(build({ policy: wrongCase })).maxSeats, 0);
  assert.equal(machine(build({})).credentialBindings.length, 3);
  for (const change of [{ online: false }, { accountIdentity: null }, { lastSeen: nowMs - data.policy.machineTtlMs }]) {
    const seats = data.seats.map(seat => ({ ...seat, ...change }));
    assert.deepEqual(machine(build({ seats })).credentialBindings, []);
  }
  const noBeats = build({ machines: [] }).filter(row => row.kind === 'machine');
  assert.ok(noBeats.every(row => row.record.health.status === 'unknown'));
  assert.equal(machine(noBeats).maxSeats, 6);
  const lowercaseBeat = build({ machines: data.machines.map(row => ({ ...row, machine: row.machine.toLowerCase() })) });
  const mac = lowercaseBeat.find(row => row.kind === 'machine' && row.id === 'Workstation-A').record;
  assert.equal(mac.maxSeats, 2);
  assert.equal(mac.credentialBindings.length, 1);
  assert.equal(verifyPolicy(DEFAULT_POLICY).hash, 'sha256:8520e6f7e1f530b54ce0f80b58233d6901bc6f5b51f676dcd23dec622029d4ef');
});

pgTest('an unconfigured capacity remains machine_full in a stored snapshot and its draft', async t => {
  const data = inputs();
  data.policy = policyWith(data.policy, { machineLimits: DEFAULT_POLICY.machineLimits,
    placementByKind: { default: 'remotehost' } });
  const { snapshot } = await fixture(t, data);
  const result = draftPolicy({ policy: data.policy, snapshot, turns: data.turns,
    project: 'trantor', createdBy: 'owner', nowMs });
  const policy = policyWith(result.policy, { version: snapshot.policyVersion });
  const decision = plan({ snapshot, policy, cards: snapshot.readyQueue });
  assert.equal(decision.assignments.filter(row => row.candidate).length, 0);
  assert.ok(decision.waiting.every(row => row.reasons.includes('machine_full')));
  assert.deepEqual(result.summary.machineCapacity, { maxSeatsByMachine: {}, source: null });
  assert.equal(Object.hasOwn(result.policy.machineLimits, 'maxSeatsByMachine'), false);
});

test('legacy default turns and named invocations use bound billing accounts, never model-name guesses', () => {
  const data = inputs();
  const build = seats => buildEvidence({ ...data, seats, orgId: 'local', nowMs }).filter(row => row.kind === 'model');
  const models = build(data.seats);
  const defaults = models.filter(row => row.record.model === null);
  assert.equal(defaults.length, 3);
  for (const row of defaults) {
    assert.equal(ModelEvidenceSchema.safeParse(row.record).success, true);
    assert.equal(Object.hasOwn(row.record.liveUse, 'attemptId'), false);
    assert.equal(row.record.liveUse.harness, 'crew');
  }
  const named = models.find(row => row.record.model === 'zai/glm-5');
  assert.equal(named.record.provider, 'zai');
  assert.equal(named.record.invocation.value.seatId, 'glm-5:trantor');
  assert.ok(named.record.accountId);
  const aliased = data.seats.map(seat => ({ ...seat, lastTurn: { ...seat.lastTurn, model: 'different-prefix/model' } }));
  assert.equal(build(aliased).find(row => row.record.invocation.value?.seatId === 'glm-5:trantor').record.provider, 'zai');
  for (const ts of [nowMs - data.policy.invocationTtlMs, nowMs + 1]) {
    assert.deepEqual(build(data.seats.map(seat => ({ ...seat, lastTurn: { ...seat.lastTurn, ts } }))), []);
  }
  assert.deepEqual(build(data.seats.map(seat => ({ ...seat, accountIdentity: null }))), []);
});
