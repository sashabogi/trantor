import { test as unitTest } from 'node:test';
import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { breakerFailure, blockingBreakers, createBreakers } from '../../lib/dispatcher/breakers.mjs';
import { fixture, NOW } from './b5-fixture.mjs';

const scope = { domain: 'account', provider: 'provider', accountId: 'account', model: null, machine: null };
async function fundedProbe(f) {
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  await f.pool.query(`UPDATE dispatcher_attempts SET row=row || '{"probe":true}'::jsonb WHERE id=$1`, [admitted.attemptId]);
  return admitted.attemptId;
}
unitTest('scopes, bounded backoff, Retry-After and redacted cause', () => {
  let previous = null;
  for (let n = 1; n <= 8; n++) {
    previous = breakerFailure({ previous, scope, code: '429', cause: 'sk-secret-123456789', nowMs: NOW });
    assert.equal(previous.retryAtMs, NOW + Math.min(1_800_000, 60_000 * 2 ** (n - 1)));
    assert.ok(!previous.lastCause.includes('secret'));
  }
  assert.equal(blockingBreakers([previous], { provider: 'provider', accountId: 'other' }).length, 0);
  assert.equal(blockingBreakers([previous], { provider: 'provider', accountId: 'account' }).length, 1);
  const retry = breakerFailure({ scope, code: '403', cause: 'denied', nowMs: NOW, retryAtMs: NOW + 4_000_000 });
  assert.equal(retry.retryAtMs, NOW + 4_000_000);
  assert.equal(retry.requiresEvidenceChange, true);
});

test('ten simultaneous recovery requests reserve exactly one half-open probe', async t => {
  const f = await fixture(t);
  const probeId = await fundedProbe(f);
  const breakers = createBreakers({ store: f.store, clock: f.clock });
  const opened = await breakers.fail('org', { scope, code: '429', cause: 'limited' });
  const reserve = async client => {
    await client.query("INSERT INTO dispatcher_audit VALUES('org','probe-reservation',1,'{}')");
    return probeId;
  };
  assert.equal(await breakers.probe('org', { breakerId: opened.id, reserve }), null);
  f.setNow(opened.retryAtMs);
  assert.equal(await breakers.probe('org', { breakerId: opened.id, reserve: async () => null }), null);
  const result = await Promise.all(Array.from({ length: 10 }, () => breakers.probe('org', { breakerId: opened.id, reserve })));
  assert.equal(result.filter(Boolean).length, 1);
  assert.equal(await breakers.succeed('org', { breakerId: opened.id, attemptId: 'wrong' }), false);
  assert.equal(await breakers.succeed('org', { breakerId: opened.id, attemptId: probeId }), true);
});

test('401/403 recovery also needs fresh entitlement evidence or an operator recheck', async t => {
  const f = await fixture(t);
  const probeId = await fundedProbe(f);
  const breakers = createBreakers({ store: f.store, clock: f.clock });
  const opened = await breakers.fail('org', { scope, code: '403', cause: 'denied' });
  f.setNow(opened.retryAtMs);
  const request = { breakerId: opened.id, reserve: async () => probeId };
  assert.equal(await breakers.probe('org', request), null);
  assert.equal((await breakers.probe('org', { ...request, evidenceChanged: true })).state, 'half-open');
});

test('a claimed probe identifier without a funded bounded lease rolls back and keeps breaker open', async t => {
  const f = await fixture(t);
  const breakers = createBreakers({ store: f.store, clock: f.clock });
  const opened = await breakers.fail('org', { scope, code: '429', cause: 'limited' });
  f.setNow(opened.retryAtMs);
  await assert.rejects(breakers.probe('org', { breakerId: opened.id, reserve: async () => 'invented' }), { code: 'probe_unfunded' });
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_breakers')).rows[0].row.state, 'open');
});
