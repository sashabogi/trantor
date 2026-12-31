import * as fs from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

export const DISK_CACHE_MAX_AGE = 15 * 60_000;
const file = home => join(home, '.agent-bus', 'disk-report.json');
export function readDiskCache(home, io = fs) {
  try { return JSON.parse(io.readFileSync(file(home), 'utf8')); } catch { return null; }
}
export function writeDiskCache(home, report, io = fs) {
  io.mkdirSync(dirname(file(home)), { recursive: true });
  const temporary = `${file(home)}.${process.pid}.tmp`;
  io.writeFileSync(temporary, JSON.stringify(report), { mode: 0o600 });
  io.renameSync(temporary, file(home));
}
export function biggestDiskOwners(home, io = fs) {
  const report = readDiskCache(home, io);
  if (!report || Date.now() - Date.parse(report.generated) > 24 * 60 * 60_000) return [];
  const totals = new Map();
  for (const row of report.folders || []) {
    const project = row.project || String(row.owner || '').split(':').at(-1);
    if (project && Number.isFinite(row.bytes)) totals.set(project, (totals.get(project) || 0) + row.bytes);
  }
  return [...totals].map(([project, bytes]) => ({ project, bytes })).sort((a, b) => b.bytes - a.bytes).slice(0, 5);
}
export function refreshDiskCache(home) {
  const bus = join(home, '.agent-bus'), lock = join(bus, 'disk-report-refresh.lock');
  fs.mkdirSync(bus, { recursive: true });
  try { if (Date.now() - fs.statSync(lock).mtimeMs > 150_000) fs.unlinkSync(lock); } catch {}
  try { fs.writeFileSync(lock, '', { flag: 'wx' }); } catch { return false; }
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), home], { detached: true, stdio: 'ignore' });
  child.on('error', () => { try { fs.unlinkSync(lock); } catch {} });
  child.unref();
  return true;
}
// A separate supervisor enforces a wall-clock deadline even while the scan is synchronous.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const home = process.argv[2];
  try {
    spawnSync(process.execPath, [fileURLToPath(new URL('../bin/disk.mjs', import.meta.url)), '--refresh-cache'],
      { env: { ...process.env, HOME: home }, stdio: 'ignore', timeout: 120_000, killSignal: 'SIGKILL' });
  } finally { try { fs.unlinkSync(join(home, '.agent-bus', 'disk-report-refresh.lock')); } catch {} }
}
