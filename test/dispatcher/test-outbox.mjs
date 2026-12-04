import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { fixture, NOW } from './b5-fixture.mjs';
import { createExecutor } from '../../lib/dispatcher/executor.mjs';
import { createCrewAdapter } from '../../lib/dispatcher/harness/crew.mjs';
import { createMemoryStore } from '../../lib/dispatcher/harness/contract.mjs';
import { createFakeSupervisor, createFakeProvider, createFakeBoundary } from './fake-supervisor.mjs';

async function outboxFixture(t) {
  const f = await fixture(t);
  const faults = {};
  const supervisor = createFakeSupervisor(faults);
  const adapter = createCrewAdapter({ store: createMemoryStore(), supervisor, provider: createFakeProvider(),
    boundary: createFakeBoundary(), clock: f.clock });
  const executor = createExecutor({ store: f.store, adapterFor: async () => adapter, readAuthority: f.readAuthority, clock: f.clock });
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  return { ...f, faults, supervisor, adapter, executor, admitted };
}

test('worker death before claim leaves exactly one launchable command', async t => {
  const f = await outboxFixture(t);
  await f.executor.runOnce('org', 'worker2');
  assert.equal(await f.executor.runOnce('org', 'worker3'), false);
  assert.equal(f.supervisor.launches(), 1);
});

test('worker death after claim but before spawn observes only, never invents nonexistence proof', async t => {
  const f = await outboxFixture(t);
  await f.executor.claim('org', 'dead-worker');
  f.setNow(NOW + 60_001);
  await f.executor.runOnce('org', 'new-worker');
  assert.equal(f.supervisor.launches(), 0);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'reconciling');
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
});

test('worker death after spawn before ACK recovers the same durable launch token', async t => {
  const f = await outboxFixture(t);
  const command = await f.executor.claim('org', 'dead-worker');
  await f.executor.prepare('org', command);
  await f.adapter.launch(command.row);
  f.setNow(NOW + 60_001);
  await f.executor.runOnce('org', 'new-worker');
  assert.equal(f.supervisor.launches(), 1);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'running');
  assert.equal((await f.pool.query('SELECT state FROM dispatcher_outbox')).rows[0].state, 'complete');
});

test('lost launch ACK and expired worker ACK cannot duplicate or overwrite a recovered launch', async t => {
  const f = await outboxFixture(t);
  f.faults.lostLaunchAck = true;
  await f.executor.runOnce('org', 'first-worker');
  f.setNow(NOW + 1000);
  await f.executor.runOnce('org', 'second-worker');
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'running');
  assert.equal(f.supervisor.launches(), 1);
  assert.equal(await f.executor.complete('org', { id: 'missing', claimed_by: 'first-worker', claim_sequence: 1 }, null, null), false);
});

test('five uncertain deliveries poison with holds intact; owner repair appends same-token observe', async t => {
  const f = await outboxFixture(t);
  f.supervisor.start = async () => { throw new Error('launch existence unknown'); };
  let elapsed = 0;
  for (const delay of [0, 1000, 5000, 30_000, 120_000]) {
    elapsed += delay;
    f.setNow(NOW + elapsed);
    await f.executor.runOnce('org', 'worker');
  }
  const poisoned = (await f.pool.query('SELECT * FROM dispatcher_outbox')).rows[0];
  assert.equal(poisoned.state, 'poison');
  assert.equal(poisoned.delivery_count, 5);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'reconciling');
  await f.executor.repairOutbox('org', poisoned.id, { pubkey: 'owner' });
  const commands = (await f.pool.query('SELECT * FROM dispatcher_outbox ORDER BY command')).rows;
  assert.equal(commands.length, 2);
  assert.equal(new Set(commands.map(c => c.launch_token)).size, 1);
  assert.equal(commands.find(c => c.command === 'observe').state, 'ready');
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
});

test('only validated durable not-started proof permits 1/5/30/120s retries and release', async t => {
  const f = await fixture(t);
  let deliveries = 0;
  const adapter = { async launch(input) {
    deliveries++;
    return { launchToken: input.launchToken, generation: input.generation,
      proof: 'durable-fixture-rejection', retryable: true };
  } };
  const executor = createExecutor({ store: f.store, adapterFor: async () => adapter, readAuthority: f.readAuthority,
    clock: f.clock, verifyNotStarted: result => result?.proof === 'durable-fixture-rejection' });
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  let elapsed = 0;
  for (const delay of [0, 1000, 5000, 30_000, 120_000]) {
    elapsed += delay;
    f.setNow(NOW + elapsed);
    await executor.runOnce('org', 'worker');
  }
  assert.equal(deliveries, 5);
  assert.equal((await f.store.attempt('org', admitted.attemptId)).state, 'failed');
  assert.equal((await f.pool.query('SELECT state FROM dispatcher_leases')).rows[0].state, 'released');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_claims')).rows[0].n, 0);
});

test('crew durable not_started journal authorizes exactly five retries without any process', async t => {
  const f = await outboxFixture(t);
  f.faults.timeoutBeforeSpawn = true;
  let elapsed = 0;
  for (const delay of [0, 1000, 5000, 30_000, 120_000]) {
    elapsed += delay;
    f.setNow(NOW + elapsed);
    await f.executor.runOnce('org', 'worker');
  }
  assert.equal(f.supervisor.launches(), 0);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'failed');
  const generation = (await f.pool.query('SELECT row FROM dispatcher_attempt_generations')).rows[0].row;
  assert.equal(generation.notStarted.launchAttempt, 5);
  assert.equal(generation.notStarted.providerRequestCount, 0);
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds.length, 0);
});

test('poisoned stop never frees an orphan and owner repair retains the same token', async t => {
  const f = await outboxFixture(t);
  await f.executor.runOnce('org', 'launch');
  f.faults.stopCrash = true;
  await f.executor.stop('org', f.admitted.attemptId, 'cancelled', f.actor);
  let elapsed = 0;
  for (const delay of [0, 1000, 5000, 30_000, 120_000]) {
    elapsed += delay;
    f.setNow(NOW + elapsed);
    await f.executor.runOnce('org', 'stop');
  }
  const command = (await f.pool.query("SELECT * FROM dispatcher_outbox WHERE command='stop'")).rows[0];
  assert.equal(command.state, 'poison');
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'reconciling');
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
  await f.executor.repairOutbox('org', command.id, { pubkey: 'owner' });
  const repairs = (await f.pool.query("SELECT launch_token,state FROM dispatcher_outbox WHERE command='stop'")).rows;
  assert.equal(repairs.length, 2);
  assert.equal(new Set(repairs.map(r => r.launch_token)).size, 1);
});
