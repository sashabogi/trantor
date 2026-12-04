// #14679 (B10a): the §7.1 weekly prepaid-proposal calculations of lib/dispatcher/forecast.mjs —
// ISO week identity, evidence coverage from B1-shaped daily totals, the min(R/7, clamp) formula
// with cent flooring and the $0.25 minimum, insufficiency without a number (D25) and supersession.
// Proposals are data: nothing here activates a limit without the owner's CAS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as forecast from '../../lib/dispatcher/forecast.mjs';
import { isoWeekOf, weeklyRunMs, evidenceDates, dailyTotalsFromReceipts, dailyTotalsFromUsage,
  mergeDailyTotals, nearestRank, weeklyProposal, persistableProposal, supersedeStaleProposals,
  proposalId } from '../../lib/dispatcher/forecast.mjs';

// Monday 09:00 UTC of ISO week W49: the run instant for the whole worked example below.
const runAtMs = Date.UTC(2026, 10, 30, 9);
const dates = evidenceDates(runAtMs);
const dayOf = (date, hour = 12) => Date.parse(`${date}T${String(hour).padStart(2, '0')}:00:00Z`);
const receipt = (date, usdMicros, confidence, id) =>
  ({ ts: dayOf(date), usdMicros, confidence, eventId: id, persona: '', project: 'fixture' });

test('isoWeekOf pins the ISO calendar edges', () => {
  assert.deepEqual(isoWeekOf(Date.UTC(2026, 0, 1)), { isoYear: 2026, isoWeek: 1, id: '2026-W01' });
  assert.deepEqual(isoWeekOf(Date.UTC(2025, 11, 29)), { isoYear: 2026, isoWeek: 1, id: '2026-W01' });
  assert.deepEqual(isoWeekOf(Date.UTC(2026, 11, 4)), { isoYear: 2026, isoWeek: 49, id: '2026-W49' });
  assert.deepEqual(isoWeekOf(Date.UTC(2026, 11, 28)), { isoYear: 2026, isoWeek: 53, id: '2026-W53' });
  assert.deepEqual(isoWeekOf(Date.UTC(2027, 0, 1)), { isoYear: 2026, isoWeek: 53, id: '2026-W53' });
  assert.deepEqual(isoWeekOf(Date.UTC(2027, 0, 4)), { isoYear: 2027, isoWeek: 1, id: '2027-W01' });
});

test('weeklyRunMs is Monday 09:00 UTC of the named week; evidence is the seven days before it', () => {
  assert.equal(weeklyRunMs({ isoYear: 2026, isoWeek: 49 }), runAtMs);
  assert.equal(weeklyRunMs({ isoYear: 2026, isoWeek: 1 }), Date.UTC(2025, 11, 29, 9));
  assert.deepEqual(dates, ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26',
    '2026-11-27', '2026-11-28', '2026-11-29']);
});

test('nearestRank is the nearest-rank percentile (P90 of seven values is the largest)', () => {
  assert.equal(nearestRank([160, 180, 190, 200, 200, 220, 240], 90), 240);
  assert.equal(nearestRank([10, 20, 30, 40], 50), 20);
  assert.equal(nearestRank([5], 90), 5);
  assert.equal(nearestRank([], 90), null);
});

// The fixture week of receipts: daily totals 160/180/190/200/200/220/240 thousand micros.
const weekReceipts = [
  receipt('2026-11-23', 160_000, 'estimated', 'e1'),
  receipt('2026-11-24', 180_000, 'billed', 'e2'),
  receipt('2026-11-25', 190_000, 'estimated', 'e3'),
  receipt('2026-11-26', 120_000, 'billed', 'e4'),
  receipt('2026-11-26', 80_000, 'estimated', 'e5'),
  receipt('2026-11-27', 200_000, 'billed', 'e6'),
  receipt('2026-11-28', 220_000, 'estimated', 'e7'),
  receipt('2026-11-29', 240_000, 'billed', 'e8'),
];

const weekTotals = () => dailyTotalsFromReceipts(weekReceipts, { dates });
const proposalInput = (overrides = {}) => ({ org: 'org-1', accountId: 'a-fixture', runAtMs,
  policyVersion: 'p1', currentLimitMicros: 2_000_000, balanceMicros: 13_260_000,
  dailyTotals: weekTotals(), ...overrides });

test('the worked example proposes exactly $1.50: clamp to 0.75L, capped by R/7', () => {
  const proposal = weeklyProposal(proposalInput());
  assert.equal(proposal.kind, 'proposal');
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.reason, 'formula');
  assert.equal(proposal.action, 'set_daily_limit');
  assert.equal(proposal.week, '2026-W49');
  assert.equal(proposal.proposedLimitMicros, 1_500_000);
  assert.equal(proposal.currentLimitMicros, 2_000_000);
  assert.deepEqual(proposal.evidence.clamp, { lowerBoundMicros: 1_500_000,
    upperBoundMicros: 2_500_000, rawMicros: 300_000, clampedMicros: 1_500_000,
    candidateMicros: 1_500_000, flooredMicros: 1_500_000, minimumApplied: false });
  assert.equal(proposal.evidence.p90Micros, 240_000);
  assert.equal(proposal.evidence.totalSpendMicros, 1_390_000);
  assert.equal(proposal.evidence.runwayPerDayMicros, 13_260_000 / 7);
  assert.equal(proposal.currentReserveMicros, 300_000);
  assert.equal(proposal.proposedReserveMicros, 250_000);
  assert.equal(proposal.projectedRunwayDays, 8);
  assert.deepEqual(proposal.missingDays, []);
  assert.deepEqual(proposal.detail, { uncovered: [], cashKnown: true, limitKnown: true,
    unresolvedStopLoss: false });
});

test('persistableProposal returns the exact §7.1 record, pending and never activated', () => {
  const proposal = weeklyProposal(proposalInput());
  const row = persistableProposal(proposal);
  assert.deepEqual(row, { id: proposal.id, accountId: 'a-fixture', week: '2026-W49',
    policyVersion: 'p1', evidenceHash: proposal.evidenceHash, currentLimit: 2_000_000,
    proposedLimit: 1_500_000, reason: 'formula', status: 'pending' });
  // The calculation module owns no activation path at all.
  assert.deepEqual(Object.keys(forecast).filter((name) => /activat|accept|apply/i.test(name)), []);
});

test('R/7 can bind: the runway cap wins the min and floors to whole cents exactly', () => {
  const proposal = weeklyProposal(proposalInput({ currentLimitMicros: 1_000_000,
    balanceMicros: 2_100_000 }));
  assert.equal(proposal.proposedLimitMicros, 300_000);
  assert.deepEqual(proposal.evidence.clamp, { lowerBoundMicros: 750_000, upperBoundMicros: 1_250_000,
    rawMicros: 300_000, clampedMicros: 750_000, candidateMicros: 300_000,
    flooredMicros: 300_000, minimumApplied: false });
  assert.equal(proposal.projectedRunwayDays, 7);
  // The reserve floor of $0.25 dominates 15% of a $1 limit on both reserves.
  assert.equal(proposal.currentReserveMicros, 250_000);
  assert.equal(proposal.proposedReserveMicros, 250_000);
});

test('a $0.25 minimum applies only when R/7 supports it (§7.1)', () => {
  const tiny = [];
  for (const date of dates) tiny.push(receipt(date, 80_000, 'estimated', `t-${date}`));
  const proposal = weeklyProposal(proposalInput({ currentLimitMicros: 160_000,
    balanceMicros: 2_800_000, dailyTotals: dailyTotalsFromReceipts(tiny, { dates }) }));
  assert.equal(proposal.proposedLimitMicros, 250_000);
  assert.equal(proposal.evidence.clamp.flooredMicros, 120_000);
  assert.equal(proposal.evidence.clamp.minimumApplied, true);
});

test('R/7 below $0.25 proposes pause/top-up instead of a numeric limit', () => {
  const proposal = weeklyProposal(proposalInput({ balanceMicros: 1_000_000 }));
  assert.equal(proposal.kind, 'pause_or_top_up');
  assert.equal(proposal.status, 'pending');
  assert.equal(proposal.reason, 'runway_below_floor');
  assert.equal(proposal.action, 'pause_or_top_up');
  assert.equal(proposal.proposedLimitMicros, null);
  assert.equal(proposal.evidence.runwayPerDayMicros, 1_000_000 / 7);
  assert.equal(persistableProposal(proposal).proposedLimit, null);
  assert.equal(persistableProposal(proposal).status, 'pending');
});

test('unknown spend blocks the proposal and is never read as zero (D25)', () => {
  const receipts = weekReceipts.map((r) => (r.eventId === 'e5'
    ? receipt('2026-11-26', null, 'unknown', 'e5') : r));
  const totals = dailyTotalsFromReceipts(receipts, { dates });
  const day = totals.find((row) => row.date === '2026-11-26');
  assert.equal(day.unknownCount, 1);
  assert.equal(day.billedMicros + day.estimatedMicros, 120_000); // the known part is kept, not zeroed
  const proposal = weeklyProposal(proposalInput({ dailyTotals: totals }));
  assert.equal(proposal.kind, 'insufficiency');
  assert.equal(proposal.status, 'insufficient');
  assert.equal(proposal.reason, 'insufficient spend evidence');
  assert.equal(proposal.proposedLimitMicros, null);
  assert.deepEqual(proposal.missingDays, ['2026-11-26']);
  assert.deepEqual(proposal.detail.uncovered, [{ date: '2026-11-26', cause: 'unknown_usage' }]);
  assert.equal(proposal.evidence.totalSpendMicros, null);
  assert.equal(persistableProposal(proposal), null);
});

test('a day with no data at all is missing evidence; a confirmed no-spend day is covered zero', () => {
  const gap = weekReceipts.filter((r) => r.eventId !== 'e6');
  const uncovered = weeklyProposal(proposalInput({ dailyTotals: dailyTotalsFromReceipts(gap, { dates }) }));
  assert.deepEqual(uncovered.missingDays, ['2026-11-27']);
  assert.deepEqual(uncovered.detail.uncovered, [{ date: '2026-11-27', cause: 'no_data' }]);
  const confirmed = weeklyProposal(proposalInput({ dailyTotals: dailyTotalsFromReceipts(gap, { dates }),
    confirmedNoSpendDates: ['2026-11-27'] }));
  assert.equal(confirmed.kind, 'proposal');
  assert.equal(confirmed.evidence.totalSpendMicros, 1_190_000);
  assert.equal(confirmed.evidence.p90Micros, 240_000);
  assert.equal(confirmed.proposedLimitMicros, 1_500_000);
  const coveredZero = confirmed.evidence.days.find((row) => row.date === '2026-11-27');
  assert.equal(coveredZero.covered, true);
  assert.equal(coveredZero.billedMicros + coveredZero.estimatedMicros, 0);
});

test('unknown cash, unknown limit and an unresolved stop-loss all block any number', () => {
  const noCash = weeklyProposal(proposalInput({ balanceMicros: null }));
  assert.equal(noCash.kind, 'insufficiency');
  assert.equal(noCash.detail.cashKnown, false);
  assert.equal(noCash.proposedLimitMicros, null);
  const noLimit = weeklyProposal(proposalInput({ currentLimitMicros: null }));
  assert.equal(noLimit.detail.limitKnown, false);
  assert.equal(noLimit.currentReserveMicros, null);
  assert.equal(noLimit.proposedLimitMicros, null);
  const stopped = weeklyProposal(proposalInput({ unresolvedStopLoss: true }));
  assert.equal(stopped.kind, 'insufficiency');
  assert.equal(stopped.detail.unresolvedStopLoss, true);
  assert.equal(stopped.proposedLimitMicros, null);
});

test('dailyTotalsFromUsage reads B1 resolveUsage output: unknown and unbounded days block', () => {
  const resolved = { requests: {
    'attempt-1\u0000request-1': { windows: {
      'daily:UTC:2026-11-23': { unit: 'usdMicros', resolved: 100_000, billed: 100_000, estimated: 0, unknown: 0, unbounded: false },
      'daily:UTC:2026-11-24': { unit: 'usdMicros', resolved: 60_000, billed: 0, estimated: 60_000, unknown: 0, unbounded: false } } },
    'attempt-2\u0000request-2': { windows: {
      'daily:UTC:2026-11-23': { unit: 'usdMicros', resolved: 50_000, billed: 50_000, estimated: 0, unknown: 0, unbounded: false } } },
    'attempt-3\u0000request-3': { windows: {
      'daily:UTC:2026-11-25': { unit: 'usdMicros', resolved: null, billed: 0, estimated: 0, unknown: null, unbounded: true } } } } };
  const totals = dailyTotalsFromUsage(resolved, { dates: dates.slice(0, 3) });
  assert.deepEqual(totals, [
    { date: '2026-11-23', billedMicros: 150_000, estimatedMicros: 0, unknownCount: 0, unboundedCount: 0, requests: 2 },
    { date: '2026-11-24', billedMicros: 0, estimatedMicros: 60_000, unknownCount: 0, unboundedCount: 0, requests: 1 },
    { date: '2026-11-25', billedMicros: 0, estimatedMicros: 0, unknownCount: 0, unboundedCount: 1, requests: 1 },
  ]);
  const proposal = weeklyProposal(proposalInput({ dailyTotals: totals }));
  assert.equal(proposal.kind, 'insufficiency');
  assert.deepEqual(proposal.missingDays, ['2026-11-25', '2026-11-26', '2026-11-27', '2026-11-28', '2026-11-29']);
});

test('mergeDailyTotals combines register days and crew/Scrooge receipt days auditable per day', () => {
  const usageDays = dailyTotalsFromUsage({ requests: {
    'attempt-1\u0000request-1': { windows: {
      'daily:UTC:2026-11-23': { unit: 'usdMicros', resolved: 100_000, billed: 100_000, estimated: 0, unknown: 0, unbounded: false } } } } },
    { dates: ['2026-11-23'] });
  const receiptDays = [
    { date: '2026-11-23', billedMicros: 20_000, estimatedMicros: 0, unknownCount: 0, unboundedCount: 0, requests: 1 },
    { date: '2026-11-24', billedMicros: 30_000, estimatedMicros: 10_000, unknownCount: 0, unboundedCount: 0, requests: 2 },
    { date: '2026-11-25', billedMicros: 0, estimatedMicros: 0, unknownCount: 1, unboundedCount: 0, requests: 1 },
  ];
  const merged = mergeDailyTotals(usageDays, receiptDays);
  assert.deepEqual(merged, [
    { date: '2026-11-23', billedMicros: 120_000, estimatedMicros: 0, unknownCount: 0, unboundedCount: 0, requests: 2 },
    { date: '2026-11-24', billedMicros: 30_000, estimatedMicros: 10_000, unknownCount: 0, unboundedCount: 0, requests: 2 },
    { date: '2026-11-25', billedMicros: 0, estimatedMicros: 0, unknownCount: 1, unboundedCount: 0, requests: 1 },
  ]);
});

test('the proposal identity and evidence hash are deterministic per week and account (D25)', () => {
  const first = weeklyProposal(proposalInput());
  const replay = weeklyProposal(proposalInput());
  assert.equal(first.id, replay.id);
  assert.equal(first.evidenceHash, replay.evidenceHash);
  assert.equal(first.id, proposalId({ org: 'org-1', accountId: 'a-fixture', week: '2026-W49' }));
  assert.notEqual(first.id, proposalId({ org: 'org-1', accountId: 'a-other', week: '2026-W49' }));
  // The next week's job derives a different identity and its evidence window moved on.
  const nextMonday = Date.UTC(2026, 11, 7, 9);
  assert.equal(isoWeekOf(nextMonday).id, '2026-W50');
  assert.notEqual(proposalId({ org: 'org-1', accountId: 'a-fixture', week: '2026-W50' }), first.id);
  const nextWeek = weeklyProposal({ ...proposalInput(), runAtMs: nextMonday });
  assert.equal(nextWeek.kind, 'insufficiency');
  assert.deepEqual(nextWeek.missingDays, ['2026-11-30', '2026-12-01', '2026-12-02',
    '2026-12-03', '2026-12-04', '2026-12-05', '2026-12-06']);
});

test('a policy update supersedes stale pending proposals; decided rows keep their decision', () => {
  const rows = [
    { id: 'r1', status: 'pending', policyVersion: 'p1' },
    { id: 'r2', status: 'pending', policyVersion: 'p2' },
    { id: 'r3', status: 'accepted', policyVersion: 'p1' },
    { id: 'r4', status: 'rejected', policyVersion: 'p1' },
  ];
  const superseded = supersedeStaleProposals({ proposals: rows, policyVersion: 'p2' });
  assert.deepEqual(superseded.map((row) => row.status), ['superseded', 'pending', 'accepted', 'rejected']);
});
