import { agyQuotaStatus } from "./agy-cli.mjs";
import { isBoundedPark, quotaResetAt, quotaSpent } from './turn-policy.mjs';

export const QUOTA_RECHECK_MS = 3_600_000;
// With no readable balance only a turn can tell whether the wall is gone; five hours is the shortest plan window.
export const QUOTA_BLIND_MS = 5 * QUOTA_RECHECK_MS;
const LONGEST_PAUSE_MS = 8 * QUOTA_RECHECK_MS;
const pause = tries => Math.min(QUOTA_RECHECK_MS * 2 ** (tries || 0), LONGEST_PAUSE_MS);
// A seat names its provider by the model it runs; a balance row names the plan.
const PLAN = { openai: 'codex', anthropic: 'claude', zhipu: 'zai', glm: 'zai' };
const NEVER = Number.MAX_SAFE_INTEGER;
const knownReset = park => Number.isFinite(park?.until) && park.until > 0 && park.until < NEVER;

export function restorePark(releaseState) {
  const park = releaseState?.parkState;
  if (park?.reason === 'exhausted') return { ...park, until: knownReset(park) ? park.until : NEVER };
  return knownReset(park) && park.until > Date.now() ? park : null;
}

export function nextPark(previous, { reason, resetAt = 0, estimate = false, windowMs = 0, evidence = '', held = 0 }, now = Date.now()) {
  const renewed = previous?.reason === reason;
  const bounded = isBoundedPark(reason) && windowMs > 0;
  // A renewal without new reset evidence must not erase an existing future deadline.
  const reset = resetAt > now ? resetAt : renewed && knownReset(previous) && previous.until > now ? previous.until : NEVER;
  const state = { reason, until: bounded ? now + windowMs : reset, evidence, held, ts: now, failedAt: now, bounded };
  if (renewed) {
    state.ts = previous.ts;
    if (previous.continuation) state.continuation = previous.continuation;
    if (previous.tries) state.tries = previous.tries;
    if (previous.notifiedContracts) state.notifiedContracts = previous.notifiedContracts;
  }
  // A date from a balance reading is only the best guess so far: a later reading may end the wait sooner.
  if (knownReset(state) && (resetAt > now ? estimate : previous?.estimate)) state.estimate = true;
  if (reason === 'exhausted') state.quotaCheckAt = now + pause(state.tries);
  return state;
}

export function quotaCheckDue(park, now = Date.now()) {
  if (park?.reason !== 'exhausted') return NEVER;
  const scheduled = Number.isFinite(park.quotaCheckAt) ? park.quotaCheckAt : now;
  return Math.min(park.until, scheduled, now + LONGEST_PAUSE_MS);
}

const lastFailure = park => park.failedAt ?? park.ts;

function fresh(reading, park, now) {
  if (reading.stale || reading.ok === false) return false;
  if (reading.observedAt == null) return true; // Direct provider responses have no cache timestamp.
  return Number.isFinite(reading.observedAt) && reading.observedAt >= lastFailure(park)
    && reading.observedAt <= now && now - reading.observedAt <= QUOTA_RECHECK_MS;
}

function hasRoom(row, park, now) {
  if (!row.ok || !fresh(row, park, now)) return false;
  if (row.provider === 'agy' && agyQuotaStatus(row, now).state !== 'available') return false;
  if (row.kind === 'windows') return row.windows?.length > 0 && row.windows.every(w =>
    fresh(w, park, now) && !w.locked && Number.isFinite(w.usedPct) && w.usedPct >= 0 && w.usedPct < 100);
  if (row.kind === 'quota') return Number.isFinite(row.remainingPct) && row.remainingPct > 0;
  if (row.kind === 'prepaid') return row.available !== false && Number.isFinite(row.remaining) && row.remaining > 0;
  return false;
}

const says = row => row.kind === 'windows' ? !!row.windows?.some(w => w.locked || Number.isFinite(w.usedPct))
  : Number.isFinite(row.kind === 'prepaid' ? row.remaining : row.remainingPct);

// Another machine's row or another account's row is never evidence. The account of a seat that names the plan
// differently cannot be compared, so its row is reason enough for one attempt, but it never sets a date.
function ownRow(row, { provider, machine, subject }) {
  if (row.provider !== (PLAN[provider] || provider) || (row.machine && row.machine !== machine)) return false;
  return row.provider !== provider || !subject || !row.subject || row.subject === subject;
}

const sameAccount = (row, { subject }) => !subject || !row.subject || row.subject === subject;

/// When the seat's own spent plan starts again by these rows, 0 when they do not say.
export const resetByBalance = (rows, seat, now = Date.now()) =>
  quotaResetAt((Array.isArray(rows) ? rows : []).filter(row => ownRow(row, seat) && sameAccount(row, seat)), now);

// #19040: "too many requests" on a plan with quota left is about the pace, so the seat waits a little and tries again.
const BRAKE_MS = [60_000, 120_000, 300_000, 600_000];

/// The wait before try number `tries` + 1, or 0 when the plan itself is used up. `named` is the end the CLI gave.
export function shortBrake({ tries, rows, seat, named = 0 }, now = Date.now()) {
  const own = (Array.isArray(rows) ? rows : []).filter(row => ownRow(row, seat) && sameAccount(row, seat));
  const asked = Math.max(0, named - now);
  if (quotaSpent(own, now) || asked > BRAKE_MS.at(-1)) return { wait: 0, used: null };
  const used = own.flatMap(row => row.windows || []).map(w => w.usedPct).filter(Number.isFinite);
  return { wait: Math.max(asked, BRAKE_MS[Math.min(tries, BRAKE_MS.length - 1)]), used: used.length ? Math.max(...used) : null };
}

export function brakeText({ wait, used }) {
  const minutes = Math.max(1, Math.round(wait / 60_000));
  const plan = used === null ? "how much of the plan is left could not be read" : `the plan still has quota (${Math.round(used)}% used)`;
  return `too many requests at the provider for the moment; ${plan}. Waiting ${minutes} minute${minutes === 1 ? "" : "s"}, then going on by itself`;
}

// `retry` is the same park with one attempt allowed: a reading is a reason to try, only a turn that ran ends the wait.
export async function reviewQuotaPark(park, { readBalances, now = Date.now, ...seat }) {
  if (park?.reason !== 'exhausted') return { park };
  const at = now();
  if (knownReset(park) && park.until <= at) return { park: null, why: 'provider quota reset reached' };
  if (quotaCheckDue(park, at) > at) return { park };
  let rows;
  try { rows = await readBalances(); } catch { rows = []; }
  const own = (Array.isArray(rows) ? rows : []).filter(row => ownRow(row, seat));
  const room = own.length > 0 && own.every(row => hasRoom(row, park, now()));
  const blind = !own.some(row => fresh(row, park, now()) && says(row)) && at - lastFailure(park) >= QUOTA_BLIND_MS;
  if (knownReset(park) ? park.estimate && room : room || blind) {
    const tries = (park.tries || 0) + 1;
    return { park: null, retry: { ...park, trial: true, tries, quotaCheckAt: now() + pause(tries) },
      why: room ? 'fresh provider balance on this machine shows room' : 'no balance to read, so one attempt decides' };
  }
  const next = { ...park, quotaCheckAt: now() + QUOTA_RECHECK_MS };
  if (knownReset(park) && !park.estimate) return { park: next };
  const reset = resetByBalance(own.filter(row => fresh(row, park, now())), seat, now());
  if (reset) return { park: { ...next, until: reset, estimate: true } };
  return { park: { ...next, until: knownReset(park) ? park.until : NEVER } };
}

const when = at => `${new Date(at).toLocaleString()} (${new Date(at).toISOString()})`;

export function parkDescription(park, now = Date.now(), revive = '') {
  const wait = knownReset(park) ? ` until ${when(park.until)}`
    : park.reason === 'exhausted' ? `, reset unknown; balance recheck by ${when(quotaCheckDue(park, now))}`
      : ' until manual revival';
  return `parked (${park.reason})${wait}${revive ? `; \`${revive}\` starts it now` : ''}`;
}

export function parkReceipt(park, message, session, held = true, now = Date.now(), revive = '') {
  if (!park || !message.id || !message.from || message.from === session || message.from.startsWith('hub:')) return null;
  const key = `${message.from}:${message.id}`;
  if (park.notifiedContracts?.includes(key)) return null;
  return { key, payload: { to: message.from, re: message.id, kind: 'receipt',
    key: `park-contract:${session}:${key}`, text: `${session} ${parkDescription(park, now, revive)}; contract ${held ? 'held for delivery' : 'not held'}.` } };
}

export function recordParkReceipt(park, key) {
  return { ...park, notifiedContracts: [...(park.notifiedContracts || []), key] };
}
