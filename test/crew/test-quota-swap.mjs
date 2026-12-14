import test from 'node:test';
import assert from 'node:assert/strict';
import { continueParkedSeat } from '../../bin/crew/continue.mjs';
import { swapOptions } from '../../bin/crew/swap.mjs';
import { routeContractTransfer } from '../../hub/routes/contract-transfer.mjs';
import { routeMessages } from '../../hub/routes/messages.mjs';

const project = 'drill', from = 'kimi-1:drill', to = 'kimi-2:drill';
const ctx = { project, hub: 'http://fixture', dir: '/fixture', env: { RELAY_SESSION: from } };
const peers = [{ session: from, status: 'parked (exhausted)', phase: 'parked', machine: 'studio-mac' },
  { session: to, phase: 'idle', online: true, machine: 'linuxbox', card: 0 }];
test('keep-parked swap uses up on chosen machine, waits idle, transfers without stopping source', async () => {
  const calls = [];
  const options = swapOptions(['kimi-1', 'kimi:model', '--keep-parked', '--machine', 'linuxbox']);
  const result = await continueParkedSeat(ctx, options, {
    get: async () => ({ ok: true, json: { peers } }),
    run: async args => { calls.push(args); return { ok: true, seat: 'kimi-2' }; },
    post: async (path, body) => { calls.push(body); return { ok: true, json: { ok: true, moved: [10] } }; },
  });
  assert.deepEqual(calls[0], ['up', 'kimi:model', '--await-contract', '--difficulty', 'medium', '--machine', 'linuxbox']);
  assert.equal(calls[1].redeliver, true);
  assert.equal(calls[1].readySession, to);
  assert.equal(result.keptParked, true);
  assert.equal(result.to, 'kimi-2');
});
test('idle alternate-account seat can take the contract without a new launch', async () => {
  const result = await continueParkedSeat(ctx, swapOptions(['kimi-1', 'kimi', '--keep-parked', '--to-seat', 'kimi-2']), {
    get: async () => ({ ok: true, json: { peers } }), run: async () => assert.fail('should reuse account seat'),
    post: async () => ({ ok: true, json: { ok: true, moved: [10] } }),
  });
  assert.equal(result.to, 'kimi-2');
});
test('unready replacement cannot take ownership and up failure propagates', async () => {
  await assert.rejects(continueParkedSeat(ctx, swapOptions(['kimi-1', 'kimi', '--keep-parked']), {
    get: async () => ({ ok: true, json: { peers } }), run: async () => { throw new Error('placement unavailable'); },
  }), /placement unavailable/);
  await assert.rejects(continueParkedSeat(ctx, swapOptions(['kimi-1', 'kimi', '--keep-parked', '--to-seat', 'kimi-2']), {
    get: async () => ({ ok: true, json: { peers: [peers[0], { ...peers[1], phase: 'working' }] } }),
  }), /idle/);
});
function hubFixture() {
  const state = { seq: 100, peers: { [from]: { status: 'parked (exhausted)', project, lastSeen: 1 },
    [to]: { phase: 'idle', card: 0, project, lastSeen: 1 } },
    messages: [{ id: 10, to: from, from: 'orch:drill', text: 'Contract #42', project }],
    tasks: [{ id: 42, project, assignee: from, status: 'doing' }] };
  let response;
  const context = { state, scopeAllows: () => false, now: () => 1000,
    contractsFor: () => [{ id: 10, to: from }], copyMessage: m => m, copyTask: t => t,
    appendTaskLog: () => {}, appendCardEvent: () => {}, appendEvent: () => {}, markDirty: () => {},
    json: (res, code, data) => { response = { code, data }; return true; },
    body: async () => ({ from, to, project, readySession: to, redeliver: true }),
    canUseInboxSession: () => true, touch: () => {}, inboxWindow: since => ({ since: Number(since), rewound: false }),
    deliverable: (m, session) => m.to === session, inboxReadable: () => true,
    markDelivered: () => {}, inboxResponse: (auth, messages, cursor) => ({ messages, cursor }),
  };
  return { state, context, response: () => response };
}
test('self-rescue is confined to own exhausted seat; ownership and original ids survive transfer', async () => {
  const f = hubFixture();
  const request = { req: { method: 'POST' }, P: '/contracts/transfer', auth: { identity: { name: from } }, ctx: f.context };
  await routeContractTransfer(request);
  assert.equal(f.response().code, 200);
  assert.equal(f.state.tasks[0].assignee, to);
  assert.equal(f.state.messages[0].id, 10);
  assert.equal(f.state.messages[0].to, to);
  assert.equal(f.state.messages[0].transferSeq, 101);
  await routeMessages({ req: { method: 'GET' }, P: '/inbox', q: { session: to, since: 100 }, ctx: f.context });
  assert.equal(f.response().data.messages[0].id, 10);
  assert.equal(f.response().data.cursor, 101);
  await routeMessages({ req: { method: 'GET' }, P: '/inbox', q: { session: to, since: 101 }, ctx: f.context });
  assert.equal(f.response().data.messages.length, 0);
  for (const signer of ['other:drill', from]) {
    const g = hubFixture(); g.state.peers[from].status = 'parked (auth)';
    await routeContractTransfer({ ...request, auth: { identity: { name: signer } }, ctx: g.context });
    assert.equal(g.response().code, 403);
    assert.equal(g.state.tasks[0].assignee, from);
  }
});
test('another active card on the destination prevents concurrent rescue races', async () => {
  const f = hubFixture(); f.state.tasks.push({ id: 43, project, assignee: to, status: 'doing' });
  await routeContractTransfer({ req: { method: 'POST' }, P: '/contracts/transfer', auth: { identity: { name: from } }, ctx: f.context });
  assert.equal(f.response().code, 409);
  assert.equal(f.state.tasks[0].assignee, from);
});

test('missing transferable contract never moves a card into an unwoken seat', async () => {
  const f = hubFixture(); f.state.messages = [];
  await routeContractTransfer({ req: { method: 'POST' }, P: '/contracts/transfer', auth: { identity: { name: from } }, ctx: f.context });
  assert.equal(f.response().code, 409);
  assert.equal(f.state.tasks[0].assignee, from);
});

test('new replacement may register before its idle phase arrives', async () => {
  let reads = 0;
  const result = await continueParkedSeat(ctx, swapOptions(['kimi-1', 'kimi', '--keep-parked']), {
    get: async () => ({ ok: true, json: { peers: [peers[0], { ...peers[1], phase: ++reads < 3 ? '' : 'idle' }] } }),
    run: async () => ({ ok: true, seat: 'kimi-2' }),
    post: async () => ({ ok: true, json: { ok: true, moved: [10] } }),
  });
  assert.equal(result.ok, true);
  assert.equal(reads, 3);
});
