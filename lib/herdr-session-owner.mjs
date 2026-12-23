import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { processFamily } from './session-instances.mjs';

// HERDR_PANE_ID is inherited by tool shells. Only the foreground process's
// CLI-owned session record can establish which session may rebind that pane.
export function ownsHerdrPaneSession(pane, sessionId, {
  run = spawnSync, inspect = processFamily, pid = process.pid,
  configDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'),
} = {}) {
  if (!pane || !sessionId) return false;
  try {
    const result = run('herdr', ['pane', 'process-info', '--pane', pane], { encoding: 'utf8', timeout: 1500 });
    if (result.status !== 0) return false;
    const info = JSON.parse(result.stdout || '{}')?.result?.process_info;
    const owner = Number(info?.foreground_process_group_id);
    if (!Number.isSafeInteger(owner) || owner <= 1 || owner === Number(info?.shell_pid)) return false;
    const foreground = info?.foreground_processes;
    if (!Array.isArray(foreground) || !foreground.some(row => Number(row.pid) === owner)) return false;
    const record = JSON.parse(readFileSync(join(configDir, 'sessions', `${owner}.json`), 'utf8'));
    if (record.sessionId !== sessionId || (record.pid !== undefined && Number(record.pid) !== owner)) return false;
    const seen = new Set();
    for (let current = pid; current > 1 && !seen.has(current);) {
      if (current === owner) return true;
      seen.add(current);
      current = inspect(current)?.ppid || 0;
    }
  } catch {}
  return false;
}
