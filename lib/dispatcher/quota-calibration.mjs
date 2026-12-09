import { z } from 'zod';
import { AccountSchema, SeatSchema } from './schemas.mjs';
import { balanceResetMs } from './balance-time.mjs';

const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const text = z.string().min(1);
const TurnSchema = z.object({ id: text, ts: integer, project: text, persona: text.optional(),
  attempt: z.object({ seat: text.optional() }).passthrough().nullish(), usage: z.unknown().optional() }).passthrough();
const UsageSchema = z.object({ input: integer, output: integer, cacheRead: integer.optional(),
  cacheWrite: integer.optional() }).passthrough();
const increment = (counts, reason) => { counts[reason] = (counts[reason] ?? 0) + 1; };
const observationKey = row => JSON.stringify([row.source, row.value, row.status, row.resetsAtMs, row.detail]);

function bindingAt(history, ts) {
  let low = 0;
  let high = history.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (history[middle].lastBeatMs <= ts) low = middle + 1;
    else high = middle;
  }
  const seat = history[low - 1];
  return { accountId: seat?.accountId ?? null, reason: !history.length ? 'no_seat_history'
    : !seat ? 'before_seat_history' : !seat.accountId ? 'unbound_account' : null };
}

function accountTurns(turns, seatHistory, nowMs) {
  const bindings = new Map();
  for (const input of seatHistory) {
    const parsed = SeatSchema.safeParse(input);
    if (!parsed.success || parsed.data.lastBeatMs === null || parsed.data.lastBeatMs > nowMs) continue;
    const seat = parsed.data;
    if (!bindings.has(seat.id)) bindings.set(seat.id, []);
    bindings.get(seat.id).push(seat);
  }
  for (const [id, rows] of bindings) {
    const times = new Map();
    for (const row of rows) {
      const previous = times.get(row.lastBeatMs);
      times.set(row.lastBeatMs, previous && previous.accountId !== row.accountId ? { ...row, accountId: null } : row);
    }
    bindings.set(id, [...times.values()].sort((a, b) => a.lastBeatMs - b.lastBeatMs));
  }
  const excluded = {};
  const accounts = new Map();
  const seen = new Set();
  for (const input of turns) {
    const parsed = TurnSchema.safeParse(input);
    if (!parsed.success) { increment(excluded, 'invalid_turn'); continue; }
    const row = parsed.data;
    if (seen.has(row.id)) { increment(excluded, 'duplicate_turn'); continue; }
    seen.add(row.id);
    if (row.ts > nowMs) { increment(excluded, 'future_turn'); continue; }
    const seatId = row.attempt?.seat ?? (row.persona ? `${row.persona}:${row.project}` : null);
    const { accountId, reason } = bindingAt(bindings.get(seatId) ?? [], row.ts);
    if (!accountId) { increment(excluded, reason); continue; }
    const usage = UsageSchema.safeParse(row.usage);
    const tokens = usage.success ? BigInt(usage.data.input) + BigInt(usage.data.output) : null;
    if (!accounts.has(accountId)) accounts.set(accountId, []);
    accounts.get(accountId).push({ ts: row.ts, tokens,
      reason: row.usage == null ? 'no_structured_usage' : !usage.success ? 'invalid_structured_usage' : null });
  }
  for (const rows of accounts.values()) rows.sort((a, b) => a.ts - b.ts);
  return { accounts, excluded };
}

function observationsByWindow(balanceHistory, nowMs) {
  const accounts = new Map();
  for (const input of balanceHistory) {
    const parsed = AccountSchema.safeParse(input);
    if (!parsed.success || parsed.data.status !== 'verified') continue;
    const account = parsed.data;
    if (!accounts.has(account.id)) accounts.set(account.id, new Map());
    const windows = accounts.get(account.id);
    for (const window of account.windows) {
      const atMs = window.remaining.observedAtMs;
      if (window.accountId !== account.id || window.unit !== 'quotaMillionths' || atMs === null || atMs > nowMs
        || window.remaining.receivedAtMs > nowMs) continue;
      if (!windows.has(window.id)) windows.set(window.id, new Map());
      const times = windows.get(window.id);
      const row = { atMs, value: window.remaining.value, status: window.remaining.status,
        receivedAtMs: window.remaining.receivedAtMs, source: window.remaining.source,
        detail: window.remaining.reason, resetsAtMs: balanceResetMs(window.resetsAtMs, atMs), conflict: false };
      const previous = times.get(atMs);
      if (previous && previous.receivedAtMs > row.receivedAtMs) continue;
      row.conflict = previous !== undefined && previous.receivedAtMs === row.receivedAtMs
        && (previous.conflict || previous.value !== row.value || previous.status !== row.status
          || previous.resetsAtMs !== row.resetsAtMs);
      if (previous && previous.receivedAtMs === row.receivedAtMs && observationKey(previous) < observationKey(row)) {
        times.set(atMs, { ...previous, conflict: row.conflict });
        continue;
      }
      times.set(atMs, row);
    }
  }
  return accounts;
}

function intervalReason(before, after) {
  if (before.conflict || after.conflict) return 'conflicting_observation';
  if ([before, after].some(row => row.value === null && row.status === 'unknown')) return 'balance_not_reported';
  if (before.status !== 'ok' || after.status !== 'ok' || before.value === null || after.value === null
    || before.value > 1_000_000 || after.value > 1_000_000) return 'unknown_balance';
  if (before.resetsAtMs === null || after.resetsAtMs === null) return 'unknown_reset';
  if (before.resetsAtMs !== after.resetsAtMs || before.resetsAtMs <= after.atMs) return 'reset';
  if (after.value > before.value) return 'balance_increased';
  return null;
}

function medianRate(intervals) {
  const sorted = [...intervals].sort((a, b) => {
    const difference = a.numerator * b.tokens - b.numerator * a.tokens;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  });
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  const lower = sorted.length % 2 ? upper : sorted[middle - 1];
  const numerator = lower.numerator * upper.tokens + upper.numerator * lower.tokens;
  const denominator = 2n * lower.tokens * upper.tokens;
  return Number((numerator + denominator - 1n) / denominator);
}

function calibrateWindow(windowId, times, turns, minimumIntervals) {
  const observations = [...times.values()].sort((a, b) => a.atMs - b.atMs);
  const excluded = {};
  const intervals = [];
  let turnIndex = 0;
  for (let index = 1; index < observations.length; index++) {
    const before = observations[index - 1];
    const after = observations[index];
    let reason = intervalReason(before, after);
    let tokens = 0n;
    while (turnIndex < turns.length && turns[turnIndex].ts <= after.atMs) {
      const turn = turns[turnIndex++];
      if (turn.ts <= before.atMs) continue;
      if (turn.reason) reason ??= turn.reason;
      else tokens += turn.tokens;
    }
    if (tokens === 0n) reason ??= 'no_known_tokens';
    if (reason) { increment(excluded, reason); continue; }
    intervals.push({ numerator: BigInt(before.value - after.value) * 1_000_000n, tokens,
      startMs: before.atMs, endMs: after.atMs });
  }
  const noBalance = observations.length > 0 && (observations.every(row => row.value === null && row.status === 'unknown')
    || observations.length > 1 && excluded.balance_not_reported === observations.length - 1);
  const reason = noBalance ? 'balance_not_reported' : intervals.length < minimumIntervals ? 'insufficient_intervals' : null;
  const latest = observations.at(-1);
  return { windowId, observationsRead: observations.length, intervalsUsed: intervals.length, excluded,
    observationRule: 'latest_received_at_per_observed_at', sources: [...new Set(observations.map(row => row.source))].sort(),
    balanceDetails: [...new Set(observations.map(row => row.detail).filter(Boolean))].sort(),
    latestObservation: latest ? { observedAtMs: latest.atMs, receivedAtMs: latest.receivedAtMs,
      source: latest.source, value: latest.value, status: latest.status, resetsAtMs: latest.resetsAtMs,
      conflicting: latest.conflict } : null,
    quotaMillionthsPerMTok: reason ? null : medianRate(intervals), reason,
    windowStartMs: intervals[0]?.startMs ?? null, windowEndMs: intervals.at(-1)?.endMs ?? null,
    rateAsOfMs: reason ? null : intervals.at(-1).endMs };
}

export function calibrateQuotaRates({ accounts, balanceHistory = [], seatHistory = [], turns = [], nowMs,
  minimumIntervals = 5 }) {
  integer.min(1).parse(minimumIntervals);
  integer.parse(nowMs);
  const observations = observationsByWindow(balanceHistory, nowMs);
  const attributed = accountTurns(turns, seatHistory, nowMs);
  const summaries = accounts.map(account => {
    const windowIds = [...new Set(account.windows.filter(window => window.unit === 'quotaMillionths').map(window => window.id))].sort();
    const windows = windowIds.map(id => calibrateWindow(id, observations.get(account.id)?.get(id) ?? new Map(),
      attributed.accounts.get(account.id) ?? [], minimumIntervals));
    const missing = windows.filter(window => window.reason);
    const prepaidUsd = account.windows.some(window => window.kind === 'prepaid')
      && account.windows.every(window => window.unit === 'usdMicros');
    const missingReasons = [...new Set(missing.map(window => window.reason))];
    const reason = account.status !== 'verified' ? 'unverified_account'
      : !windows.length ? prepaidUsd ? 'not_applicable:prepaid_usd' : 'no_quota_windows'
        : missing.length ? missingReasons.length === 1 ? `${missingReasons[0]}:${missing.map(window => window.windowId).join(',')}`
          : missing.map(window => `${window.reason}:${window.windowId}`).join(';') : null;
    const selected = reason ? null : [...windows].sort((a, b) => b.quotaMillionthsPerMTok - a.quotaMillionthsPerMTok
      || a.windowId.localeCompare(b.windowId))[0];
    const excluded = {};
    for (const window of windows) for (const [name, count] of Object.entries(window.excluded)) excluded[name] = (excluded[name] ?? 0) + count;
    const accountRows = attributed.accounts.get(account.id) ?? [];
    return { accountId: account.id, provider: account.provider, minimumIntervals, windows, reason, excluded,
      accountType: prepaidUsd ? 'prepaid_usd' : windows.length ? 'quota' : 'unknown',
      turnsAttributed: accountRows.length, turnsWithUsage: accountRows.filter(row => row.tokens !== null).length,
      intervalsUsed: windows.reduce((sum, window) => sum + window.intervalsUsed, 0),
      selectedWindowId: selected?.windowId ?? null, quotaMillionthsPerMTok: selected?.quotaMillionthsPerMTok ?? null,
      rateSource: selected ? `measured:${selected.intervalsUsed} intervals` : null,
      rateAsOfMs: selected?.rateAsOfMs ?? null };
  }).sort((a, b) => a.accountId.localeCompare(b.accountId));
  const turnsAttributed = [...attributed.accounts.values()].reduce((sum, rows) => sum + rows.length, 0);
  return { minimumIntervals, tokenBasis: 'non-cache input + output', turnsRead: turns.length, turnsAttributed,
    turnExcluded: attributed.excluded, accounts: summaries };
}
