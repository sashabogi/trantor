// #17965: the guardian's status in the few numbers a machine heartbeat carries.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const STALE_MS = 60_000;
const MODES = new Set(['dry-run', 'enforcing', 'stale', 'off']);
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);
// Program and session names of the largest leftovers: a few short lines of plain text.
function names(value) {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: a heartbeat is external input; this decoder keeps only strings.
  const named = (Array.isArray(value) ? value : []).filter(one => typeof one === 'string')
    .map(one => one.replace(/\p{Cc}/gu, '').slice(0, 120)).filter(Boolean).slice(0, 5);
  return named;
}
function numbers(state) {
  const got = { leftovers: count(state.leftovers), leftoverBytes: count(state.leftoverBytes), stopped24h: count(state.stopped24h) };
  const named = names(state.named);
  if (named.length) got.named = named;
  return got;
}

export function guardianBeat({ bus = process.env.AGENT_BUS_DIR || join(homedir(), '.agent-bus'), now = Date.now() } = {}) {
  let state;
  try { state = JSON.parse(readFileSync(join(bus, 'resource-guardian-status.json'), 'utf8')); }
  catch { return { mode: 'off' }; }
  const mode = now - state.ts > STALE_MS ? 'stale' : state.dryRun ? 'dry-run' : 'enforcing';
  return { mode, ...numbers(state) };
}

/** What the hub keeps of a heartbeat's guardian field; anything else is unknown. */
export function decodeGuardian(value) {
  if (!value || !MODES.has(value.mode)) return null;
  if (value.mode === 'off') return { mode: 'off' };
  return { mode: value.mode, ...numbers(value) };
}

export function guardianLine(value) {
  if (!value) return 'guardian unknown';
  if (value.mode === 'off') return 'guardian not running';
  return `guardian ${value.mode} · leftovers ${value.leftovers} (${(value.leftoverBytes / 1024 ** 3).toFixed(1)} GiB) · stopped in 24 h ${value.stopped24h}${value.named?.length ? ` · ${value.named.join('; ')}` : ''}`;
}
