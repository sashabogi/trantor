import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, NOW } from './b5-fixture.mjs';
import { createExecutor } from '../../lib/dispatcher/executor.mjs';
import { createCrewAdapter } from '../../lib/dispatcher/harness/crew.mjs';
import { createMemoryStore } from '../../lib/dispatcher/harness/contract.mjs';
import { createFakeSupervisor, createFakeProvider, createFakeBoundary } from './fake-supervisor.mjs';

export async function executionFixture(t, options = {}) {
  const f = await fixture(t, options);
  const faults = {};
  const supervisor = createFakeSupervisor(faults);
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ store: createMemoryStore(), supervisor, provider,
    boundary: createFakeBoundary(), clock: f.clock });
  const executor = createExecutor({ store: f.store, adapterFor: async () => adapter,
    readAuthority: f.readAuthority, clock: f.clock });
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  return { ...f, faults, supervisor, provider, adapter, executor, admitted };
}

test('launch ACK, authenticated heartbeat and duplicate sequence keep one identity', async t => {
  const f = await executionFixture(t);
  await f.executor.runOnce('org', 'worker');
  const attempt = await f.store.attempt('org', f.admitted.attemptId);
  assert.equal(attempt.state, 'running');
  const observed = await f.adapter.observe({ launchToken: attempt.launchToken });
  f.setNow(NOW + 1000);
  const beat = { generation: 1, sequence: 1, launchToken: attempt.launchToken,
    processIdentity: observed.receipt, usageThroughEvent: null };
  const first = await f.executor.heartbeat('org', attempt.id, beat, f.actor);
  f.setNow(NOW + 2000);
  assert.deepEqual(await f.executor.heartbeat('org', attempt.id, beat, f.actor), { renewed: false, expiresAtMs: first.expiresAtMs });
  await assert.rejects(f.executor.heartbeat('org', attempt.id, { ...beat, processIdentity: { processId: 1 } }, f.actor), { code: 'attempt_conflict' });
  assert.equal(f.supervisor.launches(), 1);
});

test('heartbeat expiry fences before release and late beats cannot resurrect an old generation', async t => {
  const f = await executionFixture(t);
  await f.executor.runOnce('org', 'worker');
  const attempt = await f.store.attempt('org', f.admitted.attemptId);
  const receipt = (await f.adapter.observe({ launchToken: attempt.launchToken })).receipt;
  f.setNow(NOW + 600_000);
  const results = await Promise.allSettled([
    f.executor.expire('org'),
    f.executor.heartbeat('org', attempt.id, { generation: 1, sequence: 1, launchToken: attempt.launchToken,
      processIdentity: receipt, usageThroughEvent: null }, f.actor),
  ]);
  assert.equal(results[0].value, 1);
  assert.equal(results[1].reason.code, 'attempt_conflict');
  const quarantined = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  assert.equal(quarantined.state, 'quarantined');
  assert.equal(quarantined.holds[0].amount, 200);
  assert.equal((await f.store.attempt('org', attempt.id)).state, 'stopping');
  await f.executor.runOnce('org', 'stop-worker');
  assert.equal((await f.store.attempt('org', attempt.id)).state, 'expired');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_claims')).rows[0].n, 0);
});

test('orphan child or unproved stop retains active card and every resource', async t => {
  const f = await executionFixture(t);
  f.faults.orphanChild = true;
  await f.executor.runOnce('org', 'worker');
  await f.executor.stop('org', f.admitted.attemptId, 'cancelled', f.actor);
  await f.executor.runOnce('org', 'stop-worker');
  const attempt = await f.store.attempt('org', f.admitted.attemptId);
  assert.equal(attempt.state, 'reconciling');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_claims')).rows[0].n, 2);
  await assert.rejects(f.admission.dispatch('org', f.request(1, 'replacement'), f.actor), { code: 'attempt_conflict' });
  f.supervisor.resolveOrphan(attempt.launchToken);
  f.setNow(NOW + 1000);
  await f.executor.runOnce('org', 'stop-worker');
  assert.equal((await f.store.attempt('org', attempt.id)).state, 'cancelled');
});

test('estimated spend triggers one fenced stop episode and pauses only after stop proof', async t => {
  const f = await executionFixture(t, { estimate: 200_000, bound: 50_000 });
  await f.executor.runOnce('org', 'worker');
  const event = { id: 'usage1', attemptId: f.admitted.attemptId, generation: 1, accountId: 'account', requestId: 'request1',
    segmentId: null, replacesEventId: null, measurement: 'cumulative', requestSequence: 1, source: 'fixture',
    occurredAtMs: NOW, receivedAtMs: NOW, model: 'model', tokensByCategory: {}, priceVersion: 'price', rawCurrency: 'USD',
    rawAmountDecimal: '0.31', conversionQuoteId: null,
    charges: [{ accountId: 'account', windowId: 'daily', unit: 'usdMicros', amount: 310_000, confidence: 'estimated', eventIds: ['usage1'] }] };
  assert.equal((await f.executor.usage('org', event.attemptId, event, f.actor)).state, 'stopping');
  assert.equal((await f.executor.usage('org', event.attemptId, event, f.actor)).replayed, true);
  await f.executor.runOnce('org', 'stop-worker');
  assert.equal((await f.store.attempt('org', event.attemptId)).state, 'paused');
  const asks = (await f.pool.query('SELECT row FROM dispatcher_budget_asks')).rows;
  assert.equal(asks.length, 1);
  assert.equal(asks[0].row.state, 'pending');
  assert.equal(asks[0].row.charges[0].observed, 310_000);
  assert.equal(asks[0].row.charges[0].maxLiability, 350_000);
  assert.equal(asks[0].row.policyVersion, 'p1');
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 350_000);
});
