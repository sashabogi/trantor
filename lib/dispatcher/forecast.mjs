// #14679 (B10a): dispatcher pacing calculations — the §7 forecast/§7.1 weekly prepaid-proposal
// rules of docs/TDD-dispatcher.md, calculation half of D14/D25. Pure: callers pass nowMs and
// injected B3 plan/B5 lease facts as arguments. Money is integer microdollars on B1's shapes;
// unknown stays null and never reads as zero. Projections are data, never reservations.

import { createHash } from 'node:crypto';

const DAY_MS = 86400e3;
const HOUR_MS = 3600e3;

// §7 pacing constants: one-minute buckets, a 15m EWMA (alpha 2/16), the 3/5 alert hysteresis
// with its 10% clear headroom, and the 80%-of-limit + cash-below-$5 joint warning trigger.
export const MINUTE_MS = 60_000;
export const EWMA_ALPHA = 2 / 16;
export const EWMA_MINUTES = 15;
export const ALERT_SAMPLES = 3;
export const CLEAR_SAMPLES = 5;
export const CLEAR_HEADROOM_PPM = 100_000;
export const LOW_CASH_MICROS = 5_000_000;

// §7.1 proposal constants: R/7 runway cap, the .75L..1.25L clamp on 1.25*P90, cent flooring and
// the $0.25 minimum that only a supporting R/7 may raise to.
export const MICRO_USD = 1_000_000;
export const CENT_MICROS = 10_000;
export const PROPOSAL_FLOOR_MICROS = 250_000;
export const DEFAULT_RESERVE_FRACTION_PPM = 150_000;

const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function utcDateOf(ms) {
  const d = new Date(Number(ms));
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// ---- §7 pacing: buckets, rates, EWMA ----------------------------------------------------------------

// One-minute usage buckets over [fromMs, toMs) from B1-shaped receipts ({ts, usdMicros,
// confidence}). A bucket with no receipts is unknown (null) unless a confirmedNoUsage interval
// fully covers it; an unknown-amount receipt makes its bucket unknown, never zero.
export function usageBuckets({ receipts = [], fromMs, toMs, bucketMs = MINUTE_MS, confirmedNoUsage = [] }) {
  const count = Math.max(0, Math.ceil((toMs - fromMs) / bucketMs));
  const buckets = [];
  for (let index = 0; index < count; index++) {
    const startMs = fromMs + index * bucketMs;
    buckets.push({ startMs, endMs: startMs + bucketMs, usdMicros: null, calls: 0,
      observed: false, confirmedIdle: false });
  }
  for (const bucket of buckets) {
    bucket.confirmedIdle = (confirmedNoUsage || []).some(([from, to]) => bucket.startMs >= from
      && bucket.endMs <= to);
  }
  const unknowns = new Set();
  for (const receipt of receipts || []) {
    const ts = Number(receipt?.ts);
    if (!Number.isFinite(ts) || ts < fromMs || ts >= toMs) continue;
    const bucket = buckets[Math.min(count - 1, Math.floor((ts - fromMs) / bucketMs))];
    bucket.calls += 1;
    bucket.observed = true;
    if (receipt.confidence === 'unknown' || receipt.usdMicros == null) {
      unknowns.add(bucket);
      continue;
    }
    bucket.usdMicros = (bucket.usdMicros == null ? 0 : bucket.usdMicros) + (Number(receipt.usdMicros) || 0);
  }
  for (const bucket of buckets) {
    if (unknowns.has(bucket)) { bucket.usdMicros = null; continue; }
    if (bucket.observed) continue;
    bucket.usdMicros = bucket.confirmedIdle ? 0 : null;
  }
  return { fromMs, toMs, bucketMs, buckets };
}

// The published rates of §7: 1h and 24h spend and per-hour rates plus the 15m EWMA of the
// per-minute usage. Any unknown bucket inside a span makes that span's numbers null (unknown,
// not zero); the EWMA folds only the trailing fifteen one-minute buckets.
export function publishRates({ receipts = [], nowMs, confirmedNoUsage = [], bucketMs = MINUTE_MS }) {
  const oneHour = usageBuckets({ receipts, fromMs: nowMs - HOUR_MS, toMs: nowMs, bucketMs, confirmedNoUsage });
  const twentyFour = usageBuckets({ receipts, fromMs: nowMs - 24 * HOUR_MS, toMs: nowMs, bucketMs, confirmedNoUsage });
  const span = (buckets) => (buckets.some((b) => b.usdMicros == null) ? null
    : buckets.reduce((acc, b) => acc + b.usdMicros, 0));
  const oneHourSpend = span(oneHour.buckets);
  const twentyFourSpend = span(twentyFour.buckets);
  const ewmaBuckets = oneHour.buckets.slice(-EWMA_MINUTES);
  let ewma = null;
  if (ewmaBuckets.length === EWMA_MINUTES && ewmaBuckets.every((b) => b.usdMicros != null)) {
    ewma = ewmaBuckets[0].usdMicros;
    for (const bucket of ewmaBuckets.slice(1)) ewma += EWMA_ALPHA * (bucket.usdMicros - ewma);
  }
  return {
    oneHour: { spendMicros: oneHourSpend, perHourMicros: oneHourSpend },
    twentyFourHour: { spendMicros: twentyFourSpend,
      perHourMicros: twentyFourSpend == null ? null : twentyFourSpend / 24 },
    ewma15m: { perMinuteMicros: ewma, alpha: EWMA_ALPHA, minutes: EWMA_MINUTES },
  };
}

// The forecast to the account reset (§7): current burn for the remaining hours plus the planned
// ready-card spend against the known remaining. Null inputs yield a reason, never a number.
export function forecastToReset({ nowMs, resetsAtMs, remainingMicros, burnPerHourMicros, plannedSpendMicros = 0 }) {
  if (resetsAtMs == null || resetsAtMs <= nowMs) return { valid: false, reason: 'reset_unknown_or_passed' };
  if (remainingMicros == null) return { valid: false, reason: 'remaining_unknown' };
  if (burnPerHourMicros == null) return { valid: false, reason: 'burn_unknown' };
  if (plannedSpendMicros == null) return { valid: false, reason: 'planned_spend_unknown' };
  const hoursToReset = (resetsAtMs - nowMs) / HOUR_MS;
  const projectedSpendMicros = burnPerHourMicros * hoursToReset + plannedSpendMicros;
  const projectedRemainingMicros = remainingMicros - projectedSpendMicros;
  return {
    valid: true, hoursToReset, projectedSpendMicros, projectedRemainingMicros,
    runsOutBeforeReset: projectedRemainingMicros < 0,
    headroomPpm: remainingMicros > 0
      ? Math.floor((projectedRemainingMicros * 1e6) / remainingMicros) : null,
  };
}

// The D14 alert hysteresis: alert after three consecutive one-minute runs-out forecasts, clear
// after five consecutive safe samples (not running out AND >=10% headroom). A thin-headroom
// sample is not safe and never counts toward clearing.
export function initialPacingState() {
  return { status: 'ok', consecutiveRunsOut: 0, consecutiveSafe: 0, alertedAtMs: null, clearedAtMs: null };
}

export function pacingHysteresis({ state, sample }) {
  const merged = { ...initialPacingState(), ...state };
  const runsOut = sample?.runsOutBeforeReset === true;
  const safe = !runsOut && sample?.headroomPpm != null && sample.headroomPpm >= CLEAR_HEADROOM_PPM;
  let changed = null;
  if (merged.status === 'ok') {
    if (runsOut) {
      merged.consecutiveRunsOut += 1;
      merged.consecutiveSafe = 0;
      if (merged.consecutiveRunsOut >= ALERT_SAMPLES) { merged.status = 'alert'; merged.alertedAtMs = sample.atMs; changed = 'alert'; }
    } else {
      merged.consecutiveRunsOut = 0;
      merged.consecutiveSafe += 1;
    }
  } else if (safe) {
    merged.consecutiveSafe += 1;
    merged.consecutiveRunsOut = 0;
    if (merged.consecutiveSafe >= CLEAR_SAMPLES) {
      merged.status = 'ok'; merged.clearedAtMs = sample.atMs; changed = 'cleared';
      merged.consecutiveSafe = 0; merged.consecutiveRunsOut = 0;
    }
  } else {
    merged.consecutiveSafe = 0;
    if (runsOut) merged.consecutiveRunsOut += 1;
  }
  return { state: merged, changed };
}

// The §7 warning at 80% of the daily limit AND cash below $5, deduplicated to one per
// account/day or per new threshold crossing, carrying a top-up action. Unknown figures never
// trigger: the exhausted-limit/unknown-account classes are the immediate-alert half, not this.
export function lowBalanceWarning({ nowMs, dailyLimitMicros, spentTodayMicros, cashMicros, previous = {} }) {
  const day = utcDateOf(nowMs);
  const limit = Number(dailyLimitMicros);
  const spent = spentTodayMicros == null ? null : Number(spentTodayMicros);
  const cash = cashMicros == null ? null : Number(cashMicros);
  const trigger = Number.isFinite(limit) && limit > 0 && spent != null && cash != null
    && spent * 5 >= limit * 4 && cash < LOW_CASH_MICROS;
  const sameDay = previous.day === day;
  const alreadyWarned = sameDay && previous.warned === true;
  const wasActive = sameDay && previous.triggerActive === true;
  const emit = trigger && (!alreadyWarned || !wasActive);
  return {
    emit,
    warning: emit ? { day, dailyLimitMicros: limit, spentTodayMicros: spent, cashMicros: cash,
      usedPpm: Math.floor((spent * 1e6) / limit), action: 'top-up' } : null,
    state: { day, warned: alreadyWarned || emit, triggerActive: trigger },
  };
}

// ---- §7.1 weekly prepaid proposals ------------------------------------------------------------------

// ISO-8601 week of an instant (Monday first day, week one holds the year's first Thursday).
export function isoWeekOf(ms) {
  const d = new Date(Number(ms));
  const weekday = d.getUTCDay() || 7;
  const thursdayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 4 - weekday);
  const t = new Date(thursdayMs);
  const isoYear = t.getUTCFullYear();
  const jan1Ms = Date.UTC(isoYear, 0, 1);
  const isoWeek = Math.ceil(((thursdayMs - jan1Ms) / DAY_MS + 1) / 7);
  return { isoYear, isoWeek, id: `${isoYear}-W${String(isoWeek).padStart(2, '0')}` };
}

// The durable job's firing instant: Monday 09:00 UTC of the named ISO week.
export function weeklyRunMs({ isoYear, isoWeek }) {
  const jan4Ms = Date.UTC(isoYear, 0, 4);
  const jan4Weekday = new Date(jan4Ms).getUTCDay() || 7;
  const week1MondayMs = jan4Ms - (jan4Weekday - 1) * DAY_MS;
  return week1MondayMs + (isoWeek - 1) * 7 * DAY_MS + 9 * HOUR_MS;
}

// The preceding seven complete UTC days of a run: the seven civil dates before the run's date.
export function evidenceDates(runAtMs) {
  const d = new Date(Number(runAtMs));
  const runDayMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
  const dates = [];
  for (let back = 7; back >= 1; back--) dates.push(utcDateOf(runDayMs - back * DAY_MS));
  return dates;
}

// Daily totals from B1's resolveUsage output: sums resolved billed/estimated micros per
// daily:UTC:<date> window. Unknown or unbounded request windows mark the day uncovered; days
// with no requests stay uncovered until the caller confirms them (no usage is not zero).
export function dailyTotalsFromUsage(resolved = {}, { dates = [] }) {
  const byDate = new Map(dates.map((date) => [date, emptyDay(date)]));
  for (const entry of Object.values(resolved.requests || {})) {
    for (const [windowId, window] of Object.entries(entry.windows || {})) {
      const date = windowId.startsWith('daily:UTC:') ? windowId.slice('daily:UTC:'.length) : null;
      if (!date || !byDate.has(date)) continue;
      const row = byDate.get(date);
      row.requests += 1;
      if (window.unbounded || window.resolved == null) { row.unboundedCount += 1; continue; }
      if (Number(window.unknown) > 0) { row.unknownCount += 1; continue; }
      row.billedMicros += Number(window.billed) || 0;
      row.estimatedMicros += Number(window.estimated) || 0;
    }
  }
  return dates.map((date) => byDate.get(date));
}

// Daily totals from B1's scroogeReceipts-shaped rows ({ts, usdMicros, confidence}): billed and
// estimated amounts sum per UTC civil date; unknown amounts count, never sum. A date with no
// receipts is data-less, not zero — the caller confirms genuinely idle dates.
export function dailyTotalsFromReceipts(receipts = [], { dates = [] }) {
  const byDate = new Map(dates.map((date) => [date, emptyDay(date)]));
  for (const receipt of receipts || []) {
    const ts = Number(receipt?.ts);
    if (!Number.isFinite(ts)) continue;
    const date = utcDateOf(ts);
    if (!byDate.has(date)) continue;
    const row = byDate.get(date);
    row.requests += 1;
    if (receipt.confidence === 'unknown' || receipt.usdMicros == null) { row.unknownCount += 1; continue; }
    if (receipt.confidence === 'billed') row.billedMicros += Number(receipt.usdMicros) || 0;
    else row.estimatedMicros += Number(receipt.usdMicros) || 0;
  }
  return dates.map((date) => byDate.get(date));
}

// Combine daily-total lists (register days, receipt days) into one auditable week: sums
// billed/estimated, accumulates unknown/unbounded counts, sorted by date.
export function mergeDailyTotals(...lists) {
  const byDate = new Map();
  for (const list of lists) {
    for (const row of list || []) {
      const date = String(row?.date || '');
      if (!date) continue;
      const acc = byDate.get(date) || emptyDay(date);
      acc.billedMicros += Number(row.billedMicros) || 0;
      acc.estimatedMicros += Number(row.estimatedMicros) || 0;
      acc.unknownCount += Number(row.unknownCount) || 0;
      acc.unboundedCount += Number(row.unboundedCount) || 0;
      acc.requests += Number(row.requests) || 0;
      byDate.set(date, acc);
    }
  }
  return [...byDate.values()].sort((a, b) => compare(a.date, b.date));
}

function emptyDay(date) {
  return { date, billedMicros: 0, estimatedMicros: 0, unknownCount: 0, unboundedCount: 0, requests: 0 };
}

// Nearest-rank percentile (P90 of seven totals is the 7th of the sorted values).
export function nearestRank(values = [], percentile = 90) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = Math.max(1, Math.min(sorted.length, Math.ceil((percentile / 100) * sorted.length)));
  return sorted[rank - 1];
}

// The proposal identity: deterministic per (org, account, ISO week) so restarts re-derive the
// same row and exactly one auditable proposal exists per account and week (D25).
export function proposalId({ org, accountId, week }) {
  return `wp-${createHash('sha256').update(`${String(org)}\u0000${String(accountId)}\u0000${String(week)}`).digest('hex').slice(0, 24)}`;
}

function evidenceHashOf({ org, accountId, week, policyVersion, currentLimitMicros, balanceMicros, days, unresolvedStopLoss }) {
  const canonical = JSON.stringify({
    v: 1, org: String(org ?? ''), accountId: String(accountId ?? ''), week: String(week ?? ''),
    policyVersion: String(policyVersion ?? ''), currentLimitMicros: currentLimitMicros ?? null,
    balanceMicros: balanceMicros ?? null, unresolvedStopLoss: unresolvedStopLoss === true,
    days: days.map((day) => [day.date, day.billedMicros, day.estimatedMicros,
      day.unknownCount, day.unboundedCount, day.requests, day.covered]),
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function reserveForLimit(limitMicros, policy) {
  if (limitMicros == null) return null;
  const fractionPpm = Number(policy?.reserveFractionPpm) || DEFAULT_RESERVE_FRACTION_PPM;
  const floorMicros = Number(policy?.prepaidReserveFloorMicros) || PROPOSAL_FLOOR_MICROS;
  return Math.max(Math.floor((limitMicros * fractionPpm) / 1e6), floorMicros);
}

// The §7.1 weekly prepaid proposal: Monday 09:00 UTC of the run's ISO week over the preceding
// seven complete UTC days. Missing coverage, cash or a stop-loss publishes "insufficient spend
// evidence" with the missing days, never a number. Otherwise propose min(R/7, clamp(1.25*P90,
// .75L, 1.25L)) floored to cents, $0.25 minimum only when R/7 supports it, else pause/top-up.
export function weeklyProposal({ org, accountId, runAtMs, policyVersion, currentLimitMicros,
  balanceMicros, dailyTotals = [], unresolvedStopLoss = false, confirmedNoSpendDates = [], policy = {} }) {
  const week = isoWeekOf(runAtMs);
  const dates = evidenceDates(runAtMs);
  const byDate = new Map((dailyTotals || []).map((row) => [String(row?.date || ''), row]));
  const confirmed = new Set(confirmedNoSpendDates || []);
  const uncovered = [];
  const days = dates.map((date) => {
    const row = byDate.get(date);
    const requests = row ? Number(row.requests) || 0 : 0;
    const unknownCount = row ? Number(row.unknownCount) || 0 : 0;
    const unboundedCount = row ? Number(row.unboundedCount) || 0 : 0;
    let cause = null;
    if (unknownCount > 0) cause = 'unknown_usage';
    else if (unboundedCount > 0) cause = 'unbounded_usage';
    else if (requests === 0 && !confirmed.has(date)) cause = 'no_data';
    const covered = cause == null;
    if (!covered) uncovered.push({ date, cause });
    return { date, billedMicros: covered ? Number(row?.billedMicros) || 0 : null,
      estimatedMicros: covered ? Number(row?.estimatedMicros) || 0 : null,
      unknownCount, unboundedCount, requests, covered };
  });
  const limitKnown = currentLimitMicros != null && Number.isFinite(Number(currentLimitMicros))
    && Number(currentLimitMicros) >= 0;
  const cashKnown = balanceMicros != null && Number.isFinite(Number(balanceMicros));
  const id = proposalId({ org, accountId, week: week.id });
  const totals = days.filter((day) => day.covered).map((day) => day.billedMicros + day.estimatedMicros);
  const p90Micros = nearestRank(totals, 90);
  const evidenceHash = evidenceHashOf({ org, accountId, week: week.id, policyVersion,
    currentLimitMicros, balanceMicros, days, unresolvedStopLoss });
  const base = {
    id, accountId: String(accountId ?? ''), week: week.id, policyVersion: String(policyVersion ?? ''),
    evidenceHash, runAtMs, currentLimitMicros: limitKnown ? Number(currentLimitMicros) : null,
    proposedLimitMicros: null, status: 'insufficient', kind: 'insufficiency', reason: 'insufficient spend evidence',
    action: 'none', missingDays: uncovered.map((entry) => entry.date),
    detail: { uncovered, cashKnown, limitKnown, unresolvedStopLoss: unresolvedStopLoss === true },
    evidence: { dates, days, sampleCoverage: days.map((day) => ({ date: day.date, requests: day.requests,
      billedMicros: day.billedMicros, estimatedMicros: day.estimatedMicros, covered: day.covered })),
    totalSpendMicros: null, p90Micros, balanceMicros: cashKnown ? Number(balanceMicros) : null },
    currentReserveMicros: reserveForLimit(limitKnown ? Number(currentLimitMicros) : null, policy),
    proposedReserveMicros: null, projectedRunwayDays: null,
  };
  if (uncovered.length > 0 || !limitKnown || !cashKnown || unresolvedStopLoss) return base;

  const limitMicros = Number(currentLimitMicros);
  const cashMicros = Number(balanceMicros);
  const totalSpendMicros = totals.reduce((acc, total) => acc + total, 0);
  const runwayPerDayMicros = cashMicros / 7;
  if (runwayPerDayMicros < PROPOSAL_FLOOR_MICROS) {
    return { ...base, kind: 'pause_or_top_up', status: 'pending', reason: 'runway_below_floor',
      action: 'pause_or_top_up', evidence: { ...base.evidence, totalSpendMicros,
        runwayPerDayMicros } };
  }
  const lowerBoundMicros = 0.75 * limitMicros;
  const upperBoundMicros = 1.25 * limitMicros;
  const rawMicros = 1.25 * p90Micros;
  const clampedMicros = Math.min(Math.max(rawMicros, lowerBoundMicros), upperBoundMicros);
  const candidateMicros = Math.min(runwayPerDayMicros, clampedMicros);
  const flooredMicros = Math.floor(candidateMicros / CENT_MICROS) * CENT_MICROS;
  const minimumApplied = flooredMicros < PROPOSAL_FLOOR_MICROS;
  const proposedLimitMicros = minimumApplied ? PROPOSAL_FLOOR_MICROS : flooredMicros;
  return {
    ...base, kind: 'proposal', status: 'pending', reason: 'formula', action: 'set_daily_limit',
    proposedLimitMicros, evidence: { ...base.evidence, totalSpendMicros, runwayPerDayMicros,
      clamp: { lowerBoundMicros, upperBoundMicros, rawMicros, clampedMicros, candidateMicros,
        flooredMicros, minimumApplied } },
    proposedReserveMicros: reserveForLimit(proposedLimitMicros, policy),
    projectedRunwayDays: proposedLimitMicros > 0 ? Math.floor(cashMicros / proposedLimitMicros) : null,
  };
}

// The §7.1 persistable row for a numerical or pause/top-up proposal. Insufficiency publications
// are notifications, not proposal rows; this module never sets accepted — only the owner's CAS
// route can, so no unattended activation exists here.
export function persistableProposal(artifact) {
  if (!artifact || artifact.kind === 'insufficiency') return null;
  return { id: artifact.id, accountId: artifact.accountId, week: artifact.week,
    policyVersion: artifact.policyVersion, evidenceHash: artifact.evidenceHash,
    currentLimit: artifact.currentLimitMicros, proposedLimit: artifact.proposedLimitMicros,
    reason: artifact.reason, status: artifact.status };
}

// A policy or account update supersedes stale pending proposals (a limit change always rides a
// new policy version); decided rows keep their decision.
export function supersedeStaleProposals({ proposals = [], policyVersion }) {
  return proposals.map((proposal) => proposal?.status === 'pending'
    && String(proposal.policyVersion) !== String(policyVersion)
    ? { ...proposal, status: 'superseded' } : proposal);
}
