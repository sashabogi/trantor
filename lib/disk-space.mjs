import * as fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const importantUsage = `ObjC.import('Foundation'); function run(argv) {
  const key = $.NSURLVolumeAvailableCapacityForImportantUsageKey;
  const values = $.NSURL.fileURLWithPath(argv[0]).resourceValuesForKeysError([key], null);
  return String(ObjC.unwrap(values.objectForKey(key)));
}`;
// Read-only Foundation query includes space macOS can purge for important writes.
export function availableDisk(path, { io = fs, platform = process.platform, run = execFileSync } = {}) {
  let free = 0, total = 0;
  try { const s = io.statfsSync(path); free = Number(s.bavail ?? s.bfree) * Number(s.bsize); total = Number(s.blocks) * Number(s.bsize); } catch {}
  const physicalFree = free;
  if (platform === 'darwin' && total > 0) {
    try {
      const capacity = Number(String(run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', importantUsage, path], { encoding: 'utf8', timeout: 2000 })).trim());
      if (Number.isFinite(capacity) && capacity >= 0 && capacity <= total) free = Math.max(free, capacity);
    } catch { /* statfs remains the conservative fallback */ }
  }
  return { free, total, physicalFree, purgeable: Math.max(0, free - physicalFree) };
}
export function snapshotCount({ platform = process.platform, run = execFileSync } = {}) {
  if (platform !== 'darwin') return 0;
  try { return String(run('tmutil', ['listlocalsnapshots', '/'], { encoding: 'utf8', timeout: 2000 })).split('\n').filter(line => /^com\.apple\.TimeMachine\./.test(line)).length; }
  catch { return null; }
}
export function diskPressure(space) {
  const pct = space.total > 0 ? 100 * space.free / space.total : 100;
  return pct < 7 ? 'critical' : pct < 15 ? 'low' : 'normal';
}
export function outputIdle(d, normal) {
  return d.pressure === 'critical' ? 0 : d.pressure === 'low' ? Math.min(normal, 2 * 60 * 60_000) : normal;
}
