import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { fixture, NOW } from './b5-fixture.mjs';
import { createSnapshot, canonicalHash } from '../../lib/dispatcher/snapshot.mjs';
import { createPolicy } from '../../lib/dispatcher/policy.mjs';
import { plan } from '../../lib/dispatcher/planner.mjs';

async function escrowFixture(t, amount = 300) {
  const f = await fixture(t, { count: 2, remaining: 100 });
  const { hash: _policyHash, ...rawPolicy } = f.policy;
  const override = { id: 'override1', accountId: 'account', windowId: 'daily', escrowPoolId: 'pool-window',
    amount, unit: 'usdMicros', expiresAtMs: NOW + 60_000, approvalId: 'owner-approval', reason: 'bounded shared allowance' };
  const policy = createPolicy({ ...rawPolicy, version: 'escrow-policy', accountOverrides: [override] });
  const original = f.snapshot.accounts[0];
  const poolWindow = { ...original.windows[0], id: 'pool-window', accountId: 'pool-account', capacity: 1000,
    remaining: { ...original.windows[0].remaining, value: 1000 } };
  const { id: _id, hash: _hash, ...rawSnapshot } = f.snapshot;
  const snapshot = createSnapshot({ ...rawSnapshot, policyVersion: policy.version,
    accounts: [original, { ...original, id: 'pool-account', windows: [poolWindow] }] });
  const decision = plan({ snapshot, policy, cards: snapshot.readyQueue });
  await f.pool.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4)', ['org', policy.version, policy.hash, policy]);
  await f.pool.query('INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6)', ['org', snapshot.id, snapshot.hash, policy.version, NOW, snapshot]);
  await f.pool.query('INSERT INTO dispatcher_decisions VALUES($1,$2,$3,$4,$5,$6,$7)', ['org', decision.id, 'p', snapshot.id, policy.version, NOW, decision]);
  for (const card of [1, 2]) await f.change(card, a => {
    a.policy = policy; a.snapshot = snapshot;
    a.windowLedgers.push({ accountId: 'pool-account', windowId: 'pool-window', unit: 'usdMicros',
      availableBeforeReserve: 1000, externalHold: 0, reflection: [], evidenceId: 'pool-observation' });
  });
  const request = card => ({ ...f.request(card), decisionId: decision.id, expectedPolicyVersion: policy.version });
  return { ...f, request };
}

test('approved escrow reserves one real window once across leases and replay', async t => {
  const f = await escrowFixture(t);
  await f.admission.dispatch('org', f.request(1), f.actor);
  await f.admission.dispatch('org', f.request(2), f.actor);
  assert.equal((await f.admission.dispatch('org', f.request(1), f.actor)).replayed, true);
  const grants = (await f.pool.query('SELECT * FROM dispatcher_escrow_reservations')).rows;
  assert.equal(grants.length, 1);
  assert.equal(grants[0].account_id, 'pool-account');
  assert.equal(Number(grants[0].amount), 300);
  const holds = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows.map(r => r.row.holds[0].amount);
  assert.deepEqual(holds, [200, 200]);
});

test('unfunded or unknown real escrow window rolls back both grant and attempt', async t => {
  const f = await escrowFixture(t, 1100);
  await assert.rejects(f.admission.dispatch('org', f.request(1), f.actor), { code: 'escrow_unavailable' });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_escrow_reservations')).rows[0].n, 0);
  const unknown = await escrowFixture(t);
  await unknown.change(1, a => { a.windowLedgers[1].availableBeforeReserve = null; });
  await assert.rejects(unknown.admission.dispatch('org', unknown.request(1), unknown.actor), { code: 'escrow_unavailable' });
  assert.equal((await unknown.pool.query('SELECT count(*)::int n FROM dispatcher_attempts')).rows[0].n, 0);
});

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
