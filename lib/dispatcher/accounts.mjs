// Dispatcher accounts: pure accounting operations.
// binding provider subjects to opaque account IDs, window freshness, the shared protected
// reserve, the admission inequality, watermark-less epochs, daily/reset rollover, escrow.
// Accounting callers pass nowMs. USD is integer microdollars, quota millionths; unknown stays null.

import { createHash, createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { kimiCredentialPath } from '../kimi-credential-path.mjs';

// Stable IDs and internal key fingerprints become subjects; credentials never leave the reader.
// no zod here: lib/balances.mjs pulls this into the hook snapshot, which ships no node_modules (#14754)
// SAFETY: loginId comes from credential JSON or public caller input; reject non-strings before hashing.
// oxlint-disable-next-line anti-slop/no-runtime-typeof
const isLoginId = value => typeof value === 'string' && value.length >= 1 && value.length <= 512
  && value === value.trim() && !value.includes('@');
export function providerSubject({ provider, loginId }) {
  if (!isLoginId(loginId) || !provider) return null;
  return `s-${createHash('sha256').update(`${provider}\u0000${loginId}`).digest('hex').slice(0, 32)}`;
}

function loginFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return null; }
}

function oneLoginId(values) {
  const ids = [...new Set(values.filter(value => value != null && value !== ''))];
  return ids.length === 1 ? ids[0] : null;
}

function tokenIdentity(token) {
  // SAFETY: access_token is untrusted credential JSON; only strings can be JWT-decoded.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  if (typeof token !== 'string') return null;
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()); }
  catch { return null; }
}

function credentialLogin(key) {
  // SAFETY: key can come from untrusted credential JSON; never coerce non-strings into a login.
  // oxlint-disable-next-line anti-slop/no-runtime-typeof
  return typeof key === 'string' && key.length > 0 ? `key:${createHash('sha256').update(key).digest('hex')}` : null;
}

export function readProviderIdentity({ provider, home = homedir(), env = process.env }) {
  let loginId = null;
  const keyNames = { zai: ['ZAI_API_KEY', 'GLM_API_KEY'], kimi: ['KIMI_API_KEY'],
    deepseek: ['DEEPSEEK_API_KEY'], openrouter: ['OPENROUTER_API_KEY'],
    moonshot: ['MOONSHOT_API_KEY'], qwen: ['QWEN_API_KEY'] };
  const key = (keyNames[provider] || []).map(name => env[name]).find(Boolean);
  if (provider === 'kimi') {
    const auth = [kimiCredentialPath(home), join(home, '.kimi', 'credentials', 'kimi-code.json')].map(loginFile)
      .find(value => value?.access_token);
    if (auth) {
      const token = tokenIdentity(auth.access_token);
      const ids = [auth.user_id, auth.userId, auth.user?.id, token?.user_id].filter(value => value != null && value !== '');
      loginId = ids.length ? oneLoginId(ids) : token?.sub;
    } else if (key) {
      loginId = credentialLogin(key);
    }
  } else if (key) {
    loginId = credentialLogin(key);
  } else if (provider === 'codex') {
    const auth = loginFile(join(env.CODEX_HOME || join(home, '.codex'), 'auth.json'));
    if (!auth?.OPENAI_API_KEY && auth?.tokens?.access_token) {
      loginId = auth.tokens.account_id || tokenIdentity(auth.tokens.id_token)?.sub;
    }
  } else if (provider === 'claude') {
    if (!env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN) {
      const auth = loginFile(join(env.CLAUDE_CONFIG_DIR || join(home, '.claude'), '.credentials.json'));
      const config = loginFile(env.CLAUDE_CONFIG_DIR ? join(env.CLAUDE_CONFIG_DIR, '.claude.json') : join(home, '.claude.json'));
      loginId = oneLoginId([auth?.claudeAiOauth?.accountUuid, config?.oauthAccount?.accountUuid]);
    }
  } else if (provider === 'agy') {
    loginId = null; // agy exposes no documented stable account id; never inspect its credentials.
  } else {
    const auth = loginFile(join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'auth.json'));
    const names = provider === 'zai' ? ['zai', 'zai-coding-plan'] : [provider];
    const entries = names.map(name => auth?.[name]).filter(Boolean);
    if (entries.length === 1) {
      const ids = [entries[0].userId, entries[0].user_id, entries[0].accountId].filter(value => value != null && value !== '');
      loginId = ids.length ? oneLoginId(ids) : credentialLogin(entries[0].key);
    }
  }
  const subject = providerSubject({ provider, loginId });
  return { provider, subject, reason: subject ? null : `subject_unavailable:${provider}` };
}

export function runnerAccountIdentity({ harness, model = '', ...options }) {
  const selected = harness === 'opencode' ? model.split('/')[0] : harness;
  const provider = ({ glm: 'zai', dsh: 'deepseek', 'zai-coding-plan': 'zai' })[selected] || selected;
  return readProviderIdentity({ ...options, provider });
}

const compare = (a, b) => Buffer.compare(Buffer.from(String(a)), Buffer.from(String(b)));

// An account ID is a hub-scoped opaque ID derived from a stable provider subject — never the
// subject, key, email or token hash itself. Same (org, provider, subject) always maps to the
// same account; different subjects never merge, even on one provider or one machine.
export function accountId({ org, provider, subject }) {
  return `a-${createHash('sha256').update(`${String(org)}\u0000${String(provider)}\u0000${String(subject)}`).digest('hex').slice(0, 24)}`;
}

// Bind observed provider subjects to accounts (§2 Snapshot.accounts, §5). Bindings from several
// machines that share one login dedupe to ONE account; distinct subjects stay distinct accounts.
// A binding without a usable subject is ambiguous and stays unmapped — display-only, never a
// fresh allowance. Orchestrator registrations only COUNT here; they never mint new accounts.
export function bindAccounts({ org, bindings = [], orchestrators = [] }) {
  const bySubject = new Map();
  const unmapped = [];
  let unmappedSeq = 0;
  for (const binding of bindings) {
    const provider = String(binding?.provider || '');
    const subject = binding?.subject == null ? '' : String(binding.subject);
    if (!provider || !subject) {
      unmapped.push({ id: `unmapped-${provider || 'none'}-${++unmappedSeq}`, provider,
        bindingRevision: String(binding?.bindingRevision || ''), status: 'unmapped',
        orchestratorCount: 0, windows: [] });
      continue;
    }
    const id = accountId({ org, provider, subject });
    const existing = bySubject.get(`${provider}\u0000${subject}`);
    if (existing) {
      existing.machines.add(String(binding?.machine || ''));
      continue;
    }
    bySubject.set(`${provider}\u0000${subject}`, { id, provider, subject,
      bindingRevision: String(binding?.bindingRevision || ''), status: 'verified',
      orchestratorCount: 0, windows: [], machines: new Set([String(binding?.machine || '')]) });
  }
  const orchestratorCounts = new Map();
  for (const registration of orchestrators) {
    const key = String(registration?.accountId || '');
    if (key) orchestratorCounts.set(key, (orchestratorCounts.get(key) || 0) + 1);
  }
  const accounts = [...bySubject.values()].map((account) => ({
    id: account.id, provider: account.provider, bindingRevision: account.bindingRevision,
    status: account.status, orchestratorCount: orchestratorCounts.get(account.id) || 0,
    windows: [], machines: [...account.machines], subject: account.subject,
  }));
  accounts.sort((a, b) => compare(a.id, b.id));
  unmapped.sort((a, b) => compare(a.id, b.id));
  return { accounts, unmapped };
}

export function resolveSeatAccount({ identity, accounts }) {
  const provider = identity?.provider || 'unknown';
  if (!/^s-[a-f0-9]{32}$/.test(identity?.subject)) {
    return { accountId: null, reason: `subject_unavailable:${provider}` };
  }
  const matching = accounts.filter(account => account.status === 'verified'
    && account.provider === provider && account.subject === identity.subject);
  if (matching.length !== 1) return { accountId: null,
    reason: `${matching.length ? 'subject_ambiguous' : 'subject_unmatched'}:${provider}` };
  return { accountId: matching[0].id, reason: null };
}

// Freshness of a remaining observation (§5: admission uses a shorter balance TTL than display).
// A null value stays unknown regardless of age — Number(null) must never read as a zero balance.
// A source-declared status wins; an ok observation older than the TTL is stale by age.
export function observationFreshness(observation, { nowMs, ttlMs }) {
  const status = observation?.status || 'unknown';
  if (observation?.value == null) return { fresh: false, status: 'unknown' };
  if (status !== 'ok') return { fresh: false, status };
  const observedAtMs = Number(observation.observedAtMs);
  if (!Number.isFinite(observedAtMs)) return { fresh: false, status: 'unknown' };
  if (nowMs - observedAtMs > ttlMs) return { fresh: false, status: 'stale' };
  return { fresh: true, status: 'ok' };
}

// The shared protected reserve (§5). One reserve per account/window no matter how many
// orchestrators are registered — they share it, none of them stack it; an account with no
// registered orchestrator holds none. Subscriptions reserve a fraction of full capacity; prepaid
// reserves max(fraction × daily limit, floor), capped by the allowance and the cash balance.
export function protectedReserve({ window, policy, orchestratorCount }) {
  if (!window) return null;
  if (!Number.isFinite(Number(orchestratorCount)) || orchestratorCount < 1) return 0;
  const ppm = Number(policy?.reserveFractionPpm) || 0;
  const fractionOf = (amount) => Math.floor((Number(amount) * ppm) / 1e6);
  const windowCapacity = window.capacity == null ? null : Number(window.capacity);
  if (window.unit === 'usdMicros') {
    const floor = Number(policy?.prepaidReserveFloorMicros) || 0;
    if (windowCapacity == null) return null;
    const reserve = Math.max(fractionOf(windowCapacity), floor);
    const caps = [windowCapacity];
    if (window.remaining?.value != null && window.remaining.status === 'ok') {
      caps.push(Math.max(0, Number(window.remaining.value)));
    }
    return Math.min(reserve, ...caps);
  }
  if (windowCapacity == null) return null;
  return fractionOf(windowCapacity);
}

// The single active escrow override for one account/window (§5). Operator repair grants a
// signed, expiring, amount-limited allowance charged to one specified real/shared escrow pool;
// it can never mint per-seat pools, so only ONE bounded override is active per deficit — older
// overlapping ones are superseded and debit nothing.
export function activeOverride({ overrides = [], accountId: id, windowId, nowMs }) {
  const matching = overrides.filter((o) => String(o?.accountId) === String(id)
    && String(o?.windowId) === String(windowId)
    && Number(o?.expiresAtMs) > nowMs
    && String(o?.approvalId || '') !== '');
  if (!matching.length) return null;
  matching.sort((a, b) => (Number(b.expiresAtMs) - Number(a.expiresAtMs)) || compare(a.id, b.id));
  return matching[0];
}

// Escrow debits per pool: each active override debits exactly its own named pool (§5, D4).
export function escrowDebits({ overrides = [], nowMs }) {
  const debits = new Map();
  for (const override of overrides) {
    if (Number(override?.expiresAtMs) <= nowMs || String(override?.approvalId || '') === '') continue;
    const pool = String(override.escrowPoolId);
    debits.set(pool, (debits.get(pool) || 0) + (Number(override?.amount) || 0));
  }
  return [...debits.entries()].sort((a, b) => compare(a[0], b[0]))
    .map(([escrowPoolId, amount]) => ({ escrowPoolId, amount }));
}

// Admission for one window (§5): fresh remaining - protected reserve - unreflected liability
// >= new max liability. Orchestrator-bound admissions may draw the protected portion; ordinary
// crew attempts may not. Unmapped account, stale/unknown balance, missing reset on a limited
// window and unknown price each defer with their own reason; available never goes negative.
export function windowAdmission({ window, account, policy, nowMs, orchestrator = false, maxLiability, overrides = [] }) {
  const reasons = [];
  if (!window || !account) return { admit: false, available: 0, reserve: 0, reasons: ['window_missing'] };
  if (account.status !== 'verified') reasons.push('account_unmapped');
  const freshness = observationFreshness(window.remaining, { nowMs, ttlMs: Number(policy?.balanceTtlMs) || 0 });
  if (!freshness.fresh) {
    reasons.push(freshness.status === 'unknown' ? 'balance_unknown' : `balance_${freshness.status}`);
  }
  const remaining = window.remaining?.value == null ? null : Number(window.remaining.value);
  const reserve = protectedReserve({ window, policy, orchestratorCount: account.orchestratorCount });
  if (reserve == null && account.orchestratorCount > 0) reasons.push('reserve_unknown');
  if (maxLiability == null) reasons.push('price_unknown');
  const limited = window.kind === 'quota';
  if (limited && window.resetsAtMs == null) reasons.push('reset_missing');
  const held = Number(window.heldLiability) || 0;
  const override = activeOverride({ overrides, accountId: account.id, windowId: window.id, nowMs });
  const overrideAmount = override ? Number(override.amount) || 0 : 0;
  let available = null;
  if (remaining != null && reserve != null) {
    available = Math.max(0, remaining - (orchestrator ? 0 : reserve) - held + overrideAmount);
  }
  const admit = reasons.length === 0 && available != null && maxLiability != null && available >= maxLiability;
  if (!admit && reasons.length === 0 && maxLiability != null && available != null) reasons.push('insufficient');
  return { admit, available: available == null ? null : available, reserve: reserve || 0,
    override: override ? { id: override.id, escrowPoolId: override.escrowPoolId, amount: overrideAmount } : null,
    reasons: [...new Set(reasons)] };
}

// All-or-nothing admission across every window a charge set touches (§5, D3): reserve every
// required window or defer all of them. Charges on the same window sum before the check so one
// plan cannot double-book its own proposals; unit mismatches never add dollars to quota shares.
export function admitCharges({ accounts, charges, policy, nowMs, orchestrator = false, overrides = [] }) {
  const windows = new Map();
  for (const account of accounts || []) {
    for (const window of account.windows || []) windows.set(`${account.id}\u0000${window.id}`, { window, account });
  }
  const needed = new Map();
  for (const charge of charges || []) {
    const key = `${String(charge?.accountId)}\u0000${String(charge?.windowId)}`;
    const entry = needed.get(key) || { key, accountId: String(charge?.accountId), windowId: String(charge?.windowId),
      unit: charge?.unit, estimate: 0, maxLiability: 0, priceKnown: true };
    if (charge?.estimate == null || charge?.maxLiability == null) entry.priceKnown = false;
    if (entry.unit == null) entry.unit = charge?.unit;
    else if (String(entry.unit) !== String(charge?.unit)) entry.unit = 'mismatch';
    entry.estimate += Number(charge?.estimate) || 0;
    entry.maxLiability += Number(charge?.maxLiability) || 0;
    needed.set(key, entry);
  }
  const results = [];
  const reasons = [];
  for (const entry of needed.values()) {
    const target = windows.get(entry.key);
    if (!target) { reasons.push('window_unknown'); results.push({ ...entry, admit: false, reasons: ['window_unknown'] }); continue; }
    const { window, account } = target;
    if (entry.unit === 'mismatch' || String(entry.unit) !== String(window.unit)) {
      reasons.push('unit_mismatch');
      results.push({ ...entry, windowId: window.id, admit: false, reasons: ['unit_mismatch'] });
      continue;
    }
    const result = windowAdmission({ window, account, policy, nowMs, orchestrator,
      maxLiability: entry.priceKnown ? entry.maxLiability : null, overrides });
    results.push({ ...entry, windowId: window.id, ...result });
    if (!result.admit) reasons.push(...result.reasons);
  }
  const admit = results.length > 0 && results.every((result) => result.admit);
  return { admit, results, reasons: [...new Set(reasons)] };
}

// ---- watermark-less epochs (§5) ---------------------------------------------------------------

// U over the requests since the anchor: a settled request keeps its accounted charge; an
// unresolved one contributes the larger of known usage and its still-unresolved upper bound
// (unknown retains its bound). Every request appears once; replacements are the caller's
// resolved per-request values (spend.mjs never sums a request's estimate and its billing twice).
export function epochUsage(requests = []) {
  let usage = 0;
  let unresolvedUpperBounds = 0;
  let reconciled = true;
  for (const request of requests) {
    const upper = Number(request?.upperBound);
    if (request?.settled) {
      const accounted = request.accountedCharge == null ? (Number.isFinite(upper) ? upper : null) : Number(request.accountedCharge);
      if (accounted == null) { usage = null; } else if (usage != null) usage += accounted;
    } else {
      reconciled = false;
      const known = Number(request?.knownUsage);
      if (!Number.isFinite(upper)) { usage = null; continue; }
      const contribution = Number.isFinite(known) ? Math.max(known, upper) : upper;
      if (usage != null) usage += contribution;
      unresolvedUpperBounds += upper;
    }
  }
  return { usage, unresolvedUpperBounds, reconciled };
}

// Available before reserve for a watermark-less window: min(R0 - U, latestFreshRemaining -
// unresolvedUpperBounds), clamped at zero. A higher observation never replenishes R0 during the
// epoch — the latest observation only SUBTRACTS, so an unwatermarked refill cannot double-credit.
export function epochAvailability({ anchorRemaining, requests, latestRemaining }) {
  const { usage, unresolvedUpperBounds } = epochUsage(requests);
  const terms = [];
  if (anchorRemaining != null && usage != null) terms.push(Math.max(0, anchorRemaining - usage));
  if (latestRemaining != null) terms.push(Math.max(0, latestRemaining - unresolvedUpperBounds));
  if (!terms.length) return { available: null, usage, unresolvedUpperBounds };
  return { available: Math.min(...terms), usage, unresolvedUpperBounds };
}

// A new anchor requires every request reconciled AND a fresh observation known to include their
// billing, or a PROVED provider reset with old liabilities separately carried (§5, D17). A
// missing proof keeps the conservative epoch — defer, never guess capacity back.
export function canReanchor({ requests, observation, resetProof }) {
  const { reconciled } = epochUsage(requests);
  const observationCovers = observation?.status === 'ok' && observation?.value != null
    && observation.observedAtMs != null && Number.isFinite(Number(observation.observedAtMs));
  if (reconciled && observationCovers) return { reanchor: true, reason: 'settled_and_observed' };
  if (resetProof?.proved && resetProof?.oldLiabilitiesCarried === true) {
    return { reanchor: true, reason: 'proved_reset' };
  }
  return { reanchor: false, reason: reconciled ? 'observation_not_covering' : 'requests_unreconciled' };
}

// ---- daily windows, reset and boundary holds (§5.6, D17) --------------------------------------

const DAY_MS = 86400e3;

function civilDay(ms, timeZone) {
  const formatter = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return formatter.format(new Date(ms));
}

// The daily window for an instant in a zone (§5: UTC calendar days by default; a time-zone
// change takes effect at the next boundary). The window id names zone + civil date so a zone
// switch mid-day cannot mint a second allowance for the same civil date.
export function dailyWindow({ nowMs, timeZone = 'UTC' }) {
  const date = civilDay(nowMs, timeZone);
  const dayIndex = Math.floor(nowMs / DAY_MS);
  return {
    id: `daily:${timeZone}:${date}`,
    startsAtMs: timeZone === 'UTC' ? dayIndex * DAY_MS : null,
    resetsAtMs: timeZone === 'UTC' ? (dayIndex + 1) * DAY_MS : null,
    date,
    timeZone,
  };
}

// A zone change takes effect at the next boundary and cannot create a second allowance for the
// current day (§2 Policy defaults): the debited window keeps running — same civil date, or the
// window is simply still open. Only a genuinely crossed boundary starts the next window.
export function zoneChangeKeepsAllowance({ window, newTimeZone, nowMs }) {
  const current = dailyWindow({ nowMs, timeZone: newTimeZone });
  if (window?.date != null && window.date === current.date) return true;
  return Number.isFinite(Number(window?.resetsAtMs)) && Number(window.resetsAtMs) > nowMs;
}

// Rollover into the next daily window (§5.6): a new day (or a proved provider reset) creates a
// fresh allowance but NEVER clears old leases — unresolved liability carries across, so a reset
// cannot launder an unresolved request into free capacity, and the new allowance cannot
// double-pay work the old window already holds.
export function applyRollover({ window, freshRemaining, capacity, resetsAtMs, nowMs }) {
  return {
    ...window,
    remaining: freshRemaining,
    capacity: capacity ?? window.capacity ?? null,
    resetsAtMs: resetsAtMs ?? null,
    startsAtMs: nowMs,
    heldLiability: Number(window?.heldLiability) || 0,
    accountedThroughEvent: window?.accountedThroughEvent ?? null,
  };
}

// A request that can cross a boundary reserves its max unresolved charge against the next daily
// window too (§5.6). A delayed receipt debits the occurrence day's ledger; a request with an
// UNKNOWN occurrence time holds in BOTH possible days until reconciled — never only the current
// one, and never neither.
export function boundaryHolds({ occurredAtMs, nowMs, timeZone = 'UTC', unresolvedCharge }) {
  const charge = Number(unresolvedCharge) || 0;
  const holds = [];
  const hold = (window) => holds.push({ windowId: window.id, amount: charge });
  if (occurredAtMs == null) {
    hold(dailyWindow({ nowMs: nowMs - DAY_MS, timeZone }));
    hold(dailyWindow({ nowMs, timeZone }));
    return { holds, occurrence: 'unknown' };
  }
  const occurrence = dailyWindow({ nowMs: occurredAtMs, timeZone });
  hold(occurrence);
  if (occurredAtMs <= nowMs && occurrence.date !== dailyWindow({ nowMs, timeZone }).date) {
    hold(dailyWindow({ nowMs, timeZone }));
  }
  return { holds, occurrence: 'known' };
}

// ---- binding-repair evidence (§5.6, D10) --------------------------------------------------------

// A collector identity observation is a signed document: the collector (a hub identity, never the
// seat and never the operator) signs exactly evidenceString() with its trantor Ed25519 key. Same
// discipline as identity.mjs's endorsementString: newline-joined, fixed arity, no field may
// contain a newline. The credential fingerprint inside is internal — no validator result returns it.
const EVIDENCE_SCHEME = 'trantor-evidence-v1';
export const EVIDENCE_FRESH_MS = 5 * 60_000;
const EVIDENCE_SKEW_MS = 120_000;
const HEX64 = /^[0-9a-f]{64}$/i;

export function evidenceString(evidence) {
  return [EVIDENCE_SCHEME, String(evidence?.collectorPubkey ?? ''), String(evidence?.seatId ?? ''),
    String(evidence?.machine ?? ''), String(evidence?.provider ?? ''),
    String(evidence?.billingSubject ?? ''), String(evidence?.toAccountId ?? ''),
    String(evidence?.credentialFingerprint ?? ''), String(evidence?.credentialRevision ?? ''),
    String(evidence?.observedAtMs ?? '')].join('\n');
}

const b64u = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const evidencePubKey = (hex) => createPublicKey({
  key: { kty: 'OKP', crv: 'Ed25519', x: b64u(Buffer.from(hex, 'hex')) }, format: 'jwk' });

// Pure Ed25519 check of the observation's own signature over identity.mjs's raw-hex key format.
function verifyEvidenceSignature(evidence) {
  const pubkey = String(evidence?.collectorPubkey || '');
  if (!HEX64.test(pubkey)) return false;
  try {
    return cryptoVerify(null, Buffer.from(evidenceString(evidence), 'utf8'), evidencePubKey(pubkey),
      Buffer.from(String(evidence?.signature || ''), 'base64'));
  } catch { return false; }
}

// Validate collector evidence and canonical account identity for an account-binding repair
// (§5.6): a signed, 5m-fresh collector observation bound to the seat's credential
// fingerprint/revision, a registered canonical target resolving to the observed subject, and
// unique provider-subject + expected-revision checks against the caller's rows.
export function validateBindingRepairEvidence({ request, evidence, seat, accounts = [], policyVersion,
  activeLeaseSetHash, nowMs, verifySignature = verifyEvidenceSignature }) {
  const finish = (ok, status, code, reasons, extra = {}) => ({ ok, status, code, reasons, evidenceId: evidence?.id ?? null, ...extra });
  const req = (field) => String(request?.[field] ?? '');
  if (!request || !req('idempotencyKey') || !req('expectedBindingRevision') || !req('toAccountId')
    || !req('identityEvidenceId') || !req('expectedPolicyVersion') || !req('reason')
    || request.expectedFromAccountId != null && !String(request.expectedFromAccountId)
    || request.expectedAffectedLeaseSetHash == null) {
    return finish(false, 422, 'schema_invalid', ['request_malformed']);
  }
  if (String(request.outstandingLeaseAction) !== 'stop-settle-reacquire') {
    return finish(false, 422, 'schema_invalid', ['unsupported_lease_action']);
  }
  const fields = ['id', 'collectorPubkey', 'signature', 'seatId', 'machine', 'provider',
    'billingSubject', 'toAccountId', 'credentialFingerprint', 'credentialRevision'];
  if (!evidence || fields.some((f) => !String(evidence[f] ?? '')) || !Number.isFinite(Number(evidence.observedAtMs))
    || Number(evidence.observedAtMs) <= 0) {
    return finish(false, 422, 'schema_invalid', ['evidence_malformed']);
  }
  if (String(evidence.id) !== req('identityEvidenceId')) {
    return finish(false, 422, 'schema_invalid', ['evidence_id_mismatch']);
  }
  if (!verifySignature(evidence)) {
    return finish(false, 422, 'schema_invalid', ['evidence_unverified']);
  }
  const observedAtMs = Number(evidence.observedAtMs);
  if (observedAtMs > nowMs + EVIDENCE_SKEW_MS || nowMs - observedAtMs > EVIDENCE_FRESH_MS) {
    return finish(false, 422, 'schema_invalid', ['evidence_stale']);
  }
  if (String(evidence.seatId) !== String(seat?.seatId ?? '')) {
    return finish(false, 422, 'schema_invalid', ['evidence_seat_mismatch']);
  }
  if (String(evidence.credentialFingerprint) !== String(seat?.credentialFingerprint ?? '')
    || String(evidence.credentialRevision) !== String(seat?.credentialRevision ?? '')) {
    return finish(false, 409, 'credential_changed', ['credential_changed']);
  }
  const target = accounts.find((a) => String(a?.id) === req('toAccountId'));
  if (!target) return finish(false, 422, 'schema_invalid', ['target_not_registered']);
  if (String(target.status) !== 'verified') return finish(false, 422, 'schema_invalid', ['target_not_canonical']);
  if (String(evidence.toAccountId) !== req('toAccountId')) {
    return finish(false, 422, 'schema_invalid', ['evidence_target_mismatch']);
  }
  if (String(evidence.provider) !== String(target.provider ?? '') || String(evidence.billingSubject) !== String(target.subject ?? '')) {
    return finish(false, 422, 'schema_invalid', ['evidence_subject_mismatch']);
  }
  if (request.expectedFromAccountId != null
    && !accounts.some((a) => String(a?.id) === String(request.expectedFromAccountId))) {
    return finish(false, 422, 'schema_invalid', ['source_not_registered']);
  }
  const implicated = accounts.filter((a) => String(a?.id) !== String(target.id)
    && String(a?.provider ?? '') === String(target.provider ?? '')
    && String(a?.subject ?? '') === String(target.subject ?? ''));
  if (implicated.length) {
    return finish(false, 409, 'account_subject_conflict', ['account_subject_conflict'], {
      implicatedAccountIds: [...new Set([String(target.id), ...implicated.map((a) => String(a.id))])].sort(compare),
      seatId: String(seat?.seatId ?? ''),
    });
  }
  if (String(request.expectedBindingRevision) !== String(seat?.bindingRevision ?? '')) {
    return finish(false, 409, 'binding_stale', ['binding_stale']);
  }
  if ((seat?.accountId ?? null) !== (request.expectedFromAccountId ?? null)) {
    return finish(false, 409, 'binding_from_mismatch', ['binding_from_mismatch']);
  }
  if (String(request.expectedPolicyVersion) !== String(policyVersion ?? '')) {
    return finish(false, 409, 'policy_stale', ['policy_stale']);
  }
  if (String(request.expectedAffectedLeaseSetHash) !== String(activeLeaseSetHash ?? '')) {
    return finish(false, 409, 'lease_set_changed', ['lease_set_changed']);
  }
  return finish(true, 200, null, [], {
    repair: {
      idempotencyKey: req('idempotencyKey'),
      seatId: String(seat.seatId),
      fromAccountId: seat.accountId ?? null,
      toAccountId: String(target.id),
      bindingRevision: String(seat.bindingRevision ?? ''),
      identityEvidenceId: String(evidence.id),
      evidenceHash: `sha256:${createHash('sha256').update(evidenceString(evidence)).digest('hex')}`,
      policyVersion: String(policyVersion ?? ''),
      leaseSetHash: String(activeLeaseSetHash ?? ''),
      outstandingLeaseAction: String(request.outstandingLeaseAction),
      reason: req('reason'),
    },
    collectorPubkey: String(evidence.collectorPubkey),
    observedMachine: String(evidence.machine),
    observedAtMs,
  });
}
