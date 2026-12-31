import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { drillEnv } from '../drill-env.mjs';
import { ended, eventually } from '../lib/waits.mjs';
import { leaseClient } from '../../lib/orchestration.mjs';
import { createLeases, routeLease } from '../../hub/orchestrator-leases.mjs';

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
  return { leases, client: connect('original'), connect, requests, advance: ms => { time += ms; }, calls: () => calls, row: () => row, change: fields => { row = { ...row, ...fields }; } };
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

test('the primary takes the lease back from a standby that stepped in while it slept', async () => {
  const hosts = ['laptop', 'server'].map(machine => ({ project: 'demo', session: machine + ':demo', machine, pubkey: machine }));
  let row, time = 1000;
  const store = { read: () => row, locked: async (_, run) => run(row, next => { row = next; }) };
  const leases = createLeases({ policies: new Map([['demo', hosts]]), store, now: () => time });
  const [primary, standby] = hosts.map(host => leaseClient(host, async (_, input) => {
    const { status, body } = await leases.acquire('demo', { trusted: true, pubkey: host.pubkey, instancePubkey: host.machine, identity: { name: host.session } }, input);
    return { ok: status === 200, status, json: body };
  }));
  await primary.beat();
  time += 300_000;
  await standby.beat();
  assert.equal(row.machine, 'server');
  assert.equal((await primary.beat()).generation, 3);
  assert.equal(row.machine, 'laptop');
  await assert.rejects(standby.beat(), /held by laptop:demo/);
  await primary.release();
  assert.equal((await standby.beat()).machine, 'server');
});

test('the hub logs a lost lease once, not on every retry', async () => {
  const f = fixture();
  const events = [];
  const client = leaseClient({ project: 'demo', session: 'laptop:demo', machine: 'laptop' }, async (_, input) => {
    let answer;
    await routeLease({ req: { method: 'POST' }, res: null, q: {}, P: '/orchestrator/lease',
      auth: { trusted: true, pubkey: 'key', instancePubkey: 'original', identity: { name: 'laptop:demo' } },
      ctx: { leases: f.leases, state: { projectMeta: { demo: { autonomy: 'ask' } }, tasks: [] }, body: async () => input, canon: name => name,
        appendEvent: type => events.push(type), json: (_, status, json) => { answer = { ok: status === 200, status, json }; } } });
    return answer;
  });
  await client.beat();
  await f.connect('replacement').beat();
  for (let beat = 0; beat < 3; beat++) await assert.rejects(client.beat(), /current orchestrator lease required/);
  assert.deepEqual(events.filter(type => type === 'orchestrator.lease_lost'), ['orchestrator.lease_lost']);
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

// #19101: a busy machine lost the hub's answer, then met its own lease under a generation it never heard of.
function losingAnswers() {
  const f = fixture();
  let losing = 0;
  const events = [];
  const ctx = { leases: f.leases, state: { projectMeta: { demo: { autonomy: 'ask' } }, tasks: [], peers: {} }, canon: name => name,
    body: async req => req.input, json: (_, status, json) => ({ ok: status === 200, status, json }), appendEvent: type => events.push(type) };
  const connect = instance => leaseClient({ project: 'demo', session: 'laptop:demo', machine: 'laptop' }, async (P, input) => {
    const answer = await routeLease({ req: { method: 'POST', input }, res: null, q: {}, P, ctx,
      auth: { trusted: true, pubkey: 'key', instancePubkey: instance, identity: { name: 'laptop:demo' } } });
    if (!answer.ok || !losing) return answer;
    losing--;
    return { ok: false, status: 0, json: null };
  });
  return { ...f, client: connect('original'), connect, events, loseNext: () => { losing = 1; } };
}

test('a relay whose own new claim went unanswered has the lease back on its next beat', async () => {
  const f = losingAnswers();
  await f.client.beat();
  f.advance(300_000);
  f.loseNext();
  await assert.rejects(f.client.beat());
  assert.equal(f.row().generation, 2);
  const lost = f.events.length;
  assert.equal((await f.client.beat()).generation, 2);
  assert.equal(f.client.decorate('/send', {}).orchestratorGeneration, 2);
  assert.equal(f.events.length, lost, 'its own lease is no loss');
});

test('a write after a lost renewal answer gets the lease back at once', async () => {
  const f = losingAnswers();
  await f.client.beat();
  f.loseNext();
  await assert.rejects(f.client.beat());
  await f.client.recover('/register');
  assert.throws(() => f.client.decorate('/send', {}), /lease lost/);
  await f.client.recover('/send');
  assert.equal(f.client.decorate('/send', {}).orchestratorGeneration, 1);
});

test('a write never takes the lease from a live second copy of the session', async () => {
  const f = losingAnswers();
  await f.client.beat();
  const twin = f.connect('twin');
  await twin.beat();
  for (let write = 0; write < 3; write++) {
    await assert.rejects(f.client.beat());
    await f.client.recover('/send');
    assert.throws(() => f.client.decorate('/send', {}), /held by laptop:demo/);
    assert.equal(f.row().instance, 'twin');
    assert.equal((await twin.beat()).generation, 2);
  }
});

test('whether the session gave the lease up is asked only when a write has lost it', async () => {
  const f = losingAnswers();
  let asked = 0;
  const yields = () => { asked++; return true; };
  await f.client.beat();
  await f.client.recover('/send', yields);
  await f.client.recover('/register', yields);
  assert.equal(asked, 0);
  f.loseNext();
  await assert.rejects(f.client.beat());
  await f.client.recover('/register', yields);
  assert.equal(asked, 0);
  await f.client.recover('/send', yields);
  assert.equal(asked, 1);
  assert.throws(() => f.client.decorate('/send', {}), /lease lost/, 'a session that gave it up does not ask');
});

test('a relay ends with its session, also when its beats come faster than their answers', async () => {
  // Every answer takes several beats, so one request is always under way.
  const hub = createServer((req, res) => { req.resume(); setTimeout(() => res.end('{}'), 100); });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const home = mkdtempSync(join(tmpdir(), 'relay-end-'));
  const relay = spawn(process.execPath, [fileURLToPath(new URL('../../mcp.mjs', import.meta.url))], { cwd: home, stdio: ['pipe', 'ignore', 'pipe'],
    env: { ...drillEnv(), HOME: home, AGENT_BUS_DIR: join(home, 'bus'), RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_SESSION: 'box:demo', RELAY_PROJECT: 'demo', RELAY_HEARTBEAT_MS: '20' } });
  let said = '';
  relay.stderr.on('data', data => { said += data; });
  try {
    await eventually(() => said.includes('connected as box:demo'), 'the relay to connect');
    relay.stdin.end();
    assert.equal(await ended(relay), 0);
  } finally { relay.kill('SIGKILL'); hub.closeAllConnections(); hub.close(); rmSync(home, { recursive: true, force: true }); }
});
