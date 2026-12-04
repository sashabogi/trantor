import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { evidenceString } from '../../lib/dispatcher/accounts.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { plan } from '../../lib/dispatcher/planner.mjs';
import { createDispatcherStore } from '../../lib/dispatcher/store.mjs';
import { createAdmission } from '../../lib/dispatcher/admission.mjs';
import { fixture, NOW } from './b5-fixture.mjs';
import { createExecutor } from '../../lib/dispatcher/executor.mjs';
import { createFinancialOperations, affectedLeaseSetHash } from '../../lib/dispatcher/admission.mjs';
import { createCrewAdapter } from '../../lib/dispatcher/harness/crew.mjs';
import { createMemoryStore } from '../../lib/dispatcher/harness/contract.mjs';
import { createFakeSupervisor, createFakeProvider, createFakeBoundary } from './fake-supervisor.mjs';

export async function executionFixture(t, options = {}) {
  const f = await fixture(t, options);
  const faults = {};
  const supervisor = createFakeSupervisor(faults);
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ store: createMemoryStore(), supervisor, provider,
    boundary: createFakeBoundary(), clock: f.clock, publication: { preserve: async launch => ({
      baseSha: launch.baseSha, harvestRef: 'refs/heads/harvest/1', artifact: { contentHash: 'sha256:fixture-checkpoint' } }) } });
  const executor = createExecutor({ store: f.store, adapterFor: async () => adapter,
    readAuthority: f.readAuthority, clock: f.clock });
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  return { ...f, faults, supervisor, provider, adapter, executor, admitted };
}

async function repairFixture(f, { idle = false } = {}) {
  const keys = generateKeyPairSync('ed25519');
  const collectorPubkey = Buffer.from(keys.publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex');
  await f.pool.query('INSERT INTO identities VALUES($1,$2,$3,$4,NULL)', [collectorPubkey, 'org', 'tool', {}]);
  const authority = { seat: { seatId: 'seat-0', machine: 'host', accountId: idle ? null : 'account',
    bindingRevision: 'r1', credentialFingerprint: 'secret-fingerprint', credentialRevision: 'cred1' },
    evidence: { id: 'evidence1', collectorPubkey, seatId: 'seat-0', machine: 'host', provider: 'provider',
      billingSubject: 'target-subject', toAccountId: 'target', credentialFingerprint: 'secret-fingerprint',
      credentialRevision: 'cred1', observedAtMs: f.clock(), signature: '' },
    accounts: [{ id: 'account', provider: 'provider', subject: 'old-subject', status: 'verified' },
      { id: 'target', provider: 'provider', subject: 'target-subject', status: 'verified' }],
    policyVersion: 'p1', collectorAuthorized: true, unaccountedUsage: false, uncertainCharges: [] };
  authority.evidence.signature = sign(null, Buffer.from(evidenceString(authority.evidence)), keys.privateKey).toString('base64');
  await f.pool.query('CREATE TABLE test_repair(row jsonb)');
  await f.pool.query('INSERT INTO test_repair VALUES($1)', [authority]);
  const readRepairAuthority = async client => (await client.query('SELECT row FROM test_repair')).rows[0].row;
  const finance = createFinancialOperations({ store: f.store, readAuthority: f.readAuthority, readRepairAuthority, clock: f.clock,
    readSettlement: async client => (await client.query('SELECT row FROM test_settlement')).rows[0].row });
  const leases = (await f.pool.query("SELECT row FROM dispatcher_leases WHERE state IN ('held','quarantined')")).rows.map(r => r.row);
  const request = { schemaVersion: 1, idempotencyKey: 'repair', expectedBindingRevision: 'r1',
    expectedFromAccountId: idle ? null : 'account', toAccountId: 'target', identityEvidenceId: 'evidence1',
    expectedAffectedLeaseSetHash: affectedLeaseSetHash(leases), expectedPolicyVersion: 'p1',
    outstandingLeaseAction: 'stop-settle-reacquire', reason: 'collector confirmed rotated credential' };
  const changeRepair = async change => {
    const next = await readRepairAuthority(f.pool);
    change(next);
    await f.pool.query('UPDATE test_repair SET row=$1', [next]);
  };
  return { ...f, finance, repairRequest: request, changeRepair,
    repair: (input = request, actor = { pubkey: 'owner' }) => finance.repairBinding('org', 'seat-0', input, actor) };
}

async function refresh(f) {
  const { id: _id, hash: _hash, ...input } = f.snapshot;
  const counters = (await f.pool.query('SELECT row FROM dispatcher_scheduling')).rows[0].row;
  const snapshot = createSnapshot({ ...input, revision: input.revision + Number(counters.admissions) + 1,
    asOfMs: f.clock(), schedulingCounters: counters });
  const decision = plan({ snapshot, policy: f.policy, cards: snapshot.readyQueue });
  await f.pool.query('INSERT INTO dispatcher_snapshots VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING',
    ['org', snapshot.id, snapshot.hash, snapshot.policyVersion, snapshot.asOfMs, snapshot]);
  await f.pool.query('INSERT INTO dispatcher_decisions VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING',
    ['org', decision.id, 'p', snapshot.id, snapshot.policyVersion, f.clock(), decision]);
  await f.change(1, authority => { authority.snapshot = snapshot; });
  return { snapshot, decision, request: { ...f.request(1, `revision-${snapshot.revision}`), decisionId: decision.id } };
}

test('project kill fences in one transaction; clearing it cannot restart fenced work', async t => {
  const f = await executionFixture(t);
  await f.executor.runOnce('org', 'launch');
  await assert.rejects(f.executor.kill('org', { project: 'p', enabled: true, reason: 'operator stop' }, f.actor), { status: 403 });
  assert.equal((await f.executor.kill('org', { project: 'p', enabled: true, reason: 'operator stop' }, { pubkey: 'owner' })).stopped, 1);
  await assert.rejects(f.admission.dispatch('org', f.request(1, 'after-kill'), f.actor), { code: 'kill_switch' });
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
  await f.executor.kill('org', { project: 'p', enabled: false, reason: 'review complete' }, { pubkey: 'owner' });
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'stopping');
  await f.executor.runOnce('org', 'stop');
  assert.equal(f.supervisor.launches(), 1);
});

test('restart rebuilds missing claims, preserves conservation and observes an existing token', async t => {
  const f = await executionFixture(t);
  await f.executor.runOnce('org', 'launch');
  const { snapshot } = await refresh(f);
  await f.pool.query('DELETE FROM dispatcher_claims');
  const store = createDispatcherStore({ pool: f.pool, transaction: f.transaction });
  const restarted = createExecutor({ store, adapterFor: async () => f.adapter, readAuthority: f.readAuthority, clock: f.clock });
  assert.equal(store.isReady('org'), false);
  const result = await restarted.recover('org', { snapshotId: snapshot.id, policyVersion: 'p1' });
  assert.equal(result.claims, 2);
  assert.equal(store.isReady('org'), true);
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
  await restarted.runOnce('org', 'restart-observe');
  assert.equal(f.supervisor.launches(), 1);
  await f.pool.query("UPDATE dispatcher_leases SET row=jsonb_set(row,'{holds,0,amount}','0')");
  await assert.rejects(restarted.recover('org', { snapshotId: snapshot.id, policyVersion: 'p1' }), { code: 'recovery_inconsistent' });
  assert.equal(store.isReady('org'), false);
});

test('replacement requires proved handoff, increments generations and caps the card at two swaps', async t => {
  const f = await executionFixture(t);
  const readReplacement = async (client, { previousAttemptId, candidate }) => {
    const row = (await client.query('SELECT row FROM dispatcher_attempt_generations WHERE attempt_id=$1 ORDER BY generation DESC LIMIT 1', [previousAttemptId])).rows[0].row;
    return { verified: true, previousAttemptId, checkpointRef: row.checkpointRef || 'missing',
      baseSha: 'a'.repeat(40), targetMachine: candidate.machine, receiptId: `fetch-${previousAttemptId}` };
  };
  const admission = createAdmission({ store: f.store, readAuthority: f.readAuthority, readReplacement, clock: f.clock });
  let parent = f.admitted.attemptId;
  for (let swap = 1; swap <= 3; swap++) {
    await f.executor.runOnce('org', 'launch');
    const next = await refresh(f);
    await assert.rejects(admission.replace('org', { ...next.request, idempotencyKey: `early-${swap}` }, parent, f.actor), { code: 'handoff_unresolved' });
    await f.executor.stop('org', parent, 'swap', f.actor);
    await f.executor.runOnce('org', 'stop');
    const request = { ...next.request, idempotencyKey: `swap-${swap}` };
    if (swap === 3) {
      await assert.rejects(admission.replace('org', request, parent, f.actor), { code: 'swap_limit' });
      break;
    }
    const child = await admission.replace('org', request, parent, f.actor);
    assert.equal(child.generation, swap + 1);
    assert.equal((await f.store.attempt('org', child.attemptId)).swapCount, swap);
    assert.equal((await f.pool.query('SELECT admissions::int FROM dispatcher_scheduling')).rows[0].admissions, 1);
    parent = child.attemptId;
  }
  assert.equal(f.supervisor.launches(), 3);
});

test('signed idle binding repair is owner-only, replayable, and creates no allowance', async t => {
  const f = await repairFixture(await fixture(t), { idle: true });
  await assert.rejects(f.repair(f.repairRequest, f.actor), { status: 403 });
  await assert.rejects(f.repair({ ...f.repairRequest, expectedBindingRevision: 'stale' }), { code: 'binding_stale' });
  await assert.rejects(f.repair({ ...f.repairRequest, expectedAffectedLeaseSetHash: 'stale' }), { code: 'lease_set_changed' });
  const result = await f.repair();
  assert.equal(result.status, 200);
  assert.equal(result.body.state, 'applied');
  assert.notEqual(result.body.newBindingRevision, 'r1');
  assert.equal((await f.repair()).body.replayed, true);
  await assert.rejects(f.repair({ ...f.repairRequest, reason: 'different' }), { code: 'idempotency_conflict' });
  const binding = (await f.pool.query('SELECT * FROM dispatcher_account_bindings')).rows[0];
  assert.equal(binding.account_id, 'target');
  assert.equal(Number(binding.revision), 2);
  assert.equal(binding.row.history[0].accountId, null);
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_leases')).rows[0].n, 0);
  assert.equal(JSON.stringify((await f.pool.query('SELECT row FROM dispatcher_audit')).rows).includes('secret-fingerprint'), false);
});

test('forged binding evidence is rejected; duplicate canonical subjects freeze implicated accounts', async t => {
  const f = await repairFixture(await fixture(t), { idle: true });
  await f.changeRepair(a => { a.evidence.signature = '00'.repeat(64); });
  await assert.rejects(f.repair(), { status: 422 });
  const other = await repairFixture(await fixture(t), { idle: true });
  await other.changeRepair(a => { a.accounts.push({ id: 'duplicate', provider: 'provider', subject: 'target-subject', status: 'verified' }); });
  assert.equal((await other.repair()).body.code, 'account_subject_conflict');
  assert.equal((await other.repair()).status, 409);
  assert.equal((await other.pool.query('SELECT count(*)::int n FROM dispatcher_account_freezes')).rows[0].n, 2);
  assert.equal((await other.pool.query('SELECT frozen FROM dispatcher_account_bindings')).rows[0].frozen, true);
});

test('live binding repair fences source, supersedes ask, preserves spend and waits for proof', async t => {
  const f = await repairFixture(await pausedFixture(t));
  const result = await f.repair();
  assert.equal(result.status, 202);
  assert.equal((await f.pool.query('SELECT state FROM dispatcher_budget_asks')).rows[0].state, 'superseded');
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 350_000);
  assert.equal((await f.finance.reconcileRepair('org', result.body.repairId)).state, 'reconciling');
  await f.executor.runOnce('org', 'repair-stop');
  assert.equal((await f.finance.reconcileRepair('org', result.body.repairId)).state, 'applied');
  const lease = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  assert.equal(lease.holds[0].accountId, 'account');
  assert.equal(lease.holds[0].amount, 310_000);
  assert.equal(lease.claims.length, 0);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).state, 'cancelled');
  await assert.rejects(f.approve(), { status: 409 });
});

test('repair expiry or policy drift never unfreezes a source writer', async t => {
  const f = await repairFixture(await executionFixture(t));
  await f.executor.runOnce('org', 'launch');
  const result = await f.repair();
  f.setNow(NOW + 1800_000);
  assert.equal((await f.finance.reconcileRepair('org', result.body.repairId)).state, 'expired');
  assert.equal((await f.pool.query('SELECT frozen FROM dispatcher_account_bindings')).rows[0].frozen, true);
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 200);
  const changed = await repairFixture(await executionFixture(t));
  const waiting = await changed.repair();
  await changed.changeRepair(a => { a.policyVersion = 'p2'; });
  assert.equal((await changed.finance.reconcileRepair('org', waiting.body.repairId)).state, 'conflicted');
  assert.equal((await changed.pool.query('SELECT account_id FROM dispatcher_account_bindings')).rows[0].account_id, 'account');
});

test('ambiguous attribution retains both accounts until linked billed correction settles once', async t => {
  const f = await repairFixture(await pausedFixture(t));
  await f.changeRepair(a => { a.uncertainCharges = [{ id: 'shadow', leaseId: f.admitted.leaseId,
    accountId: 'target', windowId: 'daily', unit: 'usdMicros', amount: 350_000, evidenceRef: 'uncertain' }]; });
  const result = await f.repair();
  await f.executor.runOnce('org', 'stop');
  assert.equal((await f.finance.reconcileRepair('org', result.body.repairId)).state, 'reconciling');
  const charges = ['account', 'target'].map((accountId, i) => ({ accountId, windowId: 'daily', unit: 'usdMicros',
    amount: i ? 310_000 : 0, confidence: 'billed', eventIds: [`correction-${i}`] }));
  const events = charges.map((charge, i) => ({ ...f.event, id: `correction-${i}`, accountId: charge.accountId,
    source: 'provider-statement', replacesEventId: i ? null : 'usage1', charges: [charge] }));
  await f.pool.query('CREATE TABLE test_settlement(row jsonb)');
  await f.pool.query('INSERT INTO test_settlement VALUES($1)', [{ verified: true, settlement: {
    id: 'settlement', leaseId: f.admitted.leaseId, evidenceRef: 'provider-request-proof',
    events, actualCharges: charges, settledHoldIds: ['shadow'] } }]);
  assert.deepEqual(await f.finance.settleBinding('org', 'settlement', { pubkey: 'owner' }), { replayed: false });
  assert.deepEqual(await f.finance.settleBinding('org', 'settlement', { pubkey: 'owner' }), { replayed: true });
  assert.equal((await f.pool.query('SELECT count(*)::int n FROM dispatcher_usage')).rows[0].n, 3);
  const holds = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds;
  assert.deepEqual(holds.map(h => h.amount), [0, 310_000]);
  assert.equal((await f.finance.reconcileRepair('org', result.body.repairId)).state, 'applied');
});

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

async function pausedFixture(t, options = {}) {
  const f = await executionFixture(t, { estimate: 200_000, bound: 50_000, ...options });
  await f.executor.runOnce('org', 'worker');
  const event = { id: 'usage1', attemptId: f.admitted.attemptId, generation: 1, accountId: 'account', requestId: 'request1',
    segmentId: null, replacesEventId: null, measurement: 'cumulative', requestSequence: 1, source: 'fixture',
    occurredAtMs: NOW, receivedAtMs: NOW, model: 'model', tokensByCategory: {}, priceVersion: 'price', rawCurrency: 'USD',
    rawAmountDecimal: '0.31', conversionQuoteId: null,
    charges: [{ accountId: 'account', windowId: 'daily', unit: 'usdMicros', amount: 310_000, confidence: 'estimated', eventIds: ['usage1'] }] };
  event.charges = f.snapshot.accounts[0].windows.map(w => ({ ...event.charges[0], windowId: w.id }));
  await f.executor.usage('org', event.attemptId, event, f.actor);
  await f.executor.runOnce('org', 'stop-worker');
  const ask = (await f.pool.query('SELECT row FROM dispatcher_budget_asks')).rows[0].row;
  const finance = createFinancialOperations({ store: f.store, readAuthority: f.readAuthority, clock: f.clock });
  const approval = { schemaVersion: 1, idempotencyKey: 'approval', action: 'approve', expectedLeaseRevision: ask.leaseRevision,
    expectedGeneration: ask.generation, expectedAccountBindingRevision: ask.accountBindingRevision,
    expectedPolicyVersion: ask.policyVersion, spendEvidenceHash: ask.spendEvidenceHash,
    newEstimates: f.snapshot.accounts[0].windows.map(w => ({ accountId: 'account', windowId: w.id, unit: 'usdMicros', totalEstimate: 400_000 })), reason: 'finish verification' };
  const approve = (input = approval, actor = { pubkey: 'owner' }) => finance.topUp('org', f.admitted.attemptId, ask.id, input, actor);
  return { ...f, finance, ask, approval, approve, event };
}

test('financial approval requires independent human organization owner and replaces E/H atomically', async t => {
  const f = await pausedFixture(t);
  for (const [id, kind, scopes] of [['project-owner', 'human', { p: 'owner' }], ['approver', 'human', { p: 'approver' }],
    ['adapter', 'tool', { '*': 'owner' }], ['producer', 'agent', { '*': 'owner' }]]) {
    await f.pool.query('INSERT INTO identities VALUES($1,$2,$3,$4,NULL)', [id, 'org', kind, scopes]);
    await assert.rejects(f.approve(f.approval, { pubkey: id }), { code: 'permission_denied' });
  }
  await assert.rejects(f.approve(f.approval, f.actor), { code: 'permission_denied' });
  const result = await f.approve();
  assert.equal(result.status, 202);
  assert.equal(result.body.generation, 2);
  assert.equal(result.body.leaseRevision, f.ask.leaseRevision + 1);
  assert.equal(result.body.charges[0].estimate, 400_000);
  assert.equal(result.body.charges[0].maxLiability, 650_000);
  assert.equal(result.body.unreflectedHolds[0].amount, 650_000);
  const command = (await f.pool.query("SELECT row FROM dispatcher_outbox WHERE command='resume'")).rows[0].row;
  assert.equal(command.resume.cumulative.spentMicros, 310_000);
  assert.equal(command.limits.maxSpendMicros, 650_000);
  assert.equal(command.resume.checkpointRef, 'sha256:fixture-checkpoint');
  assert.equal((await f.pool.query('SELECT admissions::int FROM dispatcher_scheduling')).rows[0].admissions, 1);
  const generations = (await f.pool.query('SELECT generation::int,fenced FROM dispatcher_attempt_generations ORDER BY generation')).rows;
  assert.deepEqual(generations, [{ generation: 1, fenced: true }, { generation: 2, fenced: false }]);
  assert.equal((await f.store.attempt('org', f.admitted.attemptId)).usage[0].charges[0].amount, 310_000);
  const replay = await f.approve();
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  await assert.rejects(f.approve({ ...f.approval, reason: 'changed' }), { code: 'idempotency_conflict' });
});

test('proved reflection adjusts replacement hold once; competing approvals yield one generation', async t => {
  const f = await pausedFixture(t);
  await f.change(1, a => { a.windowLedgers[0].reflection = [{ attemptId: f.admitted.attemptId, amount: 100_000 }]; });
  const lease = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  lease.holds[0].amount = 250_000;
  lease.reflected[JSON.stringify(['account', 'daily', 'usdMicros'])] = 100_000;
  await f.pool.query('UPDATE dispatcher_leases SET row=$1', [lease]);
  const results = await Promise.allSettled([f.approve(), f.approve({ ...f.approval, idempotencyKey: 'racer' })]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'ask_stale');
  assert.equal(results.find(r => r.status === 'fulfilled').value.body.unreflectedHolds[0].amount, 550_000);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_outbox WHERE command='resume'")).rows[0].n, 1);
});

test('late spend evidence, incomplete vectors and insufficient balance leave all E/H unchanged', async t => {
  const f = await pausedFixture(t);
  await assert.rejects(f.approve({ ...f.approval, newEstimates: [] }), { code: 'schema_invalid' });
  await f.change(1, a => { a.windowLedgers[0].availableBeforeReserve = 500_000; });
  await assert.rejects(f.approve(), { code: 'budget_deferred' });
  assert.equal((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.charges[0].maxLiability, 350_000);
  const correction = { ...f.event, id: 'usage2', replacesEventId: 'usage1', requestSequence: 2,
    charges: [{ ...f.event.charges[0], amount: 320_000, confidence: 'billed', eventIds: ['usage2'] }] };
  await f.executor.usage('org', f.admitted.attemptId, correction, f.actor);
  await assert.rejects(f.approve(), { code: 'ask_stale' });
});

test('explicit stop and expiry never mint a resume or forget known spend', async t => {
  const f = await pausedFixture(t);
  const stopped = await f.approve({ ...f.approval, action: 'stop', newEstimates: [] });
  assert.equal(stopped.body.state, 'cancelled');
  assert.equal(stopped.body.unreflectedHolds[0].amount, 310_000);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_outbox WHERE command='resume'")).rows[0].n, 0);
  const expired = await pausedFixture(t);
  expired.setNow(NOW + 1800_001);
  assert.equal(await expired.finance.expireAsks('org'), 1);
  await assert.rejects(expired.approve(), { code: 'ask_expired' });
  assert.equal((await expired.store.attempt('org', expired.admitted.attemptId)).state, 'cancelled');
  assert.equal((await expired.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds[0].amount, 310_000);
});

test('top-up checks every window before replacing any hold or generation', async t => {
  const f = await pausedFixture(t, { windowCount: 2 });
  await assert.rejects(f.approve({ ...f.approval, newEstimates: f.approval.newEstimates.slice(0, 1) }), { status: 422 });
  await f.change(1, a => { a.windowLedgers[1].availableBeforeReserve = 600_000; });
  await assert.rejects(f.approve(), { code: 'budget_deferred' });
  assert.deepEqual((await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row.holds.map(h => h.amount), [350_000, 350_000]);
  await f.change(1, a => { a.windowLedgers[1].availableBeforeReserve = 1_000_000; });
  const approved = await f.approve();
  assert.deepEqual(approved.body.unreflectedHolds.map(h => h.amount), [650_000, 650_000]);
  assert.equal(approved.body.generation, 2);
});

test('actual crew resume seeds cumulative spend and cannot renew the old token allowance', async t => {
  const f = await executionFixture(t, { estimate: 200_000, bound: 50_000, maxCalls: 20 });
  await f.executor.runOnce('org', 'launch');
  const before = await f.store.attempt('org', f.admitted.attemptId);
  for (let index = 0; index < 7; index++) {
    const amount = index < 6 ? 50_000 : 10_000;
    await f.adapter.forward({ launchToken: before.launchToken, generation: 1, requestId: `request-${index}`,
      accountId: 'account', windowId: 'daily', estimateMicros: amount, maxLiabilityMicros: 50_000, payload: null });
    await f.executor.usage('org', before.id, { id: `receipt-${index}`, attemptId: before.id, generation: 1,
      accountId: 'account', requestId: `request-${index}`, segmentId: null, replacesEventId: null,
      measurement: 'cumulative', requestSequence: 1, source: 'provider', occurredAtMs: NOW, receivedAtMs: NOW,
      model: 'model', tokensByCategory: {}, priceVersion: 'price', rawCurrency: 'USD',
      rawAmountDecimal: String(amount / 1_000_000), conversionQuoteId: null,
      charges: [{ accountId: 'account', windowId: 'daily', unit: 'usdMicros', amount, confidence: 'billed', eventIds: [`receipt-${index}`] }] }, f.actor);
  }
  await f.executor.runOnce('org', 'stop');
  const ask = (await f.pool.query('SELECT row FROM dispatcher_budget_asks')).rows[0].row;
  const finance = createFinancialOperations({ store: f.store, readAuthority: f.readAuthority, clock: f.clock });
  const approved = await finance.topUp('org', before.id, ask.id, { schemaVersion: 1, idempotencyKey: 'resume-real',
    action: 'approve', expectedLeaseRevision: ask.leaseRevision, expectedGeneration: 1, expectedAccountBindingRevision: 'r1',
    expectedPolicyVersion: 'p1', spendEvidenceHash: ask.spendEvidenceHash, reason: 'finish verification',
    newEstimates: [{ accountId: 'account', windowId: 'daily', unit: 'usdMicros', totalEstimate: 400_000 }] }, { pubkey: 'owner' });
  assert.equal(approved.status, 202);
  await f.executor.runOnce('org', 'resume');
  const after = await f.store.attempt('org', before.id);
  assert.equal(after.state, 'running');
  const observed = await f.adapter.observe({ launchToken: after.launchToken, generation: 2 });
  assert.equal(observed.spentMicros, 310_000);
  assert.equal(observed.calls, 7);
  assert.equal(f.supervisor.launches(), 2);
  await assert.rejects(f.adapter.forward({ launchToken: before.launchToken, generation: 1, requestId: 'old',
    accountId: 'account', windowId: 'daily', estimateMicros: 1, maxLiabilityMicros: 1, payload: null }), { code: 'attempt_conflict' });
  for (let index = 0; index < 6; index++) await f.adapter.forward({ launchToken: after.launchToken, generation: 2,
    requestId: `resumed-${index}`, accountId: 'account', windowId: 'daily', estimateMicros: 50_000, maxLiabilityMicros: 50_000, payload: null });
  const exhausted = await f.adapter.observe({ launchToken: after.launchToken, generation: 2 });
  assert.equal(exhausted.spentMicros, 610_000);
  assert.equal(exhausted.calls, 13);
  assert.equal(exhausted.state, 'exited');
  await assert.rejects(f.adapter.forward({ launchToken: after.launchToken, generation: 2, requestId: 'beyond-cumulative',
    accountId: 'account', windowId: 'daily', estimateMicros: 50_000, maxLiabilityMicros: 50_000, payload: null }), { code: 'attempt_conflict' });
});
