import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { availableDisk, diskPressure } from '../disk-space.mjs';

// Separate bounded job: a large filesystem walk must never stall guardian sampling.
export function diskKeeper({ read = () => availableDisk(homedir()), start = startDiskJob, now = Date.now } = {}) {
  let active = false, last = -Infinity, pressured = false;
  return async ({ dryRun = false } = {}) => {
    const space = read();
    pressured = diskPressure(space) !== 'normal' || (pressured && space.total > 0 && space.free / space.total < 0.20);
    if (dryRun || active || !pressured || now() - last < 5 * 60_000) return;
    active = true; last = now();
    try { await start(); } finally { active = false; }
  };
}
function startDiskJob() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('../../bin/disk.mjs', import.meta.url)), '--clean', '--json', '--pressure'],
      { stdio: 'ignore', timeout: 120_000, killSignal: 'SIGKILL' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(Error(`disk cleanup exited ${code}`)));
  });
}
