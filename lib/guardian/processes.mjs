import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { defaultOs, healthPayload } from '../machine-health.mjs';
import { redactProgramArguments } from './protection.mjs';

export const runCommand = (file, args, options = {}) => execFileSync(file, args, { encoding: 'utf8', timeout: 4000, maxBuffer: 16 * 1024 * 1024, ...options });
const MAC_HELPER = fileURLToPath(new URL('./mac-processes.py', import.meta.url));
const MARKERS = new Set(['TRANTOR_AGENT_IDENTITY', 'RELAY_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT', 'TRANTOR_RUN_MARKS', 'TRANTOR_TURN_MARK']);

export function markerEnvironment(text) {
  const env = {};
  for (const field of text.split('\0')) {
    const index = field.indexOf('=');
    const key = field.slice(0, index);
    if (MARKERS.has(key)) env[key] = field.slice(index + 1);
    if (key === 'CLAUDE_CODE_MESSAGING_TOKEN' && field.slice(index + 1)) env.CLAUDE_CODE_MESSAGING = '1';
  }
  return env;
}

export function linuxStat(text, { bootMs, ticks, pageSize }) {
  const end = text.lastIndexOf(')');
  const fields = text.slice(end + 2).trim().split(/\s+/);
  if (end < 0 || fields.length < 22 || fields[0] === 'Z') return null;
  const pid = Number(text.slice(0, text.indexOf(' ')));
  const start = fields[19];
  return { pid, ppid: Number(fields[1]), start, startedAt: bootMs + Number(start) * 1000 / ticks,
    cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks, rss: Number(fields[21]) * pageSize, command: text.slice(text.indexOf('(') + 1, end) };
}

export function linuxProcesses({ proc = '/proc', uid = process.getuid(), pid, known = [], command = runCommand, read = readFileSync, list = readdirSync, stat = statSync, readlink = readlinkSync } = {}) {
  const ticks = Number(command('getconf', ['CLK_TCK']));
  const pageSize = Number(command('getconf', ['PAGESIZE']));
  const bootMs = Number(/^btime (\d+)$/m.exec(read(join(proc, 'stat'), 'utf8'))?.[1]) * 1000;
  if (!(ticks > 0 && pageSize > 0 && bootMs > 0)) throw new Error('cannot read Linux process clock');
  const observed = new Set(known);
  const rows = [];
  for (const name of pid ? [String(pid)] : list(proc).filter(name => /^\d+$/.test(name))) {
    const dir = join(proc, name);
    try {
      if (uid !== 0 && stat(dir).uid !== uid) continue;
      const row = linuxStat(read(join(dir, 'stat'), 'utf8'), { bootMs, ticks, pageSize });
      if (!row) continue;
      // Resident pages alone miss what was swapped out.
      try { row.rss += 1024 * Number(/^VmSwap:\s+(\d+) kB$/m.exec(read(join(dir, 'status'), 'utf8'))?.[1] || 0); }
      catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
      row.argv = null;
      try { row.argv = read(join(dir, 'cmdline'), 'utf8').split('\0').filter(Boolean); }
      catch (error) { if (!['EACCES', 'EPERM'].includes(error.code)) throw error; }
      try { row.executable = readlink(join(dir, 'exe')); }
      catch (error) { if (!['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) throw error; }
      row.env = {};
      if (!observed.has(`${row.pid}:${row.start}`)) {
        try { row.env = markerEnvironment(read(join(dir, 'environ'), 'utf8')); }
        catch (error) { if (!['EACCES', 'EPERM'].includes(error.code)) throw error; }
      }
      const after = linuxStat(read(join(dir, 'stat'), 'utf8'), { bootMs, ticks, pageSize });
      if (after?.start === row.start) rows.push(redactProgramArguments(row));
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes(error.code)) throw error;
    }
  }
  return rows;
}

export function processSnapshot({ platform = process.platform, command = runCommand, pid, known = [] } = {}) {
  if (platform === 'linux') return linuxProcesses({ pid, known, command });
  if (platform !== 'darwin') throw new Error(`resource guardian does not support ${platform}`);
  return JSON.parse(command('python3', [MAC_HELPER], { input: JSON.stringify({ pid, known }), timeout: pid ? 4000 : 12000 })).map(redactProgramArguments);
}

export function guardianHealth({ platform = process.platform, command = runCommand, os = defaultOs, read = readFileSync } = {}) {
  const payload = healthPayload(os, '', Date.now);
  let pressure = null;
  if (platform === 'darwin') {
    try {
      const level = Number(command('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']).trim());
      pressure = level === 1 ? 'normal' : level === 2 ? 'warn' : level === 4 ? 'critical' : null;
    } catch { /* Swap remains available when the kernel pressure query is unavailable. */ }
  } else if (platform === 'linux') {
    let psiSomeAvg10 = null, memAvailableRatio = null;
    try {
      const match = /^some\s+avg10=([\d.]+)(?:\s|$)/m.exec(read('/proc/pressure/memory', 'utf8'));
      if (match && Number.isFinite(Number(match[1]))) psiSomeAvg10 = Number(match[1]);
    } catch { /* Kernels without PSI can still supply MemAvailable. */ }
    try {
      const available = os.memAvailable(), total = os.totalmem();
      if (Number.isFinite(available) && available >= 0 && total > 0) memAvailableRatio = available / total;
    } catch { /* Missing MemAvailable is unknown, not zero free memory. */ }
    return { swapUsed: payload.swapUsed, pressure, psiSomeAvg10, memAvailableRatio };
  }
  return { swapUsed: payload.swapUsed, pressure };
}

export function guardianExclusions(rows, pid) {
  const excluded = new Set([pid]);
  const byPid = new Map(rows.map(row => [row.pid, row]));
  let parent = byPid.get(pid)?.ppid;
  while (parent > 1 && !excluded.has(parent)) { excluded.add(parent); parent = byPid.get(parent)?.ppid; }
  const children = new Set([pid]);
  let size;
  do {
    size = children.size;
    for (const row of rows) if (children.has(row.ppid)) children.add(row.pid);
  } while (size !== children.size);
  return new Set([...excluded, ...children]);
}
