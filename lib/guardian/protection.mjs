import { sparedKind } from '../spared.mjs';

const PROGRAMS = new Set(['claude', 'claude.exe', 'codex', 'codex.exe', 'kimi', 'opencode', 'opencode.exe',
  'herdr', 'trantor', 'trantor-desktop', 'trantor desktop']);
const SCRIPTS = new Set(['crew-runner.mjs', 'helper-runner.mjs', 'orchestrate.mjs', 'seats.mjs', 'herdr-agent.mjs', 'duty.mjs', 'wake-nudge.mjs', 'duty-nudge-watch.mjs',
  'resource-guardian.mjs', 'balances-agent.mjs', 'codex.js', 'kimi.py', 'opencode.js']);
const INTERPRETERS = /^(node(?:js)?|python[\d.]*)(?:\s.*)?$/;
const filename = value => String(value || '').replaceAll('\\', '/').split('/').at(-1).toLowerCase();
export const DEFAULT_KEEP = Object.freeze(['limactl', 'colima', 'lima', 'docker', 'com.docker.backend',
  'qemu-system-aarch64', 'vfkit', 'ssh-agent', 'gpg-agent', 'postgres', 'redis-server', 'ollama', 'tailscaled']);

// Program names can deny a stop; only ancestry/environment evidence can authorize ownership.
export function programProtection(command, argv = [], executable = '') {
  const names = [executable, command, ...String(command || '').split(/\s+/), ...argv];
  for (const name of names) {
    const base = filename(name);
    if (PROGRAMS.has(base) || SCRIPTS.has(base)) return `protected program ${base}`;
    if (String(name).includes('/@anthropic-ai/claude-code/') && base === 'cli.js') return 'protected Claude CLI';
  }
  return '';
}

export function isProtectedProgram(row, keep = []) {
  const name = row.executableName || filename(row.executable || row.command);
  return row.protection || programProtection(row.command, row.argv || [], row.executable)
    || (keep.includes(name) ? `kept executable ${name}` : '');
}

// What a reader calls a script: its package or file name. No other argument is kept.
function scriptName(executableName, argv) {
  const script = String((/^(node(?:js)?|python[\d.]*)$/.test(executableName) && argv?.[1]) || '').replaceAll('\\', '/');
  if (!script || script.startsWith('-')) return '';
  const found = /.*\/node_modules\/((?:@[^/]+\/)?[^./@][^/]*)\//.exec(script);
  return found ? found[1] : script.split('/').at(-1);
}

export function redactProgramArguments(row) {
  const { argv, executable, ...safe } = row;
  const protection = programProtection(row.command, argv || [], executable);
  const unreadable = argv == null && [row.command, executable].some(value => INTERPRETERS.test(filename(value)));
  const executableName = filename(executable || row.command);
  const spared = sparedKind([executableName]) || sparedKind(argv || [row.command]);
  const redacted = { ...safe, executableName, protection: protection || (unreadable ? 'unreadable interpreter arguments' : '') };
  if (spared) redacted.spared = spared;
  const program = scriptName(executableName, argv);
  if (program) redacted.program = program;
  return redacted;
}

export function protectedProcesses(rows, recorded = new Set(), keep = []) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const live = new Set(rows.map(row => `${row.pid}:${row.start}`));
  for (const key of recorded) if (!live.has(key)) recorded.delete(key);
  const protectedPids = new Set();
  for (const row of rows) {
    if (!isProtectedProgram(row) && !recorded.has(`${row.pid}:${row.start}`)) continue;
    let current = row;
    while (current && !protectedPids.has(current.pid)) {
      protectedPids.add(current.pid);
      recorded.add(`${current.pid}:${current.start}`);
      current = byPid.get(current.ppid);
    }
  }
  // Kept daemons deny only their own stop; a worker that invokes Docker stays eligible.
  for (const row of rows) if (isProtectedProgram(row, keep)) protectedPids.add(row.pid);
  return protectedPids;
}

export async function inspectGuardianProcess(pid, snapshot, keep = []) {
  const rows = await snapshot();
  const row = rows.find(row => row.pid === pid);
  if (!row) return null;
  return protectedProcesses(rows, new Set(), keep).has(pid) ? { ...row, protection: 'protected program or ancestor' } : row;
}
