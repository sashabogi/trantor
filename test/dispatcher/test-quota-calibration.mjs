import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { calibrateQuotaRates } from '../../lib/dispatcher/quota-calibration.mjs';
import { buildEvidence } from '../../lib/dispatcher/evidence-bridge.mjs';
import { draftPolicy, draftPolicyFromStore } from '../../lib/dispatcher/policy-draft.mjs';
import { createPolicy, DEFAULT_POLICY, verifyPolicy } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { deriveCandidates, estimateCharges, plan } from '../../lib/dispatcher/planner.mjs';
import { CREW_ADAPTER_VERSION } from '../../lib/dispatcher/harness/contract.mjs';
import { balanceResetMs } from '../../lib/dispatcher/balance-time.mjs';

const synthetic = JSON.parse(readFileSync(new URL('./fixtures/synthetic-quota-observations.json', import.meta.url), 'utf8'));

const START = 1_796_400_000_000;
const STEP = 240_000;
const NOW = START + 5 * STEP;
const SUBJECT = `s-${'a'.repeat(32)}`;
const policyWith = (policy, changes = {}) => {
  const { hash: _hash, ...raw } = policy;
  return createPolicy({ ...raw, ...changes });
};
const snapshotWith = (snapshot, changes = {}) => {
  const { id: _id, hash: _hash, ...raw } = snapshot;
  return createSnapshot({ ...raw, ...changes });
};

function evidence(index, { subject = SUBJECT, persona = 'codex-8', project = 'trantor', used = 10 + index } = {}) {
  const ts = START + index * STEP;
  return buildEvidence({ orgId: 'org', nowMs: ts, balances: [{ machine: 'remotehost', ts, entries: [{
    provider: 'codex', subject, ok: true, kind: 'windows', windows: [
      { name: '5h', usedPct: used, resetsAt: START + 5 * 3600_000 },
      { name: '7d', usedPct: 20 + index / 5, resetsAt: START + 7 * 86400_000 },
    ],
  }] }], machines: [{ machine: 'remotehost', ts, cores: 8, cpuPct: 5, memUsed: 1_000_000,
    memTotal: 8_000_000_000, memPressurePct: 5, swapUsed: 0, swapTotal: 1_000_000,
    diskFree: 8_000_000_000, diskTotal: 16_000_000_000 }],
  seats: [{ session: `${persona}:${project}`, project, machine: 'remotehost', llm: 'codex',
    kind: 'agent', online: true, status: 'idle', lastSeen: ts, adapterVersion: CREW_ADAPTER_VERSION,
    accountIdentity: { provider: 'codex', subject }, lastTurn: { ts, effort: 'default' } }] });
}

const turn = (index, changes = {}) => ({ v: 1, id: `turn-${index}`, project: 'trantor', persona: 'codex-8',
  agent: 'codex', ts: START + index * STEP, card: 14792, turn: index, model: 'gpt-5.4',
  duration_ms: 120_000, outcome: 'completed', usage: { input: 80_000, output: 20_000, cacheRead: 6_000_000, cacheWrite: 10_000 }, ...changes });

function fixture() {
  const history = Array.from({ length: 6 }, (_, index) => evidence(index));
  const balanceHistory = history.flat().filter(row => row.kind === 'account').map(row => row.record);
  const seatHistory = history.flat().filter(row => row.kind === 'seat').map(row => row.record);
  return { accounts: [balanceHistory.at(-1)], balanceHistory, seatHistory,
    turns: Array.from({ length: 5 }, (_, index) => turn(index + 1)), nowMs: NOW };
}

const accountResult = input => calibrateQuotaRates(input).accounts[0];

test('real-shaped balance evidence yields per-window medians and the conservative account maximum', () => {
  const f = fixture();
  const result = accountResult(f);
  assert.equal(result.quotaMillionthsPerMTok, 100_000);
  assert.equal(result.selectedWindowId, 'quota:5h');
  assert.equal(result.rateSource, 'measured:5 intervals');
  assert.equal(result.rateAsOfMs, NOW);
  assert.equal(result.windows[1].quotaMillionthsPerMTok, 20_000);
  assert.equal(result.intervalsUsed, 10);
  assert.equal(result.windows[0].windowStartMs, START);
  assert.equal(result.reason, null);
  assert.deepEqual(result.excluded, {});
});

test('minimum interval count applies to every active window; no prior rate fills a gap', () => {
  const f = fixture();
  f.balanceHistory[0].windows = f.balanceHistory[0].windows.filter(row => row.id !== 'quota:7d');
  const result = accountResult(f);
  assert.equal(result.windows[0].quotaMillionthsPerMTok, 100_000);
  assert.equal(result.windows[1].intervalsUsed, 4);
  assert.equal(result.quotaMillionthsPerMTok, null);
  assert.equal(result.reason, 'insufficient_intervals:quota:7d');
  assert.equal(accountResult({ ...f, minimumIntervals: 4 }).quotaMillionthsPerMTok, 100_000);
  assert.equal(accountResult({ ...f, balanceHistory: [] }).reason, 'insufficient_intervals:quota:5h,quota:7d');
});

test('median resists an outlier and rounds an even rational median upward', () => {
  const f = fixture();
  f.turns[2].usage.input = 0;
  f.turns[2].usage.output = 1;
  assert.equal(accountResult(f).quotaMillionthsPerMTok, 100_000);
  f.balanceHistory = f.balanceHistory.slice(0, 3);
  f.turns[0].usage = { input: 3_000_000, output: 0 };
  f.turns[1].usage = { input: 6_000_000, output: 0 };
  assert.equal(accountResult({ ...f, minimumIntervals: 2 }).quotaMillionthsPerMTok, 2500);
  f.turns[1].usage.input = 7_000_000;
  assert.equal(accountResult({ ...f, minimumIntervals: 2 }).quotaMillionthsPerMTok, 2381);
});

for (const [name, change, reason] of [
  ['reset changed', window => { window.resetsAtMs += 1; }, 'reset'],
  ['reset at interval end', window => { window.resetsAtMs = START + STEP; }, 'reset'],
  ['reset unknown', window => { window.resetsAtMs = null; }, 'unknown_reset'],
  ['balance unknown', window => { window.remaining.value = null; }, 'unknown_balance'],
  ['balance error', window => { window.remaining.status = 'error'; }, 'unknown_balance'],
  ['balance increased', window => { window.remaining.value = 950_000; }, 'balance_increased'],
]) {
  test(`${name} excludes the affected interval with a named reason`, () => {
    const f = fixture();
    change(f.balanceHistory[1].windows[0]);
    const window = accountResult(f).windows[0];
    assert.ok(window.excluded[reason] >= 1);
    assert.equal(window.quotaMillionthsPerMTok, null);
  });
}

test('unknown, malformed and zero token usage never becomes a guessed denominator', () => {
  const f = fixture();
  delete f.turns[0].usage;
  f.turns[1].usage.input = -1;
  f.turns[2].usage = { input: 0, output: 0, cacheRead: 9_000_000 };
  f.turns.push(turn(1, { id: 'known-alongside-unknown' }));
  assert.deepEqual(accountResult(f).windows[0].excluded,
    { no_structured_usage: 1, invalid_structured_usage: 1, no_known_tokens: 1 });
});

test('duplicate observations and turns count once, future rows never contribute', () => {
  const f = fixture();
  f.balanceHistory.push(structuredClone(f.balanceHistory[2]), evidence(6).find(row => row.kind === 'account').record);
  f.turns.push(structuredClone(f.turns[0]), turn(6));
  const result = calibrateQuotaRates(f);
  assert.equal(result.accounts[0].windows[0].observationsRead, 6);
  assert.equal(result.accounts[0].windows[0].intervalsUsed, 5);
  assert.equal(result.accounts[0].quotaMillionthsPerMTok, 100_000);
  assert.deepEqual(result.turnExcluded, { duplicate_turn: 1, future_turn: 1 });
});

test('conflicting same-time balances poison both neighboring intervals regardless of input order', () => {
  const f = fixture();
  const conflict = structuredClone(f.balanceHistory[2]);
  conflict.windows[0].remaining.value -= 100;
  f.balanceHistory.push(conflict);
  const result = accountResult(f);
  assert.equal(result.windows[0].excluded.conflicting_observation, 2);
  assert.equal(result.windows[0].intervalsUsed, 3);
  assert.deepEqual(accountResult({ ...f, balanceHistory: [...f.balanceHistory].reverse() }), result);
});

test('completion-time bounds count the right endpoint once; failed turns still consume quota', () => {
  const f = fixture();
  f.turns.push(turn(0, { usage: { input: 99_000_000, output: 0 } }));
  f.turns[0].outcome = 'api-error';
  f.turns[0].exit = 1;
  assert.equal(accountResult(f).quotaMillionthsPerMTok, 100_000);
});

test('accounts include shared usage from other projects without mixing provider subjects', () => {
  const f = fixture();
  f.seatHistory.push({ ...f.seatHistory[0], id: 'codex-9:other', project: 'other' });
  for (let index = 1; index <= 5; index++) f.turns.push(turn(index, {
    id: `other-${index}`, project: 'other', persona: 'codex-9', attempt: { seat: 'codex-9:other' },
  }));
  const other = evidence(0, { subject: `s-${'b'.repeat(32)}`, persona: 'codex-10' });
  f.seatHistory.push(other.find(row => row.kind === 'seat').record);
  f.turns.push(turn(1, { id: 'different-account', persona: 'codex-10', usage: { input: 999_000_000, output: 0 } }));
  assert.equal(accountResult(f).quotaMillionthsPerMTok, 50_000);
});

test('seat history controls attribution; a current binding cannot fill missing past identity', () => {
  const f = fixture();
  const result = calibrateQuotaRates({ ...f, seatHistory: [f.seatHistory.at(-1)] });
  assert.equal(result.turnExcluded.before_seat_history, 4);
  assert.equal(result.accounts[0].windows[0].intervalsUsed, 1);
  const other = evidence(0, { subject: `s-${'b'.repeat(32)}` }).find(row => row.kind === 'seat').record;
  f.seatHistory = [other, f.seatHistory[3]];
  assert.equal(accountResult(f).windows[0].intervalsUsed, 3);
});

test('large token sums stay exact and zero consumption remains a measured zero', () => {
  const f = fixture();
  for (const row of f.turns) row.usage = { input: Number.MAX_SAFE_INTEGER, output: Number.MAX_SAFE_INTEGER };
  assert.equal(accountResult(f).quotaMillionthsPerMTok, 1);
  for (const row of f.balanceHistory) for (const window of row.windows) window.remaining.value = 900_000;
  assert.equal(accountResult(f).quotaMillionthsPerMTok, 0);
});

function draftFixture() {
  const f = fixture();
  const policy = policyWith(DEFAULT_POLICY, { version: 'calibration-base', priorMinimumSamples: 1,
    modeByProject: { trantor: 'shadow' }, machineLimits: { ...DEFAULT_POLICY.machineLimits, maxSeatsByMachine: { remotehost: 6 } } });
  const latest = evidence(5);
  const card = { project: 'trantor', card: 14792, revision: 1, kind: 'cli', difficulty: 'easy', subsystem: 'dispatcher',
    size: 's', deps: [], resources: [], needs: [], features: [], effectClass: 'read-only', artifactKind: 'report',
    drillSpecId: 'quota-drill', featureRegistryHash: 'registry', drill: 'Read measured quota rates', readySinceMs: START, pin: null };
  const snapshot = createSnapshot({ schemaVersion: 1, asOfMs: NOW, revision: 1, policyVersion: policy.version,
    plannerVersion: policy.plannerVersion, accounts: f.accounts, seats: [f.seatHistory.at(-1)],
    machines: latest.filter(row => row.kind === 'machine').map(row => ({ ...row.record, maxSeats: 6 })),
    models: latest.filter(row => row.kind === 'model').map(row => row.record), breakers: [], claims: [], fitness: [],
    projectScheduling: [{ project: 'trantor', priorityRevision: 1, sidebarIndex: 0, deadlineMs: null,
      readySinceMs: START, fairnessWaitSinceMs: START }], readyQueue: [card],
    schedulingCounters: { schedulingRevision: 1, admissions: 0, accounts: [] }, acceptedDependencies: [], degraded: [] });
  return { ...f, snapshot, policy, project: 'trantor', version: 'calibrated', createdBy: 'owner' };
}

test('draft wires measured provenance into subscription priors and unchanged planner charges every window', () => {
  const f = draftFixture();
  const result = draftPolicy(f);
  const prior = result.policy.qualityPriors[0];
  assert.equal(prior.rates.quotaMillionthsPerMTok, 100_000);
  assert.equal(prior.rateSource, 'measured:5 intervals');
  assert.equal(prior.rateAsOfMs, NOW);
  assert.equal(result.policy.quotaCalibrationMinimumIntervals, 5);
  assert.deepEqual(verifyPolicy(result.policy), result.policy);
  const snapshot = snapshotWith(f.snapshot, { policyVersion: result.policy.version });
  const candidate = deriveCandidates(snapshot, result.policy)[0];
  assert.deepEqual(estimateCharges(candidate, snapshot.readyQueue[0], snapshot, result.policy).map(row => row.estimate), [10_000, 10_000]);
  assert.equal(plan({ snapshot, policy: result.policy, cards: snapshot.readyQueue }).assignments[0].candidate.seatId, 'codex-8:trantor');
  const missing = draftPolicy({ ...f, balanceHistory: [] });
  assert.equal(missing.policy.qualityPriors[0].rates.quotaMillionthsPerMTok, null);
  const missingSnapshot = snapshotWith(f.snapshot, { policyVersion: missing.policy.version });
  assert.ok(plan({ snapshot: missingSnapshot, policy: missing.policy, cards: missingSnapshot.readyQueue })
    .assignments[0].excluded.some(row => row.reasons.includes('no_estimate')));
});

test('prepaid accounts retain their price-table rates and provenance', () => {
  const f = draftFixture();
  const measured = draftPolicy(f).policy.qualityPriors[0];
  f.policy = policyWith(f.policy, { qualityPriors: [{ ...measured,
    rates: { usdMicrosPerMTok: 234, quotaMillionthsPerMTok: null }, rateSource: 'price-table:v1', rateAsOfMs: START }] });
  const account = f.snapshot.accounts[0];
  f.snapshot = snapshotWith(f.snapshot, { accounts: [{ ...account, windows: [{ ...account.windows[0],
    id: 'prepaid:USD', kind: 'prepaid', unit: 'usdMicros', resetsAtMs: null }] }] });
  const prior = draftPolicy(f).policy.qualityPriors[0];
  assert.deepEqual(prior.rates, { usdMicrosPerMTok: 234, quotaMillionthsPerMTok: null });
  assert.equal(prior.rateSource, 'policy:calibration-base:price-table:v1');
  assert.equal(prior.rateAsOfMs, START);
});

test('named models get seat-scoped quota priors so different accounts cannot reuse a measured rate', () => {
  const f = draftFixture();
  const seat = f.snapshot.seats[0];
  const original = f.snapshot.accounts[0];
  const otherId = 'a-other-account';
  const other = { ...original, id: otherId, windows: original.windows.map(window => ({ ...window, accountId: otherId })) };
  f.snapshot = snapshotWith(f.snapshot, { accounts: [original, other], seats: [
    { ...seat, model: 'gpt-5.4' }, { ...seat, id: 'codex-9:trantor', accountId: otherId, model: 'gpt-5.4' },
  ] });
  f.turns = [...f.turns, turn(5, { id: 'second-seat', persona: 'codex-9' })];
  const result = draftPolicy(f);
  assert.equal(result.policy.qualityPriors.length, 2);
  assert.equal(result.policy.qualityPriors.find(row => row.seatId === seat.id).rates.quotaMillionthsPerMTok, 100_000);
  assert.equal(result.policy.qualityPriors.find(row => row.seatId === 'codex-9:trantor').rates.quotaMillionthsPerMTok, null);
});

test('policy minimum validates without changing existing policy hashes', () => {
  assert.equal(verifyPolicy(DEFAULT_POLICY).hash, DEFAULT_POLICY.hash);
  for (const value of [0, -1, 1.5, null]) assert.throws(() => policyWith(DEFAULT_POLICY, { quotaCalibrationMinimumIntervals: value }));
  const f = draftFixture();
  f.policy = policyWith(f.policy, { quotaCalibrationMinimumIntervals: 6 });
  assert.equal(draftPolicy(f).summary.quotaCalibration.accounts[0].quotaMillionthsPerMTok, null);
});

test('store draft reads organization-wide history but derives duration priors only for the requested project', async () => {
  const f = draftFixture();
  const queries = [];
  const other = turn(2, { id: 'other-project', project: 'other', persona: 'codex-9' });
  const seat = { ...f.seatHistory[0], id: 'codex-9:other', project: 'other' };
  const history = [...f.balanceHistory.map(row => ({ kind: 'account', row })),
    ...[...f.seatHistory, seat].map(row => ({ kind: 'seat', row }))];
  let authorized = false;
  const client = { query: async (sql, args) => {
    assert.equal(authorized, true);
    queries.push({ sql, args });
    if (sql.includes('FROM turns')) return { rows: [...f.turns, other].map(row => ({ row })) };
    if (sql.includes('FROM dispatcher_evidence')) return { rows: history };
    if (sql.includes('FROM tasks')) return { rows: [] };
    if (sql.includes('FROM dispatcher_acceptances')) return { rows: [] };
    throw new Error(`Unexpected query: ${sql}`);
  } };
  const result = await draftPolicyFromStore({ orgId: 'org', input: { project: 'trantor' }, actor: { pubkey: 'owner' },
    clock: () => NOW, requireRole: async () => { authorized = true; }, service: {
      store: { locked: async (org, fn) => { assert.equal(org, 'org'); return fn(client); } },
      readAdvice: async () => ({ policy: f.policy, snapshot: f.snapshot }),
    } });
  assert.equal(result.summary.rowsRead, 5);
  assert.equal(result.policy.qualityPriors[0].sampleCount, 5);
  assert.deepEqual(queries.find(row => row.sql.includes('FROM turns')).args, ['org']);
  assert.match(queries.find(row => row.sql.includes('FROM dispatcher_evidence')).sql, /WHERE org_id=\$1/);
  assert.equal(result.summary.quotaCalibration.accounts[0].windows[0].intervalsUsed, 5);
});

test('synthetic seat and turn rows cover attribution and missing history', () => {
  const pairs = Object.values(synthetic.attribution);
  const input = { accounts: [], seatHistory: pairs.map(pair => pair.seat).filter(Boolean),
    turns: pairs.map(pair => pair.turn), nowMs: synthetic.nowMs };
  const result = calibrateQuotaRates(input);
  assert.equal(result.turnsRead, 4);
  assert.equal(result.turnsAttributed, 1);
  assert.deepEqual(result.turnExcluded, { before_seat_history: 1, no_seat_history: 1, unbound_account: 1 });
  const withoutAttempt = { ...synthetic.attribution.mapped.turn };
  delete withoutAttempt.attempt;
  assert.equal(calibrateQuotaRates({ ...input, turns: [withoutAttempt] }).turnsAttributed, 1);
});

test('same-host corrections use the latest received observation and normalize old second epochs', () => {
  const input = { accounts: [synthetic.claudeHistory.at(-1)], balanceHistory: synthetic.claudeHistory, nowMs: synthetic.nowMs };
  const result = accountResult(input);
  const weekly = result.windows.find(window => window.windowId === 'quota:7d');
  assert.equal(weekly.observationsRead, 1);
  assert.equal(weekly.observationRule, 'latest_received_at_per_observed_at');
  assert.equal(weekly.latestObservation.value, 920_000);
  assert.equal(weekly.latestObservation.receivedAtMs, 1700000002000);
  assert.equal(weekly.latestObservation.resetsAtMs, 1700611200000);
  assert.deepEqual(accountResult({ ...input, balanceHistory: [...input.balanceHistory].reverse() }), result);
});

test('latest received rule also resolves two reporters; tied conflicting receipts still exclude intervals', () => {
  const f = fixture();
  const corrected = structuredClone(f.balanceHistory[2]);
  corrected.windows[0].remaining = { ...corrected.windows[0].remaining,
    value: corrected.windows[0].remaining.value - 1000, source: 'balances:Workstation-A', receivedAtMs: NOW - 1 };
  f.balanceHistory.push(corrected);
  const result = accountResult(f);
  assert.equal(result.windows[0].intervalsUsed, 5);
  assert.equal(result.windows[0].excluded.conflicting_observation, undefined);
  assert.deepEqual(accountResult({ ...f, balanceHistory: [...f.balanceHistory].reverse() }), result);
  corrected.windows[0].remaining.receivedAtMs = corrected.windows[0].remaining.observedAtMs;
  assert.equal(accountResult(f).windows[0].excluded.conflicting_observation, 2);
  corrected.windows[0].remaining.receivedAtMs = NOW + 1;
  assert.deepEqual(accountResult(f).windows[0].sources, ['balances:remotehost']);
});

test('synthetic Qwen reports no balance; synthetic OpenRouter and DeepSeek are prepaid USD', () => {
  const result = calibrateQuotaRates({ accounts: [synthetic.qwen, ...synthetic.prepaid], balanceHistory: [synthetic.qwen], nowMs: synthetic.nowMs });
  const qwen = result.accounts.find(account => account.provider === 'qwen');
  assert.equal(qwen.reason, 'balance_not_reported:quota:default');
  assert.equal(qwen.quotaMillionthsPerMTok, null);
  assert.deepEqual(qwen.windows[0].balanceDetails, ['plan active (remaining % is console-only)']);
  for (const provider of ['openrouter', 'deepseek']) {
    const prepaid = result.accounts.find(account => account.provider === provider);
    assert.equal(prepaid.accountType, 'prepaid_usd');
    assert.equal(prepaid.reason, 'not_applicable:prepaid_usd');
  }
});

test('synthetic Claude raw windows retain both statusline seconds and OAuth ISO resets through the bridge', () => {
  const records = buildEvidence({ orgId: 'fixture', nowMs: synthetic.nowMs, balances: [{
    ts: synthetic.nowMs, machine: 'host-a', entries: [{ ...synthetic.rawClaude, subject: SUBJECT }],
  }] });
  const account = records.find(row => row.kind === 'account').record;
  assert.equal(account.windows.find(window => window.id === 'quota:7d').resetsAtMs, 1700611200000);
  assert.equal(account.windows.find(window => window.id === 'quota:Fable').resetsAtMs, 1700611199670);
  for (const value of [1700611200, '1700611200', 1700611200000, '2023-11-22T00:00:00Z']) {
    assert.equal(balanceResetMs(value, synthetic.nowMs), 1700611200000);
  }
  for (const value of [null, undefined, '', 'not-a-date', '2023-11-22T00:00:00', -1, NaN, {}, []]) {
    assert.equal(balanceResetMs(value, synthetic.nowMs), null);
  }
  assert.equal(balanceResetMs(20_000, 10_000), 20_000);
});
