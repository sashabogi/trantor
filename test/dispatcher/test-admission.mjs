import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, NOW } from './b5-fixture.mjs';
import { createSnapshot, canonicalHash } from '../../lib/dispatcher/snapshot.mjs';

test('dispatch atomically commits H, generation, exclusive claims, audit and one launch', async t => {
  const f = await fixture(t);
  const result = await f.admission.dispatch('org', f.request(), f.actor);
  assert.equal(result.state, 'reserved');
  assert.equal(result.generation, 1);
  const lease = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  assert.equal(lease.charges[0].estimate, 100);
  assert.equal(lease.charges[0].maxLiability, 200);
  assert.equal(lease.holds[0].amount, 200);
  assert.equal(lease.claims.length, 2);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_outbox')).rows[0].n, 1);
  assert.equal((await f.pool.query('SELECT admissions::int FROM dispatcher_scheduling')).rows[0].admissions, 1);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_audit')).rows[0].n, 1);
});

test('20 concurrent duplicate keys resolve the same durable attempt; changed payload conflicts', async t => {
  const f = await fixture(t);
  const results = await Promise.all(Array.from({ length: 20 }, () => f.admission.dispatch('org', f.request(), f.actor)));
  assert.equal(new Set(results.map(r => r.attemptId)).size, 1);
  assert.equal(results.filter(r => !r.replayed).length, 1);
  await assert.rejects(f.admission.dispatch('org', { ...f.request(), cardRevision: 2 }, f.actor), { code: 'idempotency_conflict' });
  f.store.closeAdmission();
  assert.equal((await f.admission.dispatch('org', f.request(), f.actor)).replayed, true);
});

test('all windows use H, and insufficient or unknown balances commit nothing', async t => {
  const f = await fixture(t, { remaining: 150 });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'budget_deferred' });
  await f.change(1, a => { a.windowLedgers[0].availableBeforeReserve = null; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'budget_deferred' });
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_attempts')).rows[0].n, 0);
});

test('stale card, frozen binding and unqualified spend bounds refuse before reservation', async t => {
  const f = await fixture(t);
  await f.change(1, a => { a.card.revision = 2; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'card_stale' });
  await f.change(1, a => { a.card.revision = 1; a.binding.frozen = true; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'account_binding_changed' });
  await f.change(1, a => { a.binding.frozen = false; a.adapter.inFlightBounds = []; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'spend_unbounded' });
  await f.change(1, a => { a.adapter.qualified = false; });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'dispatch_unavailable' });
});

test('revoked identity cannot replay; corrupted snapshots and stale source revisions cannot dispatch', async t => {
  const f = await fixture(t);
  await f.pool.query("UPDATE identities SET revoked_at=1 WHERE pubkey='writer'");
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'permission_denied' });
  await f.pool.query("UPDATE identities SET revoked_at=NULL WHERE pubkey='writer'");
  await f.change(1, a => {
    const { id: _id, hash: _hash, ...snapshot } = a.snapshot;
    a.snapshot = createSnapshot({ ...snapshot, revision: 2 });
  });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'snapshot_stale' });
  await f.pool.query("UPDATE dispatcher_snapshots SET row=jsonb_set(row,'{hash}','\"corrupt\"')");
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'snapshot_invalid' });
});

test('decision order cannot skip another ready card, and claims remain exclusive across dispatches', async t => {
  const f = await fixture(t, { count: 2 });
  const order = f.decision.assignments.filter(a => a.candidate).map(a => a.card);
  assert.equal(order.length, 2);
  await assert.rejects(f.admission.dispatch('org', f.request(order[1]), f.actor), { code: 'schedule_changed' });
  await f.admission.dispatch('org', f.request(order[0]), f.actor);
  await assert.rejects(f.admission.dispatch('org', f.request(order[0], 'new-key'), f.actor), { code: 'attempt_conflict' });
  await f.admission.dispatch('org', f.request(order[1]), f.actor);
  assert.equal((await f.pool.query('SELECT admissions::int FROM dispatcher_scheduling')).rows[0].admissions, 2);
});

test('kill switch and balance freshness are checked at the commit boundary', async t => {
  const f = await fixture(t);
  await f.change(1, a => {
    a.policy.kill.fleet = true;
    const { hash: _hash, ...content } = a.policy;
    a.policy.hash = canonicalHash(content);
  });
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'kill_switch' });
  await f.change(1, a => {
    a.policy.kill.fleet = false;
    const { hash: _hash, ...content } = a.policy;
    a.policy.hash = canonicalHash(content);
  });
  f.setNow(NOW + f.policy.balanceTtlMs + 1);
  await assert.rejects(f.admission.dispatch('org', f.request(), f.actor), { code: 'budget_deferred' });
});
