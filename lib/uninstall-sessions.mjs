import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
// With every program's environment the list passes Node's usual 1 MB on an ordinary Mac.
export function localProcesses() {
  return execFileSync('ps', ['axeww', '-o', 'pid=,comm=,args='], { encoding: 'utf8', timeout: 10000, maxBuffer: 64 * 1024 * 1024 }).split('\n').map(line => {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.*)$/);
    return match ? { pid: Number(match[1]), comm: match[2], command: match[3] } : null;
  }).filter(Boolean);
}
export function assertNoSessions({ home, processes = localProcesses }) {
  let rows;
  try { rows = processes(); } catch { throw new Error('Cannot check local Trantor sessions; stop them and retry uninstall.'); }
  let sessions = '';
  try { sessions = readFileSync(join(home, '.agent-bus/orch-sessions.txt'), 'utf8'); } catch {}
  const ids = sessions.match(/[a-f0-9]{8}-[a-f0-9-]{27,}/gi) || [];
  const active = rows.some(row => row.pid !== process.pid && (
    /(?:^|\s)\S*\/(?:bin|lib)\/(?:crew-runner|orchestrate|orchestrator(?:-[\w-]+)?)\.mjs(?:\s|$)/.test(row.command || '') ||
    (/(?:^|\/)(?:claude|codex|opencode|kimi)(?:$|[-.])/.test(row.comm || '') && (
      ids.some(id => (row.command || '').includes(id)) ||
      /(?:^|\s)(?:TRANTOR_ORCH|TRANTOR_AGENT_IDENTITY|RELAY_SESSION|RELAY_AGENT)=\S+/.test(row.command || '')
    ))
  ));
  if (active) throw new Error('Trantor seats or orchestrators are still running on this machine; run trantor down for each seat, trantor duty down for duty, and exit each Trantor orchestrator, then retry.');
}
