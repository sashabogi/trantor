import assert from 'node:assert/strict';
import { DISPATCHER_INTEGRATION_SQL } from '../../lib/store-contract.mjs';
import { test } from 'node:test';
import { captureShadow, shadowSummary, FIRST_WAVE_DRILLS, rolloutPolicyHash, acceptedCohort, compareCohorts } from '../../lib/dispatcher/rollout.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { pgTest } from './pg-fixture.mjs';
import { fixture, NOW } from './b5-fixture.mjs';
import { routeDispatcherOperations } from '../../hub/routes/dispatcher-operations.mjs';

const DAY = 86400_000;
const SHA = 'a'.repeat(40);
const owner = { pubkey: 'owner' };
const world = () => ({ profile: { providers: { claude: { tier: 'capped-sub' } }, apiKey: 'secret-value' },
  registry: { models: {} }, caps: {}, roster: { codex: { session: 'seat-0', provider: 'codex', cli: 'codex' } },
  agents: ['codex'], scrooge: false, record: {} });
const policy = (version, mode = 'shadow') => {
  const { hash: _hash, ...raw } = DEFAULT_POLICY;
  return createPolicy({ ...raw, version, modeByProject: { p: mode } });
};
function comparison(card, category = 'agreement') { return { project: 'p', card, category }; }
function ticks() {
  return Array.from({ length: 5 }, (_, day) => ({ id: `tick-${day}`, atMs: NOW + day * DAY,
    comparisons: Array.from({ length: 4 }, (_, i) => comparison(day * 4 + i + 1)) }));
}

test('shadow cohort freezes first comparisons, includes unrated differences and reports exclusions', () => {
  const samples = ticks();
  samples[0].comparisons[0].category = 'disagreement';
  samples.push({ id: 'retry', atMs: NOW + 6 * DAY, comparisons: [comparison(1)] });
  const initial = shadowSummary(samples, [], NOW + 7 * DAY);
  assert.equal(initial.cards, 20);
  assert.equal(initial.disagreements, 1);
  assert.equal(initial.unrated, 1);
  assert.equal(initial.eligible, false);
  assert.equal(initial.exclusions.repeatedCards, 1);
  const ratings = [{ tickId: 'tick-0', project: 'p', card: 1, rating: 'at-least-as-good' }];
  assert.equal(shadowSummary(samples, ratings, NOW + 7 * DAY).eligible, true);
  assert.equal(shadowSummary(samples, ratings, NOW + 6 * DAY).eligible, false);
  samples[0].comparisons[1].category = 'not-comparable';
  assert.equal(shadowSummary(samples, ratings, NOW + 7 * DAY).eligible, false);
  assert.equal(shadowSummary(ticks(), [], NOW + 7 * DAY).ratedGoodFraction, 1);
});

test('eighty percent denominator includes all differing assignments', () => {
  const samples = ticks();
  for (const sample of samples) sample.comparisons[0].category = 'disagreement';
  const ratings = samples.map((sample, i) => ({ tickId: sample.id, project: 'p', card: sample.comparisons[0].card,
    rating: i < 4 ? 'at-least-as-good' : 'worse' }));
  assert.equal(shadowSummary(samples, ratings, NOW + 7 * DAY).eligible, true);
  ratings.pop();
  assert.equal(shadowSummary(samples, ratings, NOW + 7 * DAY).eligible, false);
});

async function runtime(t, options) {
  const f = await fixture(t, options);
  const service = createDispatcherOperations({ durableStore: { createDispatcherStore: () => f.store },
    orgId: 'org', clock: f.clock, advisorWorld: world });
  await f.pool.query('CREATE TABLE tasks(org_id text,id bigint,project text,title text)');
  await f.pool.query(DISPATCHER_INTEGRATION_SQL);
  for (const card of f.snapshot.readyQueue) await f.pool.query("INSERT INTO tasks VALUES('org',$1,'p',$2)", [card.card, `Work ${card.card}`]);
  return { ...f, service };
}
async function approved(f, target) {
  for (const tick of ticks()) await f.store.audit(f.pool, 'org', { action: 'rollout-shadow', project: 'p', policyFingerprint: rolloutPolicyHash(target), ...tick });
  f.setNow(NOW + 7 * DAY);
  const baseline = await f.service.freezeBaseline('org', { project: 'p', fromMs: NOW, throughMs: f.clock() }, owner);
  const cohort = await f.service.freezeRollout('org', { project: 'p' }, owner);
  const drills = [];
  for (const drill of FIRST_WAVE_DRILLS) {
    const receipt = await f.service.recordDrill('org', { drill, result: 'pass', testedSha: SHA, evidenceRef: `live:${drill}`, reason: 'integration fixture' }, owner);
    drills.push({ id: drill, result: 'pass', evidenceRef: receipt.evidenceRef });
  }
  const record = { policyHash: target.hash, result: 'pass', approvalId: 'approval', drills,
    rollout: { cohortId: cohort.id, baselineId: baseline.id, testedSha: SHA, checks: { crewMatrix: 'live:matrix', healthyCanaries: 'live:canaries',
      accountMappings: 'live:accounts', spendReconciliation: 'live:spend' } } };
  const input = { kind: 'promotion', id: 'approval', expectedRevision: 0, source: 'owner', sourceRef: 'operator',
    observedAtMs: f.clock(), expiresAtMs: f.clock() + DAY, record };
  await f.service.registerEvidence('org', input, owner);
  return input;
}

pgTest('actual shadow runs are redacted and pinned, with no decision, attempt or outbox insertion', async t => {
  const f = await runtime(t, { count: 2 });
  const { hash: _hash, ...raw } = f.policy;
  const shadow = createPolicy({ ...raw, version: 'shadow', modeByProject: { p: 'shadow' } });
  const { id: _id, hash: _snapshotHash, ...rawSnapshot } = f.snapshot;
  const snapshot = createSnapshot({ ...rawSnapshot, policyVersion: shadow.version });
  await f.pool.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4)', ['org', shadow.version, shadow.hash, shadow]);
  await f.pool.query('INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6)', ['org', snapshot.id, snapshot.hash, shadow.version, NOW, snapshot]);
  const before = (await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_decisions')).rows[0].n;
  const receipt = await f.service.shadowTick('org', { project: 'p', snapshotId: snapshot.id }, owner);
  assert.equal(receipt.snapshotId, snapshot.id);
  assert.equal(receipt.companion.mapping.bindings.codex.seatId, 'seat-0');
  assert.equal(receipt.companion.world.profile.apiKey, '<redacted>');
  assert.ok(!JSON.stringify(receipt).includes('secret-value'));
  assert.deepEqual(receipt.comparisons.map(row => row.category).sort(), ['agreement', 'disagreement']);
  const differingCard = receipt.comparisons.find(row => row.category === 'disagreement').card;
  assert.ok(receipt.comparisons[1].legacy.reason);
  assert.ok(receipt.comparisons[1].planner.reason);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_decisions')).rows[0].n, before);
  for (const table of ['dispatcher_attempts','dispatcher_outbox']) assert.equal((await f.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, 0);
  const solo = captureShadow({ snapshot, policy: shadow, cards: snapshot.readyQueue.slice(0, 1), packages: [{ title: 'small', difficulty: 'easy' }], world: world() });
  assert.equal(solo.comparisons[0].category, 'not-comparable');
  await assert.rejects(f.service.shadowTick('org', { project: 'p', snapshotId: snapshot.id }, f.actor), { status: 403 });
  const report = await f.service.rolloutReport('org', { project: 'p' }, owner);
  assert.deepEqual(report.deferred, ['D12']);
  await f.service.rateShadow('org', { tickId: receipt.id, project: 'p', card: differingCard, rating: 'at-least-as-good', reason: 'parallel seats' }, owner);
  assert.equal((await f.service.rolloutReport('org', { project: 'p' }, owner)).shadow.unrated, 0);
});

pgTest('promotion requires approved cohort and integrated receipts; failure requires rerun and reapproval', async t => {
  const f = await runtime(t);
  const target = policy('promoted', 'admit');
  const activation = { expectedVersion: null, policy: target, approvalId: 'approval', reason: 'D15' };
  await assert.rejects(f.service.activatePolicy('org', activation, owner), { code: 'promotion_unknown' });
  const evidence = await approved(f, target);
  await assert.rejects(f.service.activatePolicy('org', activation, f.actor), { status: 403 });
  await f.service.activatePolicy('org', activation, owner);
  assert.equal((await f.pool.query("SELECT row FROM dispatcher_audit WHERE row->>'action'='policy-activated'")).rows[0].row.approvalId, 'approval');
  await f.service.recordDrill('org', { drill: 'D15', result: 'fail', testedSha: SHA, evidenceRef: 'failure', reason: 'unsafe' }, owner);
  const again = { ...activation, expectedVersion: target.version };
  const clear = { project: null, enabled: false, reason: 'resume' };
  await assert.rejects(f.service.executor.kill('org', clear, owner), { code: 'promotion_reapproval_required' });
  await assert.rejects(f.service.activatePolicy('org', again, owner), { code: 'promotion_reapproval_required' });
  await f.service.recordDrill('org', { drill: 'D15', result: 'pass', testedSha: SHA, evidenceRef: 'live:D15', reason: 'repaired and rerun' }, owner);
  await assert.rejects(f.service.activatePolicy('org', again, owner), { code: 'promotion_reapproval_required' });
  await assert.rejects(f.service.registerEvidence('org', { ...evidence, expectedRevision: 1 }, owner), { code: 'drill_new_artifact_required' });
  const newSha = 'b'.repeat(40);
  for (const drill of FIRST_WAVE_DRILLS) await f.service.recordDrill('org', { drill, result: 'pass', testedSha: newSha, evidenceRef: `live:${drill}`, reason: 'new artifact' }, owner);
  evidence.record.rollout.testedSha = newSha;
  await assert.rejects(f.service.activatePolicy('org', again, owner), { code: 'promotion_reapproval_required' });
  await f.service.registerEvidence('org', { ...evidence, expectedRevision: 1 }, owner);
  await f.service.activatePolicy('org', again, owner);
  await f.service.executor.kill('org', clear, owner);
  assert.equal((await f.pool.query("SELECT enabled FROM dispatcher_control WHERE scope='*'")).rows[0].enabled, false);
  await assert.rejects(f.service.freezeBaseline('org', { project: 'p', fromMs: NOW, throughMs: f.clock() }, owner), { code: 'baseline_already_promoted' });
  const restarted = createDispatcherOperations({ durableStore: { createDispatcherStore: () => f.store }, orgId: 'org', clock: f.clock });
  assert.equal((await restarted.rolloutReport('org', { project: 'p' }, owner)).drills.length, 50);
  await assert.rejects(f.service.recordDrill('org', { drill: 'D12', result: 'pass', testedSha: SHA, evidenceRef: 'no', reason: 'deferred' }, owner), { status: 422 });
  await f.service.recordDrill('org', { drill: 'D12', result: 'deferred', testedSha: SHA, evidenceRef: 'B11', reason: 'follow-up wave' }, owner);
});

pgTest('rollback fences running work and retains every liability, claim and generation', async t => {
  const f = await runtime(t);
  const safe = policy('safe');
  await f.service.activatePolicy('org', { expectedVersion: null, policy: safe, reason: 'initial shadow', approvalId: 'shadow' }, owner);
  const receipt = await f.admission.dispatch('org', f.request(), f.actor);
  await f.pool.query("UPDATE dispatcher_attempts SET state='running',row=jsonb_set(row,'{state}','\"running\"') WHERE id=$1", [receipt.attemptId]);
  const leaseBefore = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  const unsafe = policy('unsafe');
  await f.service.activatePolicy('org', { expectedVersion: safe.version, policy: unsafe, reason: 'new policy', approvalId: 'shadow' }, owner);
  await assert.rejects(f.service.rollbackPolicy('org', { expectedVersion: 'stale', version: safe.version, reason: 'unsafe' }, owner), { code: 'policy_stale' });
  const rollback = await f.service.rollbackPolicy('org', { expectedVersion: unsafe.version, version: safe.version, reason: 'unsafe' }, owner);
  assert.equal(rollback.stopped, 1);
  const leaseAfter = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  assert.deepEqual(leaseAfter.charges, leaseBefore.charges);
  assert.deepEqual(leaseAfter.unresolvedLiability, leaseBefore.unresolvedLiability);
  assert.equal(leaseAfter.state, 'quarantined');
  assert.equal(leaseAfter.claims.length, leaseBefore.claims.length);
  assert.equal((await f.pool.query('SELECT fenced FROM dispatcher_attempt_generations')).rows[0].fenced, true);
  assert.equal((await f.pool.query("SELECT enabled FROM dispatcher_control WHERE scope='*'")).rows[0].enabled, true);
  assert.equal((await f.store.attempt('org', receipt.attemptId)).state, 'stopping');
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_outbox WHERE command='launch' AND state='ready'")).rows[0].n, 0);
});

test('rollout route dispatches only explicit operations behind authenticated service boundary', async () => {
  const calls = [];
  const call = (method, path, auth) => routeDispatcherOperations({ req: { method }, res: {}, P: path, q: { project: 'p' }, auth,
    ctx: { AUTH_MODE: 'enforce', dispatcher: { orgId: () => 'org', rolloutReport: async (...args) => { calls.push(args); return { deferred: ['D12'] }; } },
      json: (_res, status, body) => ({ status, body }) } });
  assert.equal((await call('GET', '/dispatcher/rollout', { ok: true, identity: {}, pubkey: 'owner' })).status, 200);
  assert.equal((await call('GET', '/dispatcher/rollout', null)).status, 403);
  assert.equal(calls.length, 1);
});

function cohortRows(start, duration, count = 20) {
  return Array.from({ length: count }, (_, index) => ({
    card: { project: 'p', card: index + 1, kind: 'cli', difficulty: 'easy', size: 's', effectClass: 'workspace', readySinceMs: start },
    policy: { placementByKind: { cli: 'host' } },
    attempt: { id: `a-${start}-${index}`, project: 'p', card: index + 1, createdAtMs: start,
      state: 'accepted', endedAtMs: start + duration, swapCount: 0,
      acceptance: { result: 'pass', atMs: start + duration },
      usage: [{ id: `e-${index}`, attemptId: `a-${start}-${index}`, accountId: 'account', requestId: `r-${index}`,
        generation: 1, occurredAtMs: start, receivedAtMs: start, requestSequence: 1, measurement: 'delta',
        charges: ['daily', 'prepaid'].map(windowId => ({ accountId: 'account', windowId, unit: 'usdMicros',
          amount: 100, confidence: 'billed', eventIds: [`e-${index}`] })) }] },
  }));
}
test('accepted cohorts include failed attempts and pending cards, stratify, and preserve unknown costs', () => {
  const baselineRows = cohortRows(NOW, 1000);
  const baseline = acceptedCohort(baselineRows, { fromMs: NOW, throughMs: NOW + DAY });
  const trialRows = cohortRows(NOW + DAY, 500);
  const period = { fromMs: NOW + DAY, throughMs: NOW + 2 * DAY };
  const trial = acceptedCohort(trialRows, period);
  assert.equal(trial.strata[0].costPerAcceptedMicros, 100);
  assert.equal(trial.strata[0].batchWallMs, 500);
  assert.equal(compareCohorts(baseline, trial)[0].cycleTargetMet, true);
  const failed = structuredClone(trialRows[0]);
  failed.attempt.id = 'failed';
  failed.attempt.state = 'failed';
  failed.attempt.acceptance = { result: 'fail' };
  failed.attempt.usage = [];
  trialRows.push(failed);
  trialRows[1].attempt.state = 'running';
  trialRows[1].attempt.acceptance = null;
  const mixed = acceptedCohort(trialRows, period);
  assert.equal(mixed.pendingCards, 1);
  assert.equal(mixed.strata[0].attempts, 21);
  assert.equal(mixed.strata[0].failures, 1);
  assert.equal(mixed.strata[0].costPerAcceptedMicros, null);
  assert.equal(mixed.strata[0].batchWallMs, null);
  assert.equal(compareCohorts(baseline, mixed)[0].status, 'not-established');
  trialRows[2].card.size = 'l';
  assert.equal(acceptedCohort(trialRows, period).strata.length, 2);
});

pgTest('promotion refuses wrong policy rules, incomplete drills, stale approval and non-owner receipts', async t => {
  const f = await runtime(t);
  const target = policy('candidate', 'admit');
  const evidence = await approved(f, target);
  const activation = { expectedVersion: null, policy: target, approvalId: 'approval', reason: 'gate cases' };
  const wrong = createPolicy({ ...(({ hash: _hash, ...raw }) => raw)(target), version: 'changed', balanceTtlMs: target.balanceTtlMs + 1 });
  const changed = { ...evidence, expectedRevision: 1, record: { ...evidence.record, policyHash: wrong.hash } };
  await f.service.registerEvidence('org', changed, owner);
  await assert.rejects(f.service.activatePolicy('org', { ...activation, policy: wrong }, owner), { code: 'shadow_policy_mismatch' });
  await assert.rejects(f.service.activatePolicy('org', activation, owner), { code: 'promotion_unapproved' });
  await assert.rejects(f.service.recordDrill('org', { drill: 'D15', result: 'pass', testedSha: SHA, evidenceRef: 'x', reason: 'x' }, f.actor), { status: 403 });
  await assert.rejects(f.service.registerEvidence('org', { ...changed, expectedRevision: 2,
    record: { ...changed.record, drills: changed.record.drills.slice(1) } }, owner), { code: 'drill_evidence_required' });
  f.setNow(evidence.expiresAtMs + 1);
  await assert.rejects(f.service.activatePolicy('org', activation, owner), { code: 'promotion_unknown' });
});
