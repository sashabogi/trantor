import assert from 'node:assert/strict';
import test from 'node:test';
import { leaseClient } from '../../lib/orchestration.mjs';
import { createLeases } from '../../hub/orchestrator-leases.mjs';

function fixture() {
  const host = { project: 'demo', session: 'laptop:demo', machine: 'laptop', pubkey: 'key' };
  let row, calls = 0, time = 1000;
  const requests = [];
  const store = { read: () => row, locked: async (_, run) => run(row, next => { row = next; }) };
  const leases = createLeases({ policies: new Map([['demo', [host]]]), store, now: () => time });
  const auth = { trusted: true, pubkey: 'key', instancePubkey: 'original', identity: { name: host.session } };
  const connect = instance => leaseClient(host, async (_, input) => {
    requests.push({ instance, ...input });
    calls++;
    const result = await leases.acquire('demo', { ...auth, instancePubkey: instance }, input);
    return { ok: result.status === 200, status: result.status, json: result.body };
  });
  return { client: connect('original'), connect, requests, advance: ms => { time += ms; }, calls: () => calls, row: () => row, change: fields => { row = { ...row, ...fields }; } };
}

for (const recovery of ['released', 'own-again']) {
  test(`a displaced relay recovers on the next beat when ${recovery}`, async () => {
    const f = fixture();
    await f.client.beat();
    // Model a reconnect taking over the same durable identity.
    f.change({ instance: 'one-shot', generation: 2 });
    await assert.rejects(f.client.beat());
    assert.throws(() => f.client.decorate('/send', {}), /lease lost/);
    await assert.rejects(f.client.beat());
    assert.equal(f.row().instance, 'one-shot');
    f.change(recovery === 'released' ? { expiresAt: 1000 } : { instance: 'original' });
    const recovered = await f.client.beat();
    assert.equal(recovered.generation, recovery === 'released' ? 3 : 2);
    assert.equal(f.client.decorate('/task/update', {}).orchestratorGeneration, recovered.generation);
    assert.equal(f.row().instance, 'original');
  });
}

test('refused writes explain the holder and automatic recovery', async () => {
  const f = fixture();
  await f.client.beat();
  f.change({ instance: 'one-shot', generation: 2 });
  await assert.rejects(f.client.beat());
  assert.throws(() => f.client.decorate('/send', {}), /held by laptop:demo on laptop.*release.*automatically/i);
});

test('explicit release remains terminal', async () => {
  const f = fixture();
  await f.client.beat();
  await f.client.release();
  const before = f.calls();
  await assert.rejects(f.client.beat(), /stopped/);
  assert.equal(f.calls(), before);
});

for (const recovery of ['released', 'expired']) {
  test(`newest reconnect stays holder across repeated beats, then old relay recovers when ${recovery}`, async () => {
    const f = fixture();
    await f.client.beat();
    const replacement = f.connect('replacement');
    assert.equal((await replacement.beat()).generation, 2);
    const initialClaims = f.requests.length;
    for (let round = 0; round < 5; round++) {
      f.advance(60_000);
      await assert.rejects(f.client.beat(), /current orchestrator lease required/);
      assert.throws(() => f.client.decorate('/send', {}), /lease lost/);
      assert.equal(f.row().instance, 'replacement');
      assert.equal((await replacement.beat()).generation, 2);
      assert.equal(replacement.decorate('/send', {}).orchestratorGeneration, 2);
      assert.equal(f.row().instance, 'replacement');
    }
    assert.ok(f.requests.slice(initialClaims).every(input => input.generation !== undefined));
    if (recovery === 'released') await replacement.release();
    else f.advance(300_000);
    assert.equal((await f.client.beat()).generation, 3);
    assert.equal(f.row().instance, 'original');
    assert.equal(f.client.decorate('/send', {}).orchestratorGeneration, 3);
    if (recovery === 'expired') {
      await assert.rejects(replacement.beat());
      await assert.rejects(replacement.beat());
      assert.equal(f.row().instance, 'original');
    }
  });
}
