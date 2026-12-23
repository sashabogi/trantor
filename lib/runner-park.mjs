import { isBoundedPark, quotaResetAt } from './turn-policy.mjs';

export const QUOTA_RECHECK_MS = 3_600_000;
const NEVER = Number.MAX_SAFE_INTEGER;
const knownReset = park => Number.isFinite(park?.until) && park.until > 0 && park.until < NEVER;

export function restorePark(releaseState) {
  const park = releaseState?.parkState;
  return park?.reason === 'exhausted' ? { ...park, until: knownReset(park) ? park.until : NEVER } : null;
}

export function nextPark(previous, { reason, resetAt = 0, windowMs = 0, evidence = '', held = 0 }, now = Date.now()) {
  const renewed = previous?.reason === reason;
  const bounded = isBoundedPark(reason) && windowMs > 0;
  // A renewal without new reset evidence must not erase an existing future deadline.
  const reset = resetAt > now ? resetAt : renewed && knownReset(previous) && previous.until > now ? previous.until : NEVER;
  const state = { reason, until: bounded ? now + windowMs : reset, evidence, held, ts: now, bounded };
  if (renewed) {
    state.ts = previous.ts;
    if (previous.continuation) state.continuation = previous.continuation;
    if (previous.notifiedContracts) state.notifiedContracts = previous.notifiedContracts;
  }
  if (reason === 'exhausted') state.quotaCheckAt = now + QUOTA_RECHECK_MS;
  return state;
}

export function quotaCheckDue(park, now = Date.now()) {
  if (park?.reason !== 'exhausted') return NEVER;
  const scheduled = Number.isFinite(park.quotaCheckAt) ? park.quotaCheckAt : now;
  return Math.min(park.until, scheduled, now + QUOTA_RECHECK_MS);
}

function fresh(reading, park, now) {
  if (reading.stale || reading.ok === false) return false;
  if (reading.observedAt == null) return true; // Direct provider responses have no cache timestamp.
  return Number.isFinite(reading.observedAt) && reading.observedAt >= park.ts
    && reading.observedAt <= now && now - reading.observedAt <= QUOTA_RECHECK_MS;
}

function hasRoom(row, park, now) {
  if (!row.ok || !fresh(row, park, now)) return false;
  if (row.kind === 'windows') return row.windows?.length > 0 && row.windows.every(w =>
    fresh(w, park, now) && !w.locked && Number.isFinite(w.usedPct) && w.usedPct >= 0 && w.usedPct < 100);
  if (row.kind === 'quota') return Number.isFinite(row.remainingPct) && row.remainingPct > 0;
  if (row.kind === 'prepaid') return row.available !== false && Number.isFinite(row.remaining) && row.remaining > 0;
  return false;
}

// readBalances queries this machine directly; an explicit foreign machine row is never evidence.
export async function reviewQuotaPark(park, { readBalances, provider, machine, now = Date.now }) {
  if (park?.reason !== 'exhausted') return { park };
  const at = now();
  if (knownReset(park) && park.until <= at) return { park: null, why: 'provider quota reset reached' };
  if (quotaCheckDue(park, at) > at) return { park };
  let rows;
  try { rows = await readBalances(); } catch { rows = []; }
  const own = (Array.isArray(rows) ? rows : []).filter(row => row.provider === provider && (!row.machine || row.machine === machine));
  if (!knownReset(park) && own.length && own.every(row => hasRoom(row, park, now()))) {
    return { park: null, why: 'fresh provider balance on this machine shows room' };
  }
  const reset = knownReset(park) ? park.until : quotaResetAt(own.filter(row => fresh(row, park, now())), now());
  return { park: { ...park, until: reset || NEVER, quotaCheckAt: now() + QUOTA_RECHECK_MS } };
}

export function parkDescription(park, now = Date.now()) {
  const until = knownReset(park) ? new Date(park.until).toISOString()
    : park.reason === 'exhausted' ? `reset unknown; balance recheck by ${new Date(quotaCheckDue(park, now)).toISOString()}`
      : 'manual revival';
  return `parked (${park.reason}) until ${until}`;
}

export function parkReceipt(park, message, session, held = true, now = Date.now()) {
  if (!park || !message.id || !message.from || message.from === session || message.from.startsWith('hub:')) return null;
  const key = `${message.from}:${message.id}`;
  if (park.notifiedContracts?.includes(key)) return null;
  return { key, payload: { to: message.from, re: message.id, kind: 'receipt',
    key: `park-contract:${session}:${key}`, text: `${session} ${parkDescription(park, now)}; contract ${held ? 'held for delivery' : 'not held'}.` } };
}

export function recordParkReceipt(park, key) {
  return { ...park, notifiedContracts: [...(park.notifiedContracts || []), key] };
}
