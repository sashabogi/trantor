import { symlinkSync, readlinkSync, unlinkSync } from 'node:fs';
export function acquire(path) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      symlinkSync(String(process.pid), path);
      return () => { if (readlinkSync(path) === String(process.pid)) unlinkSync(path); };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let pid;
      try { pid = Number(readlinkSync(path)); } catch { return null; }
      if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid history lock');
      try { process.kill(pid, 0); return null; }
      catch (error) {
        if (error.code !== 'ESRCH') return null;
        try { if (readlinkSync(path) === String(pid)) unlinkSync(path); } catch {}
      }
    }
  }
  return null;
}
export async function exclusive(path, fn) {
  const until = Date.now() + 30000;
  let release;
  while (!(release = acquire(path))) {
    if (Date.now() > until) throw new Error('History is being updated; retry shortly');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  try { return await fn(); } finally { release(); }
}
