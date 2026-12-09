import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { fixture } from './b5-fixture.mjs';
import { routeDispatcher } from '../../hub/routes/dispatcher.mjs';

async function routes(t) {
  const f = await fixture(t);
  const service = { store: f.store, admission: f.admission, executor: {}, orgId: () => 'org',
    readAdvice: async client => ({ snapshot: (await client.query('SELECT row FROM dispatcher_snapshots')).rows[0].row,
      policy: (await client.query('SELECT row FROM dispatcher_policies')).rows[0].row }),
    projectDecision: decision => decision };
  const call = async (method, path, input = {}, options = {}) => {
    const headers = {};
    const ctx = { AUTH_MODE: 'enforce', dispatcher: service, canRead: () => true,
      body: async () => input, json: (_res, status, body) => ({ status, body, headers }), ...options.ctx };
    return routeDispatcher({ req: { method }, res: { setHeader: (key, value) => { headers[key] = value; } },
      q: {}, P: path, auth: { ok: true, pubkey: 'writer', identity: {}, ...options.auth }, ctx });
  };
  return { ...f, service, call };
}

test('signed dispatch exposes durable receipt and scoped reconciliation without launch capabilities', async t => {
  const f = await routes(t);
  const first = await f.call('POST', '/dispatch', f.request());
  assert.equal(first.status, 202);
  assert.equal((await f.call('POST', '/dispatch', f.request())).status, 200);
  const read = await f.call('GET', `/dispatch/${first.body.attemptId}`);
  assert.equal(read.status, 200);
  assert.equal(read.body.state, 'reserved');
  assert.equal('launchToken' in read.body, false);
  assert.equal((await f.call('GET', `/dispatch/${first.body.attemptId}`, {}, { ctx: { canRead: () => false } })).status, 404);
  assert.equal((await f.call('POST', '/dispatch', { ...f.request(), extra: true })).status, 422);
  assert.equal((await f.call('POST', '/dispatch', f.request(), { ctx: { AUTH_MODE: 'off' } })).status, 403);
  assert.equal((await f.call('POST', '/dispatch', f.request(), { ctx: { dispatcher: null } })).status, 503);
  assert.equal(await f.call('POST', '/dispatch/x/acceptance'), false);
});

test('advice persists immutable decisions and refuses fabricated card age or revoked readers', async t => {
  const f = await routes(t);
  const request = { schemaVersion: 1, project: 'p', snapshotId: f.snapshot.id, policyVersion: f.policy.version,
    cards: f.snapshot.readyQueue };
  const result = await f.call('POST', '/advise', request);
  assert.equal(result.status, 200);
  assert.equal(result.body.dispatchable, true);
  assert.equal(result.body.decision.id, f.decision.id);
  assert.equal((await f.call('POST', '/advise', { ...request, cards: [{ ...request.cards[0], readySinceMs: 0 }] })).status, 409);
  assert.equal((await f.call('POST', '/advise', { ...request, project: 'hidden' })).status, 403);
  await f.pool.query("UPDATE identities SET revoked_at=1 WHERE pubkey='writer'");
  assert.equal((await f.call('POST', '/advise', request)).status, 403);
});

test('lock timeout is explicit 503 with stable retry instructions and no implicit admission', async t => {
  const f = await routes(t);
  f.service.admission = { dispatch: async () => { throw Object.assign(new Error('admission_busy'), { code: 'admission_busy', status: 503 }); } };
  const result = await f.call('POST', '/dispatch', f.request());
  assert.equal(result.status, 503);
  assert.equal(result.headers['Retry-After'], '1');
  assert.equal(result.body.retryable, true);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_attempts')).rows[0].n, 0);
});
