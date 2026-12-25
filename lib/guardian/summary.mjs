// #17965: the guardian's status in the few numbers a machine heartbeat carries.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const STALE_MS = 60_000;
const MODES = new Set(['dry-run', 'enforcing', 'stale', 'off']);
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : 0);

export function guardianBeat({ bus = process.env.AGENT_BUS_DIR || join(homedir(), '.agent-bus'), now = Date.now() } = {}) {
  let state;
  try { state = JSON.parse(readFileSync(join(bus, 'resource-guardian-status.json'), 'utf8')); }
  catch { return { mode: 'off' }; }
  const mode = now - state.ts > STALE_MS ? 'stale' : state.dryRun ? 'dry-run' : 'enforcing';
  return { mode, leftovers: count(state.leftovers), leftoverBytes: count(state.leftoverBytes), stopped24h: count(state.stopped24h) };
}

/** What the hub keeps of a heartbeat's guardian field; anything else is unknown. */
export function decodeGuardian(value) {
  if (!value || !MODES.has(value.mode)) return null;
  if (value.mode === 'off') return { mode: 'off' };
  return { mode: value.mode, leftovers: count(value.leftovers), leftoverBytes: count(value.leftoverBytes), stopped24h: count(value.stopped24h) };
}

export function guardianLine(value) {
  if (!value) return 'guardian unknown';
  if (value.mode === 'off') return 'guardian not running';
  return `guardian ${value.mode} · leftovers ${value.leftovers} (${(value.leftoverBytes / 1024 ** 3).toFixed(1)} GiB) · stopped in 24 h ${value.stopped24h}`;
}
