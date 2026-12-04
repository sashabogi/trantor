// #14679 (B10a): the §7 pacing calculations of lib/dispatcher/forecast.mjs — one-minute usage
// buckets, 1h/24h rates, the 15m EWMA (alpha 2/16), the forecast to account reset, the 3/5
// hysteresis of D14 and the 80%-of-limit + cash-below-$5 deduplicated warning. Receipts use B1's
// scroogeReceipts shape; unknown is never zero.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { usageBuckets, publishRates, forecastToReset, pacingHysteresis, initialPacingState,
  lowBalanceWarning, MINUTE_MS } from '../../lib/dispatcher/forecast.mjs';

const nowMs = 1_800_000_000_000;
const receipt = (ts, usdMicros, confidence, id) => ({ ts, usdMicros, confidence, eventId: id });

test('usageBuckets sums receipts per minute; a bucket with no receipts stays unknown, not zero', () => {
  const fromMs = nowMs - 300_000;
  const receipts = [
    receipt(fromMs + 10_000, 100_000, 'estimated', 'e1'),
    receipt(fromMs + 70_000, 50_000, 'billed', 'e2'),
    receipt(fromMs + 130_000, 25_000, 'estimated', 'e3'),
  ];
  const { buckets } = usageBuckets({ receipts, fromMs, toMs: nowMs });
  assert.deepEqual(buckets.map((b) => b.usdMicros), [100_000, 50_000, 25_000, null, null]);
  assert.deepEqual(buckets.map((b) => b.calls), [1, 1, 1, 0, 0]);
  assert.equal(buckets[0].observed, true);
  assert.equal(buckets[3].observed, false);
});

test('an adapter-confirmed no-usage interval makes covered buckets read zero (§7)', () => {
  const fromMs = nowMs - 300_000;
  const receipts = [receipt(fromMs + 10_000, 100_000, 'estimated', 'e1')];
  const confirmed = usageBuckets({ receipts, fromMs, toMs: nowMs,
    confirmedNoUsage: [[fromMs + 60_000, fromMs + 300_000]] });
  assert.deepEqual(confirmed.buckets.map((b) => b.usdMicros), [100_000, 0, 0, 0, 0]);
  // A partial overlap confirms nothing: only the fully covered bucket reads zero.
  const partial = usageBuckets({ receipts, fromMs, toMs: nowMs,
    confirmedNoUsage: [[fromMs + 150_000, fromMs + 270_000]] });
  assert.deepEqual(partial.buckets.map((b) => b.usdMicros), [100_000, null, null, 0, null]);
});

test('an unknown-amount receipt makes its bucket unknown and never sums as zero', () => {
  const fromMs = nowMs - 120_000;
  const receipts = [
    receipt(fromMs + 10_000, 100_000, 'estimated', 'e1'),
    receipt(fromMs + 70_000, null, 'unknown', 'e2'),
  ];
  const { buckets } = usageBuckets({ receipts, fromMs, toMs: nowMs });
  assert.deepEqual(buckets.map((b) => b.usdMicros), [100_000, null]);
  assert.equal(buckets[1].calls, 1);
});

test('receipts outside the span are ignored', () => {
  const fromMs = nowMs - 60_000;
  const receipts = [
    receipt(nowMs + 5_000, 999_000, 'billed', 'late'),
    receipt(fromMs - 1, 999_000, 'billed', 'early'),
    receipt(fromMs + 10_000, 7_000, 'billed', 'in'),
  ];
  const { buckets } = usageBuckets({ receipts, fromMs, toMs: nowMs });
  assert.equal(buckets[0].calls, 1);
  assert.equal(buckets[0].usdMicros, 7_000);
});

test('publishRates gives exact 1h/24h rates and the 15m EWMA folds alpha 2/16 per minute', () => {
  // Every minute of the last hour spends 48_000 except the newest minute at 96_000; the day
  // before is adapter-confirmed idle, so the 24h span is fully known.
  const receipts = [];
  for (let index = 0; index < 60; index++) {
    const ts = nowMs - (60 - index) * MINUTE_MS + 30_000;
    receipts.push(receipt(ts, index === 59 ? 96_000 : 48_000, 'estimated', `m${index}`));
  }
  const rates = publishRates({ receipts, nowMs,
    confirmedNoUsage: [[nowMs - 24 * 3600e3, nowMs - 3600e3]] });
  assert.equal(rates.oneHour.spendMicros, 2_928_000);
  assert.equal(rates.oneHour.perHourMicros, 2_928_000);
  assert.equal(rates.twentyFourHour.spendMicros, 2_928_000);
  assert.equal(rates.twentyFourHour.perHourMicros, 122_000);
  assert.equal(rates.ewma15m.alpha, 2 / 16);
  assert.equal(rates.ewma15m.minutes, 15);
  assert.equal(rates.ewma15m.perMinuteMicros, 54_000);
});

test('an unknown bucket nulls its span only: the 1h rate is unknown while the EWMA stays known', () => {
  const receipts = [];
  for (let index = 0; index < 60; index++) {
    if (index === 30) continue; // one missing minute outside the trailing fifteen
    const ts = nowMs - (60 - index) * MINUTE_MS + 30_000;
    receipts.push(receipt(ts, index === 59 ? 96_000 : 48_000, 'estimated', `m${index}`));
  }
  const rates = publishRates({ receipts, nowMs });
  assert.equal(rates.oneHour.spendMicros, null);
  assert.equal(rates.ewma15m.perMinuteMicros, 54_000);
  // An unknown amount inside the trailing fifteen minutes also kills the EWMA.
  const poisoned = [...receipts, receipt(nowMs - 30_000, null, 'unknown', 'unk')];
  const rates2 = publishRates({ receipts: poisoned, nowMs });
  assert.equal(rates2.ewma15m.perMinuteMicros, null);
  assert.equal(rates2.oneHour.spendMicros, null);
});

test('forecastToReset projects burn plus planned ready-card spend with exact figures', () => {
  const resetsAtMs = nowMs + 7_200_000;
  const base = { nowMs, resetsAtMs, remainingMicros: 10_000_000, burnPerHourMicros: 1_000_000 };
  const safe = forecastToReset({ ...base, plannedSpendMicros: 3_000_000 });
  assert.deepEqual(safe, { valid: true, hoursToReset: 2, projectedSpendMicros: 5_000_000,
    projectedRemainingMicros: 5_000_000, runsOutBeforeReset: false, headroomPpm: 500_000 });
  const runsOut = forecastToReset({ ...base, plannedSpendMicros: 9_500_000 });
  assert.equal(runsOut.runsOutBeforeReset, true);
  assert.equal(runsOut.projectedRemainingMicros, -1_500_000);
  assert.equal(runsOut.headroomPpm, -150_000);
  // An unplanned forecast defaults to burn only.
  assert.equal(forecastToReset(base).projectedSpendMicros, 2_000_000);
});

test('forecastToReset yields reasons, never numbers, for unknown inputs (§7)', () => {
  const resetsAtMs = nowMs + 3_600_000;
  assert.deepEqual(forecastToReset({ nowMs, resetsAtMs, remainingMicros: null,
    burnPerHourMicros: 1 }), { valid: false, reason: 'remaining_unknown' });
  assert.deepEqual(forecastToReset({ nowMs, resetsAtMs, remainingMicros: 1,
    burnPerHourMicros: null }), { valid: false, reason: 'burn_unknown' });
  assert.deepEqual(forecastToReset({ nowMs, resetsAtMs: nowMs, remainingMicros: 1,
    burnPerHourMicros: 1 }), { valid: false, reason: 'reset_unknown_or_passed' });
  assert.deepEqual(forecastToReset({ nowMs, resetsAtMs, remainingMicros: 1,
    burnPerHourMicros: 1, plannedSpendMicros: null }), { valid: false, reason: 'planned_spend_unknown' });
});

test('D14 hysteresis: alert on the third consecutive runs-out forecast', () => {
  const bad = (atMs) => ({ runsOutBeforeReset: true, headroomPpm: -150_000, atMs });
  let fold = { state: initialPacingState() };
  fold = pacingHysteresis({ state: fold.state, sample: bad(1) });
  assert.equal(fold.changed, null);
  assert.equal(fold.state.status, 'ok');
  fold = pacingHysteresis({ state: fold.state, sample: bad(2) });
  assert.equal(fold.state.status, 'ok');
  fold = pacingHysteresis({ state: fold.state, sample: bad(3) });
  assert.equal(fold.changed, 'alert');
  assert.equal(fold.state.status, 'alert');
  assert.equal(fold.state.alertedAtMs, 3);
  // A good sample breaks the consecutive run before the third.
  const mixed = [bad(1), bad(2), { runsOutBeforeReset: false, headroomPpm: 50_000, atMs: 3 }, bad(4)]
    .reduce((acc, sample) => pacingHysteresis({ state: acc.state, sample }), { state: initialPacingState() });
  assert.equal(mixed.state.status, 'ok');
});

test('D14 hysteresis: clear only after five safe samples with >=10% headroom', () => {
  const bad = (atMs) => ({ runsOutBeforeReset: true, headroomPpm: -150_000, atMs });
  const safe = (atMs) => ({ runsOutBeforeReset: false, headroomPpm: 120_000, atMs });
  const thin = (atMs) => ({ runsOutBeforeReset: false, headroomPpm: 50_000, atMs });
  let fold = [bad(1), bad(2), bad(3)].reduce((acc, sample) =>
    pacingHysteresis({ state: acc.state, sample }), { state: initialPacingState() });
  assert.equal(fold.state.status, 'alert');
  // Thin-headroom samples are not safe and never count toward clearing.
  for (let atMs = 4; atMs < 9; atMs++) fold = pacingHysteresis({ state: fold.state, sample: thin(atMs) });
  assert.equal(fold.state.status, 'alert');
  assert.equal(fold.state.consecutiveSafe, 0);
  // Four safe samples keep the alert; the fifth clears it.
  for (let atMs = 10; atMs < 14; atMs++) fold = pacingHysteresis({ state: fold.state, sample: safe(atMs) });
  assert.equal(fold.state.status, 'alert');
  fold = pacingHysteresis({ state: fold.state, sample: safe(14) });
  assert.equal(fold.changed, 'cleared');
  assert.equal(fold.state.status, 'ok');
  assert.equal(fold.state.clearedAtMs, 14);
  // Exactly 10% headroom counts as safe.
  const edge = [bad(1), bad(2), bad(3)].reduce((acc, sample) =>
    pacingHysteresis({ state: acc.state, sample }), { state: initialPacingState() });
  let cleared = edge;
  for (let atMs = 4; atMs < 8; atMs++) cleared = pacingHysteresis({ state: cleared.state,
    sample: { runsOutBeforeReset: false, headroomPpm: 100_000, atMs } });
  assert.equal(cleared.state.status, 'alert');
  cleared = pacingHysteresis({ state: cleared.state,
    sample: { runsOutBeforeReset: false, headroomPpm: 100_000, atMs: 9 } });
  assert.equal(cleared.state.status, 'ok');
});

test('the 80%-of-limit and cash-below-$5 warning fires once per account/day or crossing', () => {
  const noon = Date.UTC(2026, 11, 4, 12);
  const input = { nowMs: noon, dailyLimitMicros: 2_000_000, spentTodayMicros: 1_600_000, cashMicros: 4_999_999 };
  const first = lowBalanceWarning(input);
  assert.equal(first.emit, true);
  assert.deepEqual(first.warning, { day: '2026-12-04', dailyLimitMicros: 2_000_000,
    spentTodayMicros: 1_600_000, cashMicros: 4_999_999, usedPpm: 800_000, action: 'top-up' });
  assert.deepEqual(first.state, { day: '2026-12-04', warned: true, triggerActive: true });
  // Still active on a later check the same day: deduplicated, no second warning.
  const again = lowBalanceWarning({ ...input, previous: first.state });
  assert.equal(again.emit, false);
  assert.equal(again.warning, null);
  // A top-up deactivates the trigger; falling back below $5 is a new crossing and warns again.
  const topped = lowBalanceWarning({ ...input, cashMicros: 10_000_000, previous: first.state });
  assert.equal(topped.emit, false);
  assert.equal(topped.state.triggerActive, false);
  assert.equal(topped.state.warned, true);
  const recrossed = lowBalanceWarning({ ...input, cashMicros: 4_000_000, previous: topped.state });
  assert.equal(recrossed.emit, true);
  // A new UTC day may warn again even while the trigger stayed active.
  const nextDay = lowBalanceWarning({ ...input, nowMs: Date.UTC(2026, 11, 5, 12), previous: first.state });
  assert.equal(nextDay.emit, true);
});

test('the warning only fires on the joint trigger with known figures', () => {
  const noon = Date.UTC(2026, 11, 4, 12);
  const base = { nowMs: noon, dailyLimitMicros: 2_000_000, spentTodayMicros: 1_600_000, cashMicros: 4_999_999 };
  assert.equal(lowBalanceWarning({ ...base, spentTodayMicros: 1_599_999 }).emit, false);
  assert.equal(lowBalanceWarning({ ...base, cashMicros: 5_000_000 }).emit, false);
  assert.equal(lowBalanceWarning({ ...base, cashMicros: null }).emit, false);
  assert.equal(lowBalanceWarning({ ...base, spentTodayMicros: null }).emit, false);
  assert.equal(lowBalanceWarning({ ...base, dailyLimitMicros: 0 }).emit, false);
});
