// #14671 (B1): dispatcher accounts — account binding, window observations, the shared protected
// reserve, the admission inequality, watermark-less epochs, daily reset and bounded escrow
// (docs/TDD-dispatcher.md §5; drills D3-D5, D17 in their pure core).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { accountId, bindAccounts, observationFreshness, protectedReserve, activeOverride,
  escrowDebits, windowAdmission, admitCharges, epochUsage, epochAvailability, canReanchor,
  dailyWindow, zoneChangeKeepsAllowance, applyRollover, boundaryHolds } from '../../lib/dispatcher/accounts.mjs';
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
      { provider: 'deepseek', subject: 'subj-1', machine: 'netcup', bindingRevision: 'r1' },
      { provider: 'deepseek', subject: 'subj-1', machine: 'mac', bindingRevision: 'r1' },
    ] });
  assert.equal(accounts.length, 1);
  assert.deepEqual(accounts[0].machines.sort(), ['mac', 'netcup']);
  assert.equal(accounts[0].status, 'verified');
});

test('different provider accounts never merge by provider name; ambiguous stays unmapped (D5)', () => {
  const { accounts, unmapped } = bindAccounts({ org: 'org',
    bindings: [
      { provider: 'openrouter', subject: 'or-1', machine: 'netcup', bindingRevision: 'r1' },
      { provider: 'openrouter', subject: 'or-2', machine: 'netcup', bindingRevision: 'r1' },
      { provider: 'kimi', subject: '', machine: 'netcup', bindingRevision: 'r1' },
      { provider: '', subject: 'x', machine: 'netcup', bindingRevision: 'r1' },
    ] });
  assert.equal(accounts.length, 2);
  assert.notEqual(accounts[0].id, accounts[1].id);
  assert.equal(accounts.every((a) => a.provider === 'openrouter'), true);
  assert.equal(unmapped.length, 2);
  assert.equal(unmapped.every((a) => a.status === 'unmapped' && a.windows.length === 0), true);
});

test('orchestrators register per account and count once each (D5)', () => {
  const { accounts } = bindAccounts({ org: 'org',
    bindings: [{ provider: 'zai', subject: 'glm-1', machine: 'netcup', bindingRevision: 'r1' }],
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
