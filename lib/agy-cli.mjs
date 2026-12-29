import { spawnSync } from 'node:child_process';
import { asRecord, asString, asNumber } from './decode.mjs';
import { resetMs } from './usage-reading.mjs';

export const AGY_SEAT_COMMANDS = {
  first: 'agy --dangerously-skip-permissions --output-format stream-json{M} -p "$(cat {P})"',
  next: 'agy --dangerously-skip-permissions --output-format stream-json{M} --conversation {SID} -p "$(cat {P})"',
  firstById: 'agy --dangerously-skip-permissions --output-format stream-json{M} --conversation {SID} -p "$(cat {P})"',
  nextById: 'agy --dangerously-skip-permissions --output-format stream-json{M} --conversation {SID} -p "$(cat {P})"',
  mflag: ' --model ',
};
export const AGY_INSTALL_URL = 'https://antigravity.google/cli/install.sh';
export const AGY_INSTALL_COMMAND = `curl -fsSL ${AGY_INSTALL_URL} | bash`;
export const selectGeminiDriver = (exists, env = process.env) =>
  exists('agy') ? 'agy' : env.GEMINI_API_KEY && exists('gemini') ? 'gemini' : null;

export function agyCommand(args, env = process.env) {
  return spawnSync('agy', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 8000, maxBuffer: 1024 * 1024 });
}

const GEMINI_GROUP = 'Gemini Models';
const PARTNER_GROUP = 'Claude and GPT models';
const WINDOW_NAMES = new Map([['5h', '5h'], ['weekly', '7d']]);

export function agyModelGroup(model = '') {
  if (!model || /^gemini(?:-|$)/i.test(model)) return GEMINI_GROUP;
  if (/^(?:claude|gpt)-/i.test(model)) return PARTNER_GROUP;
  return null;
}

function usageWindow(bucket, window, now) {
  const fraction = asNumber(bucket?.remaining_fraction);
  const known = WINDOW_NAMES.has(window);
  const usedPct = known && fraction != null && Number.isFinite(fraction) && fraction >= 0 && fraction <= 1
    ? Number(((1 - fraction) * 100).toFixed(6)) : null;
  const reset = asString(bucket?.reset_time);
  const resetsAt = known && reset && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(reset) && Number.isFinite(Date.parse(reset)) ? reset : null;
  return { name: WINDOW_NAMES.get(window) || 'Unknown window', usedPct, resetsAt, observedAt: now };
}

// Decode only the captured command envelope; token counters and response prose are not quota.
export function decodeAgyUsage(stdout, { model = '', now = Date.now() } = {}) {
  let envelope;
  try { envelope = asRecord(JSON.parse(stdout)); } catch { return null; }
  const command = asRecord(envelope?.command);
  const data = asRecord(command?.data);
  if (envelope?.status !== 'SUCCESS' || command?.name !== 'usage' || !Array.isArray(data?.groups)) return null;
  const quotaGroup = agyModelGroup(model);
  const groups = data.groups.map(asRecord).filter(group => group?.name === quotaGroup);
  const buckets = groups.length === 1 && Array.isArray(groups[0].buckets) ? groups[0].buckets.map(asRecord).filter(Boolean) : [];
  const windows = [...WINDOW_NAMES.keys()].map(window => {
    const matches = buckets.filter(bucket => bucket.window === window);
    return usageWindow(matches.length === 1 ? matches[0] : null, window, now);
  });
  for (const bucket of buckets) if (!WINDOW_NAMES.has(bucket.window)) windows.push(usageWindow(null, '', now));
  return { kind: 'windows', quotaGroup, plan: null, windows };
}

// Both active windows constrain the seat. An unknown reset cannot be replaced by the other reset.
export function agyQuotaStatus(row, now = Date.now()) {
  const windows = row.windows || [];
  const live = windows.filter(w => w.resetsAt == null || resetMs(w.resetsAt) > now);
  const spent = live.filter(w => Number.isFinite(w.usedPct) && w.usedPct >= 100);
  if (row.ok && spent.length) {
    const resets = spent.map(w => resetMs(w.resetsAt));
    return { state: 'exhausted', resetAt: resets.every(t => t != null && Number.isFinite(t)) ? Math.max(...resets) : null };
  }
  const complete = row.ok && row.quotaGroup && windows.length === 2 && live.length === 2
    && ['5h', '7d'].every(name => live.some(w => w.name === name && Number.isFinite(w.usedPct) && w.usedPct >= 0 && w.usedPct < 100));
  return { state: complete ? 'available' : 'unknown', resetAt: null };
}

// Only agy's public commands inspect its login. No credential or keychain files are opened.
export async function agyProbe(env = process.env, { run = args => agyCommand(args, env), model = '', now = Date.now() } = {}) {
  const base = { provider: 'agy', label: 'Gemini', kind: 'windows', via: 'agy usage --json',
    plan: null, remainingPct: null, resetTime: null, windows: [], quotaGroup: agyModelGroup(model), signedIn: null };
  const status = await run(['login', '--status']);
  if (status.error || status.status !== 0) {
    const reason = status.error?.code === 'ENOENT' ? 'not_installed' : !status.error && status.status === 1 ? 'not_logged_in' : 'probe_failed';
    return { ...base, ok: false, signedIn: reason === 'not_logged_in' ? false : null, reason,
      error: reason === 'not_logged_in' ? 'authentication required — run agy login' : reason === 'not_installed' ? 'agy CLI not installed' : 'agy login status failed or timed out' };
  }
  const usage = await run(['usage', '--json']);
  const decoded = !usage.error && usage.status === 0 ? decodeAgyUsage(usage.stdout, { model, now }) : null;
  if (!decoded) return { ...base, ok: false, signedIn: true, reason: 'usage_unavailable',
    error: 'agy usage command failed or returned an unrecognized response', detail: 'Signed in; quota unknown. Plan and account unknown.' };
  return { ...base, ...decoded, ok: true, signedIn: true,
    reason: agyQuotaStatus({ ...decoded, ok: true }, now).state === 'unknown' ? 'quota_unknown' : null };
}
