import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DISPATCHER_INTEGRATION_SQL } from '../../lib/store-contract.mjs';
import { createDispatcherOperations, requireRole } from '../../lib/dispatcher/operations.mjs';
import { draftPolicyFromStore } from '../../lib/dispatcher/policy-draft.mjs';
import { createPolicy, LEGACY_RATE_INPUTS } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { shadowSummary } from '../../lib/dispatcher/rollout.mjs';
import { fixture, NOW } from './b5-fixture.mjs';
import { pgTest } from './pg-fixture.mjs';
import { eventually } from '../lib/waits.mjs';

test('first eligible comparison replaces an unbound observation, never a rated disagreement', () => {
  const row = (card, category) => ({ project: 'p', card, category });
  const ticks = [
    { id: 'unbound', atMs: 0, comparisons: [row(1, 'not-comparable'), row(2, 'not-comparable')] },
    { id: 'eligible', atMs: 1000, comparisons: [row(1, 'disagreement')] },
    { id: 'retry', atMs: 2000, comparisons: [row(1, 'agreement'), row(2, 'agreement')] },
  ];
  const ratings = [{ project: 'p', card: 1, tickId: 'eligible', rating: 'worse' }];
  const before = shadowSummary(ticks, ratings, 999);
  assert.equal(before.notComparable, 2);
  assert.equal(before.startedAtMs, null);
  assert.equal(before.tickCount, 1);
  assert.equal(before.latestTickAtMs, 0);
  assert.equal(before.exclusions.repeatedCards, 0);
  const after = shadowSummary(ticks, ratings, 1000);
  assert.equal(after.disagreements, 1);
  assert.equal(after.notComparable, 1);
  assert.equal(after.startedAtMs, 1000);
  assert.equal(after.rows[0].tickId, 'eligible');
  assert.equal(after.rows[0].rating, 'worse');
  const final = shadowSummary(ticks, ratings, 2000);
  assert.equal(final.disagreements, 1);
  assert.equal(final.agreements, 1);
  assert.equal(final.notComparable, 0);
  assert.equal(final.ratedGoodFraction, 0);
  assert.equal(final.rows[0].tickId, 'eligible');
  assert.equal(final.tickCount, 3);
  assert.equal(final.latestTickAtMs, 2000);
});

test('scheduled ticks remain visible when there are no ready cards', () => {
  const empty = shadowSummary([]);
  assert.equal(empty.tickCount, 0);
  assert.equal(empty.latestTickAtMs, null);
  const summary = shadowSummary([{ id: 'empty', atMs: 1000, comparisons: [] }]);
  assert.equal(summary.cards, 0);
  assert.equal(summary.tickCount, 1);
  assert.equal(summary.latestTickAtMs, 1000);
  assert.equal(summary.startedAtMs, null);
  assert.equal(summary.eligible, false);
});

pgTest('empty policy derives from stored turns and live seats; granted timer records comparable decisions without manual ticks', async t => {
  const f = await fixture(t, { count: 2 });
  const owner = { pubkey: 'owner' };
  const model = LEGACY_RATE_INPUTS.find(row => row.rates.usdMicrosPerMTok > 0).model;
  const { hash: _hash, ...rawPolicy } = f.policy;
  const empty = createPolicy({ ...rawPolicy, version: 'empty-shadow', roster: [], qualityPriors: [],
    modeByProject: { p: 'shadow' }, shadowIntervalMs: 1000 });
  await f.pool.query('CREATE TABLE tasks(org_id text,id bigint,project text,title text,difficulty text)');
  await f.pool.query(DISPATCHER_INTEGRATION_SQL);
  for (const card of f.snapshot.readyQueue) {
    await f.pool.query('INSERT INTO tasks VALUES($1,$2,$3,$4,$5)',
      ['org', card.card, card.project, 'Implement command', card.difficulty]);
  }
  const world = { profile: {}, registry: { models: {} }, caps: {},
    roster: { codex: { session: 'codex', cli: 'codex', provider: 'provider' } },
    agents: ['codex'], scrooge: false, record: {} };
  const service = createDispatcherOperations({ durableStore: { createDispatcherStore: () => f.store },
    orgId: 'org', clock: f.clock, advisorWorld: async () => world });
  service.readAdvice = async client => {
    const policy = (await client.query(`SELECT p.row FROM dispatcher_authority_state a
      JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id='org'`)).rows[0].row;
    const { id: _id, hash: _snapshotHash, ...raw } = f.snapshot;
    const snapshot = createSnapshot({ ...raw, asOfMs: f.clock(), policyVersion: policy.version,
      seats: raw.seats.map(seat => ({ ...seat, model, project: 'p', agent: 'codex' })),
      models: raw.models.map(entry => ({ ...entry, model,
        invocation: { ...entry.invocation, value: { ...entry.invocation.value, model } } })) });
    return { policy, snapshot };
  };
  const activate = (policy, expectedVersion) => service.activatePolicy('org',
    { policy, expectedVersion, approvalId: 'shadow-owner', reason: 'shadow derivation test' }, owner);
  await activate(empty, null);
  const old = await service.shadowTick('org', { project: 'p' }, owner);
  assert.ok(old.comparisons.every(row => row.category === 'not-comparable'));
  assert.ok(old.decision.assignments.every(row => row.candidate === null));
  for (let index = 0; index < 5; index++) {
    const row = { id: `turn-${index}`, project: 'p', ts: NOW - index, card: 1,
      duration_ms: 1000 + index, outcome: 'completed', usage: { input: 1000, output: 100 },
      attempt: { id: `attempt-${index}`, provider: 'provider', harness: 'crew', model,
        seat: 'seat-0', effort: 'high', difficulty: 'easy', infraFailure: false } };
    await f.pool.query('INSERT INTO turns VALUES($1,$2,$3,$4)', ['org', row.id, row.ts, row]);
  }
  const derived = await draftPolicyFromStore({ service, orgId: 'org', input: { project: 'p', version: 'derived-shadow' },
    actor: owner, requireRole, clock: f.clock });
  assert.equal(derived.summary.rosterEntries, 2);
  assert.equal(derived.summary.priorsDerived, 1);
  assert.equal(derived.policy.qualityPriors[0].sampleCount, 5);
  assert.equal(derived.policy.qualityPriors[0].judged, 0);
  assert.equal(derived.summary.planning.readyCards, 2);
  assert.ok(derived.summary.planning.assignedCards > 0);
  assert.ok(derived.summary.planning.assignments.some(row => row.candidate?.seatId === 'seat-0'));
  const beforeActivation = await f.pool.query("SELECT policy_version FROM dispatcher_authority_state WHERE org_id='org'");
  assert.equal(beforeActivation.rows[0].policy_version, empty.version);
  await activate(derived.policy, empty.version);
  const decisionsBefore = (await f.pool.query('SELECT count(*)::int n FROM dispatcher_decisions')).rows[0].n;
  const scheduled = async () => (await f.pool.query(`SELECT row FROM dispatcher_audit
    WHERE row->>'action'='rollout-shadow' AND row->>'grantId'='shadow' ORDER BY at_ms`)).rows;
  const waitForTicks = async count => {
    await eventually(async () => (await scheduled()).length >= count, `${count} shadow ticks`);
    assert.equal((await scheduled()).length, count);
  };
  await service.registerShadowGrant('org', { grantId: 'shadow', projects: ['p'], revoked: false }, owner);
  // Use the hub's existing one-second cadence; the policy controls durable due times.
  const timer = setInterval(() => service.tickShadow(), 1000);
  t.after(() => clearInterval(timer));
  f.setNow(NOW + 1000);
  await waitForTicks(1);
  const first = (await scheduled())[0].row;
  assert.equal(first.atMs, NOW + 1000);
  assert.equal(first.approvedBy, owner.pubkey);
  assert.ok(first.comparisons.every(row => row.category !== 'not-comparable'));
  const planned = first.decision.assignments.filter(row => row.candidate);
  assert.ok(planned.length > 0, JSON.stringify(first.decision));
  assert.ok(planned.every(row => ['seat-0', 'seat-1'].includes(row.candidate.seatId)));
  f.setNow(NOW + 1999);
  // One tick run by hand, so "not due yet" does not depend on the timer firing in time.
  await service.tickShadow();
  assert.equal((await scheduled()).length, 1);
  f.setNow(NOW + 2000);
  await waitForTicks(2);
  clearInterval(timer);
  const report = await service.rolloutReport('org', { project: 'p' }, owner);
  assert.equal(report.shadow.notComparable, 0);
  assert.equal(report.shadow.cards, 2);
  assert.equal(report.shadow.startedAtMs, NOW + 1000);
  assert.equal(report.shadow.tickCount, 3);
  assert.equal(report.shadow.latestTickAtMs, NOW + 2000);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_decisions')).rows[0].n, decisionsBefore);
  for (const table of ['dispatcher_attempts', 'dispatcher_outbox']) {
    assert.equal((await f.pool.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n, 0);
  }
});
