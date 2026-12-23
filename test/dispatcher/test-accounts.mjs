// #14671 (B1): dispatcher accounts — account binding, window observations, the shared protected
// reserve, the admission inequality, watermark-less epochs, daily reset and bounded escrow
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createPrivateKey, sign as cryptoSign, createHash } from 'node:crypto';
import { resolveSeatAccount, providerSubject, readProviderIdentity, runnerAccountIdentity, accountId, bindAccounts, observationFreshness, protectedReserve, activeOverride,
  escrowDebits, windowAdmission, admitCharges, epochUsage, epochAvailability, canReanchor,
  dailyWindow, zoneChangeKeepsAllowance, applyRollover, boundaryHolds,
  evidenceString, validateBindingRepairEvidence, EVIDENCE_FRESH_MS } from '../../lib/dispatcher/accounts.mjs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { routeAdmin } from '../../hub/routes/admin.mjs';
import { fetchBalances, snapshotPayload } from '../../lib/balances.mjs';
import { DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';

const POLICY = DEFAULT_POLICY;
const nowMs = 1796300000000;

const observation = (value, overrides = {}) => ({ value, observedAtMs: nowMs - 1000,
  receivedAtMs: nowMs - 500, source: 'fixture', status: value === null ? 'unknown' : 'ok',
  reason: null, sourceRevision: 'r1', ...overrides });

const quotaWindow = (overrides = {}) => ({ id: 'w-5h', accountId: 'account-1', kind: 'quota',
  unit: 'quotaMillionths', startsAtMs: nowMs - 3600e3, resetsAtMs: nowMs + 14400e3,
  capacity: 1_000_000, remaining: observation(400_000), accountedThroughEvent: null,
  reserve: 150_000, heldLiability: 0, dailyTimeZone: null, ...overrides });

const prepaidWindow = (overrides = {}) => ({ id: 'w-daily', accountId: 'account-1', kind: 'prepaid',
  unit: 'usdMicros', startsAtMs: null, resetsAtMs: null, capacity: POLICY.dailyLimits.deepseek.usdMicros,
  remaining: observation(1_500_000), accountedThroughEvent: null, reserve: 300_000,
  heldLiability: 0, dailyTimeZone: 'UTC', ...overrides });

const account = (overrides = {}) => ({ id: 'account-1', provider: 'deepseek',
  bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [prepaidWindow()], ...overrides });

test('account IDs are opaque, stable, and never leak the subject (D4)', () => {
  const id = accountId({ org: 'org', provider: 'deepseek', subject: 'sk-subject-1' });
  assert.equal(id, accountId({ org: 'org', provider: 'deepseek', subject: 'sk-subject-1' }));
  assert.notEqual(id, accountId({ org: 'org', provider: 'deepseek', subject: 'sk-subject-2' }));
  assert.notEqual(id, accountId({ org: 'other', provider: 'deepseek', subject: 'sk-subject-1' }));
  assert.match(id, /^a-[0-9a-f]{24}$/);
  assert.ok(!id.includes('sk-subject-1'));
});

test('two machine logins sharing one account do not double the allowance (D4)', () => {
  const { accounts } = bindAccounts({ org: 'org',
    bindings: [
      { provider: 'deepseek', subject: 'subj-1', machine: 'remotehost', bindingRevision: 'r1' },
      { provider: 'deepseek', subject: 'subj-1', machine: 'mac', bindingRevision: 'r1' },
    ] });
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].machines.sort(), ['mac', 'remotehost']);
  assert.equal(accounts[0].status, 'verified');
});

test('different provider accounts never merge by provider name; ambiguous stays unmapped (D5)', () => {
  const { accounts, unmapped } = bindAccounts({ org: 'org',
    bindings: [
      { provider: 'openrouter', subject: 'or-1', machine: 'remotehost', bindingRevision: 'r1' },
      { provider: 'openrouter', subject: 'or-2', machine: 'remotehost', bindingRevision: 'r1' },
      { provider: 'kimi', subject: '', machine: 'remotehost', bindingRevision: 'r1' },
      { provider: '', subject: 'x', machine: 'remotehost', bindingRevision: 'r1' },
    ] });
  assert.equal(accounts.length, 2);
  assert.notEqual(accounts[0].id, accounts[1].id);
  assert.equal(accounts.every((a) => a.provider === 'openrouter'), true);
  assert.equal(unmapped.length, 2);
  assert.equal(unmapped.every((a) => a.status === 'unmapped' && a.windows.length === 0), true);
});

test('orchestrators register per account and count once each (D5)', () => {
  const { accounts } = bindAccounts({ org: 'org',
    bindings: [{ provider: 'zai', subject: 'glm-1', machine: 'remotehost', bindingRevision: 'r1' }],
    orchestrators: [{ accountId: accountId({ org: 'org', provider: 'zai', subject: 'glm-1' }) },
      { accountId: accountId({ org: 'org', provider: 'zai', subject: 'glm-1' }) }] });
  assert.equal(accounts[0].orchestratorCount, 2);
});

test('observation freshness: null stays unknown, never zero; age defers stale', () => {
  assert.equal(observationFreshness(observation(null), { nowMs, ttlMs: 300_000 }).fresh, false);
  assert.equal(observationFreshness(observation(null), { nowMs, ttlMs: 300_000 }).status, 'unknown');
  assert.equal(observationFreshness(observation(0), { nowMs, ttlMs: 300_000 }).fresh, true);
  assert.equal(observationFreshness(observation(5, { observedAtMs: nowMs - 400_000 }), { nowMs, ttlMs: 300_000 }).status, 'stale');
  assert.equal(observationFreshness(observation(5, { status: 'error' }), { nowMs, ttlMs: 300_000 }).status, 'error');
});

test('reserve: several orchestrators share ONE reserve, never one each (D5)', () => {
  const shared = protectedReserve({ window: quotaWindow(), policy: POLICY, orchestratorCount: 3 });
  const single = protectedReserve({ window: quotaWindow(), policy: POLICY, orchestratorCount: 1 });
  assert.equal(shared, 150_000);
  assert.equal(shared, single);
  assert.equal(protectedReserve({ window: quotaWindow(), policy: POLICY, orchestratorCount: 0 }), 0);
});

test('prepaid reserve is max(15% of the daily limit, $0.25), capped by allowance and cash (D5)', () => {
  const window = prepaidWindow({ capacity: 1_000_000, remaining: observation(900_000) });
  assert.equal(protectedReserve({ window, policy: POLICY, orchestratorCount: 1 }), 250_000);
  const twoDollar = prepaidWindow({ capacity: POLICY.dailyLimits.deepseek.usdMicros });
  assert.equal(protectedReserve({ window: twoDollar, policy: POLICY, orchestratorCount: 1 }), 300_000);
  const lowCash = prepaidWindow({ capacity: 1_000_000, remaining: observation(100_000) });
  assert.equal(protectedReserve({ window: lowCash, policy: POLICY, orchestratorCount: 1 }), 100_000);
  assert.equal(protectedReserve({ window: quotaWindow({ capacity: null }), policy: POLICY, orchestratorCount: 1 }), null);
});

test('admission: fresh remaining - reserve - liability >= max liability, clamped at zero (D3)', () => {
  const result = windowAdmission({ window: prepaidWindow({ remaining: observation(1_000_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 500_000 });
  assert.deepEqual(result, { admit: true, available: 700_000, reserve: 300_000, override: null, reasons: [] });
  const denied = windowAdmission({ window: prepaidWindow({ remaining: observation(600_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 500_000 });
  assert.equal(denied.admit, false);
  assert.equal(denied.available, 300_000);
  assert.equal(denied.reasons.includes('insufficient'), true);
  const negative = windowAdmission({ window: prepaidWindow({ remaining: observation(100_000),
    heldLiability: 400_000 }), account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 50_000 });
  assert.equal(negative.available, 0);
});

test('orchestrator admissions draw the protected portion; ordinary crew cannot (D5)', () => {
  const window = prepaidWindow({ remaining: observation(400_000) });
  const crew = windowAdmission({ window, account: account({ orchestratorCount: 1 }),
    policy: POLICY, nowMs, maxLiability: 250_000 });
  assert.equal(crew.admit, false);
  const orchestrator = windowAdmission({ window, account: account({ orchestratorCount: 1 }),
    policy: POLICY, nowMs, orchestrator: true, maxLiability: 250_000 });
  assert.equal(orchestrator.admit, true);
  assert.equal(orchestrator.available, 400_000);
  const crewNoOrchestrator = windowAdmission({ window, account: account({ orchestratorCount: 0 }),
    policy: POLICY, nowMs, maxLiability: 250_000 });
  assert.equal(crewNoOrchestrator.admit, true);
});

test('defer reasons distinguish the failing window and source (D4)', () => {
  const base = { policy: POLICY, nowMs };
  assert.deepEqual(windowAdmission({ ...base, window: prepaidWindow(), account: account({ status: 'unmapped' }),
    maxLiability: 1 }).reasons, ['account_unmapped']);
  assert.deepEqual(windowAdmission({ ...base, window: prepaidWindow({ remaining: observation(5, { observedAtMs: nowMs - 400_000 }) }),
    account: account(), maxLiability: 1 }).reasons, ['balance_stale']);
  assert.deepEqual(windowAdmission({ ...base, window: quotaWindow({ resetsAtMs: null, remaining: observation(5) }),
    account: account(), maxLiability: 1 }).reasons, ['reset_missing']);
  assert.deepEqual(windowAdmission({ ...base, window: prepaidWindow(), account: account(), maxLiability: null }).reasons, ['price_unknown']);
  assert.deepEqual(windowAdmission({ ...base, window: quotaWindow({ capacity: null, remaining: observation(5) }),
    account: account({ orchestratorCount: 1 }), maxLiability: 1 }).reasons, ['reserve_unknown']);
});

test('multi-window admission is all-or-nothing and same-window charges sum (D3)', () => {
  const windows = [quotaWindow({ id: 'w-5h', remaining: observation(50_000) }),
    quotaWindow({ id: 'w-7d', remaining: observation(900_000) })];
  const withBoth = account({ windows });
  const denied = admitCharges({ accounts: [withBoth], policy: POLICY, nowMs, charges: [
    { accountId: 'account-1', windowId: 'w-5h', unit: 'quotaMillionths', estimate: 50_000, maxLiability: 100_000 },
    { accountId: 'account-1', windowId: 'w-7d', unit: 'quotaMillionths', estimate: 50_000, maxLiability: 100_000 }] });
  assert.equal(denied.admit, false);
  assert.equal(denied.results.find((r) => r.windowId === 'w-5h').admit, false);
  assert.equal(denied.results.find((r) => r.windowId === 'w-7d').admit, true);
  const doubleBooked = admitCharges({ accounts: [account({ windows: [
    quotaWindow({ id: 'w-5h', remaining: observation(50_000) }),
    quotaWindow({ id: 'w-7d', remaining: observation(600_000) })] })], policy: POLICY, nowMs, charges: [
    { accountId: 'account-1', windowId: 'w-7d', unit: 'quotaMillionths', estimate: 300_000, maxLiability: 350_000 },
    { accountId: 'account-1', windowId: 'w-7d', unit: 'quotaMillionths', estimate: 300_000, maxLiability: 350_000 }] });
  assert.equal(doubleBooked.admit, false);
  assert.equal(doubleBooked.results[0].maxLiability, 700_000);
  const unitMix = admitCharges({ accounts: [account({ windows })], policy: POLICY, nowMs, charges: [
    { accountId: 'account-1', windowId: 'w-7d', unit: 'usdMicros', estimate: 1, maxLiability: 1 }] });
  assert.equal(unitMix.admit, false);
  assert.equal(unitMix.reasons.includes('unit_mismatch'), true);
});

test('a bounded approved escrow override debits exactly one pool (D4)', () => {
  const overrides = [
    { id: 'o-1', accountId: 'account-1', windowId: 'w-daily', escrowPoolId: 'pool-shared',
      amount: 200_000, unit: 'usdMicros', expiresAtMs: nowMs + 3600e3, approvalId: 'appr-1', reason: 'repair' },
    { id: 'o-2', accountId: 'account-1', windowId: 'w-daily', escrowPoolId: 'pool-other',
      amount: 500_000, unit: 'usdMicros', expiresAtMs: nowMs + 7200e3, approvalId: 'appr-2', reason: 'newer' },
    { id: 'o-3', accountId: 'account-1', windowId: 'w-daily', escrowPoolId: 'pool-expired',
      amount: 900_000, unit: 'usdMicros', expiresAtMs: nowMs - 1000, approvalId: 'appr-3', reason: 'expired' },
  ];
  const active = activeOverride({ overrides, accountId: 'account-1', windowId: 'w-daily', nowMs });
  assert.equal(active.id, 'o-2');
  const crewBlocked = windowAdmission({ window: prepaidWindow({ remaining: observation(100_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 50_000 });
  assert.equal(crewBlocked.admit, false);
  assert.equal(crewBlocked.available, 0);
  const boosted = windowAdmission({ window: prepaidWindow({ remaining: observation(100_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 300_000, overrides });
  assert.equal(boosted.admit, true);
  assert.equal(boosted.override.amount, 500_000);
  const bounded = windowAdmission({ window: prepaidWindow({ remaining: observation(100_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, maxLiability: 600_000, overrides });
  assert.equal(bounded.admit, false);
  const orchestratorBoost = windowAdmission({ window: prepaidWindow({ remaining: observation(100_000) }),
    account: account({ orchestratorCount: 1 }), policy: POLICY, nowMs, orchestrator: true, maxLiability: 600_000, overrides });
  assert.equal(orchestratorBoost.admit, true);
  assert.deepEqual(escrowDebits({ overrides: [overrides[0], overrides[1]], nowMs }),
    [{ escrowPoolId: 'pool-other', amount: 500_000 }, { escrowPoolId: 'pool-shared', amount: 200_000 }]);
});

test('epoch: U counts each request once — settled charge, else max(usage, bound) (D17)', () => {
  const requests = [
    { settled: true, accountedCharge: 100 },
    { settled: false, knownUsage: 50, upperBound: 80 },
    { settled: false, knownUsage: 90, upperBound: 80 },
  ];
  const { usage, unresolvedUpperBounds, reconciled } = epochUsage(requests);
  assert.equal(usage, 100 + 80 + 90);
  assert.equal(unresolvedUpperBounds, 160);
  assert.equal(reconciled, false);
  assert.equal(epochUsage([{ settled: false, knownUsage: 10, upperBound: 30 }]).usage, 30);
});

test('epoch availability: min(R0 - U, latest - bounds), clamped, R0 never replenished', () => {
  const requests = [{ settled: false, knownUsage: 100, upperBound: 150 }];
  assert.equal(epochAvailability({ anchorRemaining: 1000, requests, latestRemaining: 900 }).available, 750);
  assert.equal(epochAvailability({ anchorRemaining: 1000, requests, latestRemaining: 1200 }).available, 850);
  assert.equal(epochAvailability({ anchorRemaining: 100, requests, latestRemaining: null }).available, 0);
  assert.equal(epochAvailability({ anchorRemaining: null, requests, latestRemaining: 900 }).available, 750);
  const higher = epochAvailability({ anchorRemaining: 1000, requests, latestRemaining: 5000 });
  assert.ok(higher.available <= 850);
});

test('reanchoring demands settled requests plus covering observation, or a proved reset (D17)', () => {
  const requests = [{ settled: true, accountedCharge: 100 }];
  assert.equal(canReanchor({ requests, observation: observation(50) }).reanchor, true);
  assert.equal(canReanchor({ requests, observation: observation(50, { observedAtMs: null }) }).reanchor, false);
  assert.equal(canReanchor({ requests: [{ settled: false, knownUsage: 1, upperBound: 2 }], observation: observation(50) }).reason,
    'requests_unreconciled');
  assert.equal(canReanchor({ requests, observation: null, resetProof: { proved: true, oldLiabilitiesCarried: true } }).reanchor, true);
  assert.equal(canReanchor({ requests, observation: null, resetProof: { proved: true } }).reanchor, false);
});

test('daily windows are UTC calendar days; a zone change cannot mint a second allowance', () => {
  const morning = dailyWindow({ nowMs: 1796243200000, timeZone: 'UTC' });
  assert.equal(morning.id, 'daily:UTC:2026-12-02');
  assert.equal(morning.resetsAtMs, 1796256000000);
  const lateNight = dailyWindow({ nowMs: 1796256000000 + 1000, timeZone: 'UTC' });
  assert.equal(lateNight.id, 'daily:UTC:2026-12-03');
  const tokyo = dailyWindow({ nowMs: 1796243200000, timeZone: 'Asia/Tokyo' });
  assert.equal(tokyo.id, 'daily:Asia/Tokyo:2026-12-03');
  assert.equal(zoneChangeKeepsAllowance({ window: morning, newTimeZone: 'Europe/Berlin', nowMs: 1796243200000 }), true);
  assert.equal(zoneChangeKeepsAllowance({ window: morning, newTimeZone: 'UTC', nowMs: 1796243200000 }), true);
  assert.equal(zoneChangeKeepsAllowance({ window: morning, newTimeZone: 'Asia/Tokyo', nowMs: 1796243200000 }), true);
  assert.equal(zoneChangeKeepsAllowance({ window: { ...morning, resetsAtMs: 1796256000000 - 1 },
    newTimeZone: 'UTC', nowMs: 1796256000000 }), false);
});

test('rollover never clears old leases: a reset cannot launder unresolved work (D17)', () => {
  const window = prepaidWindow({ heldLiability: 400_000, remaining: observation(0) });
  const rolled = applyRollover({ window, freshRemaining: observation(2_000_000),
    capacity: POLICY.dailyLimits.deepseek.usdMicros, resetsAtMs: nowMs + 86400e3, nowMs });
  assert.equal(rolled.heldLiability, 400_000);
  assert.equal(rolled.accountedThroughEvent, null);
  const recheck = windowAdmission({ window: rolled, account: account(), policy: POLICY, nowMs, maxLiability: 1_900_000 });
  assert.equal(recheck.admit, false);
  assert.equal(recheck.available, 1_600_000);
});

test('boundary holds: crossing work holds the next day too; unknown time holds both (D17)', () => {
  const midnight = 1796256000000;
  const before = boundaryHolds({ occurredAtMs: midnight - 1000, nowMs: midnight + 1000, unresolvedCharge: 250_000 });
  assert.equal(before.occurrence, 'known');
  assert.deepEqual(before.holds.map((h) => h.windowId), ['daily:UTC:2026-12-02', 'daily:UTC:2026-12-03']);
  assert.ok(before.holds.every((h) => h.amount === 250_000));
  const unknown = boundaryHolds({ occurredAtMs: null, nowMs: midnight + 1000, unresolvedCharge: 250_000 });
  assert.equal(unknown.occurrence, 'unknown');
  assert.equal(unknown.holds.length, 2);
  const within = boundaryHolds({ occurredAtMs: midnight + 2000, nowMs: midnight + 3000, unresolvedCharge: 250_000 });
  assert.deepEqual(within.holds.map((h) => h.windowId), ['daily:UTC:2026-12-03']);
});

// ---- binding-repair evidence (§5.6, D10) — real Ed25519 collector keys, identity.mjs format ----

const b64u = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const collectorKey = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const pj = publicKey.export({ format: 'jwk' });
  const sj = privateKey.export({ format: 'jwk' });
  return { pubkey: Buffer.from(pj.x, 'base64url').toString('hex'), privkey: Buffer.from(sj.d, 'base64url').toString('hex') };
};
const privKeyObject = (key) => createPrivateKey({
  key: { kty: 'OKP', crv: 'Ed25519', d: b64u(Buffer.from(key.privkey, 'hex')), x: b64u(Buffer.from(key.pubkey, 'hex')) },
  format: 'jwk' });

const bindingNowMs = nowMs + 60_000;
const canonicalAccount = { id: 'account-canonical', provider: 'deepseek', subject: 'billing-subj-1',
  bindingRevision: 'rb', status: 'verified' };
const oldAccount = { id: 'acct-old', provider: 'deepseek', subject: 'subj-old',
  bindingRevision: 'ra', status: 'verified' };
const repairSeat = { seatId: 'seat-codex8', accountId: 'acct-old', bindingRevision: 'binding-7',
  credentialFingerprint: 'fp-internal-1', credentialRevision: 'cr-7' };

const signEvidence = (evidence, key) => ({ ...evidence,
  signature: cryptoSign(null, Buffer.from(evidenceString(evidence), 'utf8'), privKeyObject(key)).toString('base64') });

const repairFixture = ({ key = collectorKey(), evidenceOverrides = {}, requestOverrides = {}, seatOverrides = {},
  accountRows = [canonicalAccount, oldAccount] } = {}) => {
  const evidence = signEvidence({
    id: 'identity-observation-18', collectorPubkey: key.pubkey, seatId: 'seat-codex8',
    machine: 'remotehost', provider: 'deepseek', billingSubject: 'billing-subj-1',
    toAccountId: 'account-canonical', credentialFingerprint: 'fp-internal-1',
    credentialRevision: 'cr-7', observedAtMs: bindingNowMs - 30_000, ...evidenceOverrides,
  }, key);
  const request = {
    schemaVersion: 1, idempotencyKey: 'repair-codex8-binding7', expectedBindingRevision: 'binding-7',
    expectedFromAccountId: 'acct-old', toAccountId: 'account-canonical', identityEvidenceId: 'identity-observation-18',
    expectedAffectedLeaseSetHash: 'sha256:leases-18', expectedPolicyVersion: 'p-3',
    outstandingLeaseAction: 'stop-settle-reacquire', reason: 'Seat login now resolves to the verified canonical billing subject',
    ...requestOverrides,
  };
  return { request, evidence, seat: { ...repairSeat, ...seatOverrides }, accounts: accountRows,
    policyVersion: 'p-3', activeLeaseSetHash: 'sha256:leases-18', nowMs: bindingNowMs };
};

test('valid signed collector evidence validates and returns the repair summary, never the fingerprint (§5.6)', () => {
  const args = repairFixture();
  const result = validateBindingRepairEvidence(args);
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.deepEqual(result.repair, {
    idempotencyKey: 'repair-codex8-binding7', seatId: 'seat-codex8', fromAccountId: 'acct-old',
    toAccountId: 'account-canonical', bindingRevision: 'binding-7',
    identityEvidenceId: 'identity-observation-18',
    evidenceHash: `sha256:${createHash('sha256').update(evidenceString(args.evidence)).digest('hex')}`,
    policyVersion: 'p-3', leaseSetHash: 'sha256:leases-18',
    outstandingLeaseAction: 'stop-settle-reacquire',
    reason: 'Seat login now resolves to the verified canonical billing subject',
  });
  assert.equal(result.collectorPubkey, args.evidence.collectorPubkey);
  const serialized = JSON.stringify(result);
  assert.ok(!serialized.includes('fp-internal-1'));
  assert.ok(!serialized.includes('credentialFingerprint'));
});

test('a wrong-key or tampered signature never validates (§5.6, D10)', () => {
  const base = repairFixture();
  const forged = { ...base, evidence: signEvidence(base.evidence, collectorKey()) }; // claims base's collector, signed by another key
  assert.equal(validateBindingRepairEvidence(forged).reasons[0], 'evidence_unverified');
  const tampered = { ...base, evidence: { ...base.evidence, provider: 'kimi' } }; // field changed after signing
  assert.equal(validateBindingRepairEvidence(tampered).reasons[0], 'evidence_unverified');
});

test('a human assertion without collector evidence can never validate (§5.6)', () => {
  const args = repairFixture();
  const result = validateBindingRepairEvidence({ ...args, evidence: null });
  assert.equal(result.ok, false);
  assert.equal(result.reasons[0], 'evidence_malformed');
  const noSignature = repairFixture();
  delete noSignature.evidence.signature;
  assert.equal(validateBindingRepairEvidence(noSignature).reasons[0], 'evidence_malformed');
});

test('evidence older than five minutes is stale; skew tolerance is minutes, not hours (§5.6)', () => {
  const stale = repairFixture({ evidenceOverrides: { observedAtMs: bindingNowMs - EVIDENCE_FRESH_MS - 1000 } });
  assert.equal(validateBindingRepairEvidence(stale).reasons[0], 'evidence_stale');
  const edge = repairFixture({ evidenceOverrides: { observedAtMs: bindingNowMs - EVIDENCE_FRESH_MS + 1000 } });
  assert.equal(validateBindingRepairEvidence(edge).ok, true);
  const future = repairFixture({ evidenceOverrides: { observedAtMs: bindingNowMs + 180_000 } });
  assert.equal(validateBindingRepairEvidence(future).reasons[0], 'evidence_stale');
});

test('evidence not bound to the seat\'s current credential fingerprint/revision is a conflict (§5.6)', () => {
  const rotated = repairFixture({ evidenceOverrides: { credentialRevision: 'cr-6' } });
  const result = validateBindingRepairEvidence(rotated);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'credential_changed');
  const otherSeat = repairFixture({ evidenceOverrides: { seatId: 'seat-claude3' } });
  assert.equal(validateBindingRepairEvidence(otherSeat).reasons[0], 'evidence_seat_mismatch');
  const otherEvidenceId = repairFixture({ requestOverrides: { identityEvidenceId: 'identity-observation-19' } });
  assert.equal(validateBindingRepairEvidence(otherEvidenceId).reasons[0], 'evidence_id_mismatch');
});

test('the target must already be a registered canonical account resolving to the observed subject (§5.6)', () => {
  const unregistered = repairFixture({ requestOverrides: { toAccountId: 'account-brand-new' } });
  assert.equal(validateBindingRepairEvidence(unregistered).reasons[0], 'target_not_registered');
  const unmapped = repairFixture({ accountRows: [{ ...canonicalAccount, status: 'unmapped' }, oldAccount] });
  assert.equal(validateBindingRepairEvidence(unmapped).reasons[0], 'target_not_canonical');
  const wrongSubject = repairFixture({ evidenceOverrides: { billingSubject: 'some-other-subject' } });
  assert.equal(validateBindingRepairEvidence(wrongSubject).reasons[0], 'evidence_subject_mismatch');
  const evidenceNamesAnotherTarget = repairFixture({ evidenceOverrides: { toAccountId: 'acct-old' } });
  assert.equal(validateBindingRepairEvidence(evidenceNamesAnotherTarget).reasons[0], 'evidence_target_mismatch');
  const unregisteredSource = repairFixture({ requestOverrides: { expectedFromAccountId: 'account-ghost' } });
  assert.equal(validateBindingRepairEvidence(unregisteredSource).reasons[0], 'source_not_registered');
});

test('two account rows claiming one provider subject conflict and implicate both pools (§5.6)', () => {
  const duplicate = repairFixture({ accountRows: [canonicalAccount, oldAccount,
    { id: 'account-dup', provider: 'deepseek', subject: 'billing-subj-1', bindingRevision: 'rc', status: 'verified' }] });
  const result = validateBindingRepairEvidence(duplicate);
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.code, 'account_subject_conflict');
  assert.deepEqual(result.implicatedAccountIds, ['account-canonical', 'account-dup']);
  assert.equal(result.seatId, 'seat-codex8');
});

test('stale expectations — binding, from-account, policy, lease-set — each conflict, null meaning unmapped (§5.6)', () => {
  const staleRevision = repairFixture({ requestOverrides: { expectedBindingRevision: 'binding-6' } });
  assert.equal(validateBindingRepairEvidence(staleRevision).code, 'binding_stale');
  const staleFrom = repairFixture({ requestOverrides: { expectedFromAccountId: 'account-canonical' } });
  assert.equal(validateBindingRepairEvidence(staleFrom).code, 'binding_from_mismatch');
  const wasUnmapped = repairFixture({ requestOverrides: { expectedFromAccountId: null },
    seatOverrides: { accountId: null } });
  const unmappedResult = validateBindingRepairEvidence(wasUnmapped);
  assert.equal(unmappedResult.ok, true);
  assert.equal(unmappedResult.repair.fromAccountId, null);
  const unmappedSeatMismatch = repairFixture({ requestOverrides: { expectedFromAccountId: null } });
  assert.equal(validateBindingRepairEvidence(unmappedSeatMismatch).code, 'binding_from_mismatch');
  const stalePolicy = repairFixture({ requestOverrides: { expectedPolicyVersion: 'p-2' } });
  assert.equal(validateBindingRepairEvidence(stalePolicy).code, 'policy_stale');
  const changedLeases = repairFixture({ requestOverrides: { expectedAffectedLeaseSetHash: 'sha256:leases-19' } });
  assert.equal(validateBindingRepairEvidence(changedLeases).code, 'lease_set_changed');
});

test('a malformed repair request or an unsupported lease disposition is rejected up front (§5.6)', () => {
  const missing = repairFixture({ requestOverrides: { idempotencyKey: '' } });
  assert.equal(validateBindingRepairEvidence(missing).reasons[0], 'request_malformed');
  const transfer = repairFixture({ requestOverrides: { outstandingLeaseAction: 'transfer-leases' } });
  assert.equal(validateBindingRepairEvidence(transfer).reasons[0], 'unsupported_lease_action');
  assert.equal(validateBindingRepairEvidence({}).reasons[0], 'request_malformed');
});

function identityFixture(t) {
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(output, { recursive: true });
  const home = mkdtempSync(join(output, 'account-login-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const put = (path, value) => {
    const file = join(home, path);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify(value));
  };
  return { home, put };
}

test('provider subject uses the agreed hash and rejects missing or email-only identities', () => {
  const subject = providerSubject({ provider: 'codex', loginId: 'account-1' });
  assert.equal(subject, `s-${createHash('sha256').update('codex\u0000account-1').digest('hex').slice(0, 32)}`);
  assert.notEqual(subject, providerSubject({ provider: 'claude', loginId: 'account-1' }));
  for (const loginId of [null, undefined, '', {}, ['account-1'], 'user@example.test']) {
    assert.equal(providerSubject({ provider: 'codex', loginId }), null);
  }
});

test('runner and balance collector emit the same opaque subject from one Codex login', async t => {
  const { home, put } = identityFixture(t);
  put('.codex/auth.json', { tokens: { account_id: 'account-fixture', access_token: 'secret-access',
    id_token: `x.${Buffer.from(JSON.stringify({ sub: 'user-fixture', email: 'private@example.test' })).toString('base64url')}.y` } });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => ({ ok: true, json: async () => ({ rate_limit: {
    primary_window: { used_percent: 15, limit_window_seconds: 18000 } } }) });
  const [balance] = await fetchBalances({}, { only: ['codex'], home });
  const runner = runnerAccountIdentity({ harness: 'codex', home, env: {} });
  assert.equal(balance.subject, runner.subject);
  assert.equal(balance.subject, providerSubject({ provider: 'codex', loginId: 'account-fixture' }));
  assert.equal(balance.subjectReason, null);
  assert.ok(!JSON.stringify(balance).includes(balance.subject));
  assert.equal(Object.hasOwn(JSON.parse(JSON.stringify(balance)), 'subject'), false);
  const pushed = snapshotPayload([balance], { machine: 'fixture', profile: {} });
  assert.equal(JSON.parse(JSON.stringify(pushed)).balances[0].subject, runner.subject);

  for (const secret of ['account-fixture', 'user-fixture', 'secret-access', 'private@example.test']) {
    assert.ok(!JSON.stringify({ balance, runner }).includes(secret));
  }
});

test('login readers keep missing and conflicting accounts unmapped', t => {
  const { home, put } = identityFixture(t);
  for (const provider of ['codex', 'claude', 'kimi', 'zai']) {
    assert.deepEqual(readProviderIdentity({ provider, home, env: {} }), {
      provider, subject: null, reason: `subject_unavailable:${provider}` });
  }
  put('.claude.json', { oauthAccount: { accountUuid: 'claude-user' } });
  assert.equal(readProviderIdentity({ provider: 'claude', home, env: {} }).subject,
    providerSubject({ provider: 'claude', loginId: 'claude-user' }));
  put('.claude/.credentials.json', { claudeAiOauth: { accountUuid: 'other-user' } });
  assert.equal(readProviderIdentity({ provider: 'claude', home, env: {} }).subject, null);
  put('.kimi-code/credentials/kimi-code.json', { access_token: 'secret', user_id: 'kimi-user' });
  assert.equal(runnerAccountIdentity({ harness: 'kimi', home, env: {} }).subject,
    providerSubject({ provider: 'kimi', loginId: 'kimi-user' }));
  put('.local/share/opencode/auth.json', { zai: { key: 'secret-key', userId: 'zai-user' } });
  const keyedSubject = providerSubject({ provider: 'zai', loginId: `key:${createHash('sha256').update('secret-key').digest('hex')}` });
  assert.equal(runnerAccountIdentity({ harness: 'glm', home, env: { ZAI_API_KEY: 'secret-key' } }).subject, keyedSubject);
  assert.notEqual(runnerAccountIdentity({ harness: 'glm', home, env: { ZAI_API_KEY: 'different-key' } }).subject, keyedSubject);
  put('.local/share/opencode/auth.json', { zai: { key: 'secret-key' } });
  assert.equal(runnerAccountIdentity({ harness: 'glm', home, env: {} }).subject, keyedSubject);
  put('.codex/auth.json', { tokens: { access_token: 'secret', id_token: `x.${Buffer.from(JSON.stringify({ sub: 'codex-user' })).toString('base64url')}.y` } });
  assert.equal(runnerAccountIdentity({ harness: 'codex', home, env: {} }).subject,
    providerSubject({ provider: 'codex', loginId: 'codex-user' }));
  writeFileSync(join(home, '.codex/auth.json'), 'broken');
  assert.equal(runnerAccountIdentity({ harness: 'codex', home, env: {} }).reason, 'subject_unavailable:codex');
});

test('seat account matching requires one verified subject and never guesses by provider', () => {
  const identity = { provider: 'codex', subject: providerSubject({ provider: 'codex', loginId: 'fixture' }) };
  const account = { ...identity, id: 'a-fixture', status: 'verified' };
  assert.deepEqual(resolveSeatAccount({ identity, accounts: [account] }), { accountId: 'a-fixture', reason: null });
  assert.deepEqual(resolveSeatAccount({ identity, accounts: [account, { ...account, id: 'a-other' }] }),
    { accountId: null, reason: 'subject_ambiguous:codex' });
  assert.deepEqual(resolveSeatAccount({ identity: { provider: 'codex', subject: null }, accounts: [account] }),
    { accountId: null, reason: 'subject_unavailable:codex' });
  assert.deepEqual(resolveSeatAccount({ identity, accounts: [{ ...account, subject: 'other' }] }),
    { accountId: null, reason: 'subject_unmatched:codex' });
});

test('hook presence cannot clear runner-owned identity, but a runner lost login can', async () => {
  const state = { peers: { 'claude-3:fixture': { machine: 'workstation-a', llm: 'claude' } } };
  const subject = providerSubject({ provider: 'claude', loginId: 'fixture-user' });
  const register = async body => routeAdmin({ req: { method: 'POST' }, P: '/register', auth: {},
    ctx: { state, overseer: {}, body: async () => ({ session: 'claude-3:fixture', ...body }),
      crossProjectGuard: () => ({ ok: true }), canUseInboxSession: () => true, touch: () => {}, markDirty: () => {},
      json: () => {}, now: () => 1, PEER_TTL_MS: 1000 } });
  const runner = { persona: 'claude-3', agent: 'claude', llm: 'claude', machine: 'workstation-a' };
  await register({ ...runner, accountIdentity: { provider: 'claude', subject, loginId: 'private-user', token: 'private-token' } });
  assert.deepEqual(state.peers['claude-3:fixture'].accountIdentity, { provider: 'claude', subject, reason: null });
  await register({ machine: '', llm: '', accountIdentity: null });
  assert.equal(state.peers['claude-3:fixture'].machine, 'workstation-a');
  assert.equal(state.peers['claude-3:fixture'].llm, 'claude');
  assert.deepEqual(state.peers['claude-3:fixture'].accountIdentity, { provider: 'claude', subject, reason: null });
  await register({ ...runner, accountIdentity: { provider: 'claude', subject: [subject] } });
  assert.equal(state.peers['claude-3:fixture'].accountIdentity.subject, null);
  await register({ ...runner, accountIdentity: { provider: 'claude', subject: 'private-token' } });
  assert.deepEqual(state.peers['claude-3:fixture'].accountIdentity,
    { provider: 'claude', subject: null, reason: 'subject_unavailable:claude' });
  assert.ok(!JSON.stringify(state).includes('private'));
});

test('a login rotation during collection cannot label the old balance with the new subject', async t => {
  const { home, put } = identityFixture(t);
  put('.codex/auth.json', { tokens: { account_id: 'before', access_token: 'before-token' } });
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async () => {
    put('.codex/auth.json', { tokens: { account_id: 'after', access_token: 'after-token' } });
    return { ok: true, json: async () => ({ rate_limit: { primary_window: { used_percent: 15 } } }) };
  };
  const [balance] = await fetchBalances({}, { only: ['codex'], home });
  assert.equal(balance.subject, null);
  assert.equal(balance.subjectReason, 'subject_unavailable:codex');
});

test('Kimi OAuth identity wins over an API key; the key is only the no-OAuth fallback', t => {
  const { home, put } = identityFixture(t);
  const env = { KIMI_API_KEY: 'fixture-kimi-secret' };
  const keySubject = providerSubject({ provider: 'kimi',
    loginId: `key:${createHash('sha256').update(env.KIMI_API_KEY).digest('hex')}` });
  assert.equal(readProviderIdentity({ provider: 'kimi', home, env }).subject, keySubject);

  put('.kimi-code/credentials/kimi-code.json', { access_token: 'secret-access', user_id: 'kimi-oauth-user' });
  const identity = readProviderIdentity({ provider: 'kimi', home, env });
  assert.deepEqual(identity, { provider: 'kimi',
    subject: providerSubject({ provider: 'kimi', loginId: 'kimi-oauth-user' }), reason: null });
  assert.notEqual(identity.subject, keySubject);
  assert.ok(!JSON.stringify(identity).includes(env.KIMI_API_KEY));
  assert.ok(!JSON.stringify(identity).includes('kimi-oauth-user'));
});

test('Kimi JWT user_id and API-key fingerprint match runner and collector subjects', async t => {
  const { home, put } = identityFixture(t);
  mkdirSync(join(home, '.kimi-code'), { recursive: true });
  writeFileSync(join(home, '.kimi-code/config.toml'),
    '[providers.kimi]\ntype = "kimi"\nbase_url = "https://api.kimi.ai/coding/v1"\n');
  const jwt = `x.${Buffer.from(JSON.stringify({ user_id: 'kimi-jwt-user', sub: 'different-sub' })).toString('base64url')}.y`;
  put('.kimi-code/credentials/kimi-code.json', { access_token: jwt });
  assert.equal(runnerAccountIdentity({ harness: 'kimi', home, env: {} }).subject,
    providerSubject({ provider: 'kimi', loginId: 'kimi-jwt-user' }));
  const env = { ZAI_API_KEY: 'fixture-api-secret' };
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async url => ({ ok: true, text: async () => JSON.stringify({
    data: url.includes('/subscription/') ? [] : { limits: [{ type: 'TOKENS_LIMIT', percentage: 20 }] } }) });
  const [balance] = await fetchBalances(env, { only: ['zai'], home });
  const runner = runnerAccountIdentity({ harness: 'opencode', model: 'zai-coding-plan/glm', home, env });
  assert.equal(balance.subject, runner.subject);
  assert.equal(balance.subject, providerSubject({ provider: 'zai',
    loginId: `key:${createHash('sha256').update(env.ZAI_API_KEY).digest('hex')}` }));
  assert.ok(!JSON.stringify({ balance, runner }).includes(env.ZAI_API_KEY));
  assert.ok(!JSON.stringify({ balance, runner }).includes('key:'));
  globalThis.fetch = async () => ({ ok: true, text: async () => JSON.stringify({
    limits: [{ window: { duration: 300, timeUnit: 'minutes' }, detail: { remaining: 20, limit: 100 } }] }) });
  const [kimiBalance] = await fetchBalances({}, { only: ['kimi'], home });
  assert.equal(kimiBalance.subject, runnerAccountIdentity({ harness: 'kimi', home, env: {} }).subject);
  assert.equal(kimiBalance.remainingPct, 20);
  assert.ok(!JSON.stringify(kimiBalance).includes(jwt));

});

test('public balance JSON strips subjects while internal bridge input retains them', async (t) => {
  const { home, put } = identityFixture(t);
  const previousHome = process.env.HOME;
  const previousBusDir = process.env.AGENT_BUS_DIR;
  process.env.HOME = home;
  process.env.AGENT_BUS_DIR = join(home, '.agent-bus');
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousBusDir === undefined) delete process.env.AGENT_BUS_DIR;
    else process.env.AGENT_BUS_DIR = previousBusDir;
  });
  const subject = providerSubject({ provider: 'codex', loginId: 'private-account' });
  const state = { balances: { ts: 100, entries: [{ provider: 'codex', ok: true, subject,
    billingSubject: subject, kind: 'windows', windows: [] }] } };
  for (const providers of [{}, {
    zai: { tier: 'capped-sub', plan: 'fixture-zai' },
    deepseek: { tier: 'capped-sub', plan: 'fixture-deepseek' },
  }]) {
    put('.agent-bus/profile.json', { providers });
    let response;
    await routeAdmin({ req: { method: 'GET' }, P: '/balances', q: {}, auth: {},
      ctx: { state, overseer: {}, now: () => 100,
        json: (_res, _status, body) => { response = body; } } });
    assert.deepEqual(response.entries.map(entry => entry.provider).sort(),
      ['codex', ...Object.keys(providers)].sort());
    assert.ok(!JSON.stringify(response).includes(subject));
    assert.equal(state.balances.entries[0].subject, subject);
  }
});
