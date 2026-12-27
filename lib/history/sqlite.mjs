import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
export const quote = value => "'" + String(value).replaceAll("'", "''") + "'";
export function sqlite(path, { readOnly = false, backend } = {}) {
  if (backend === 'scan') return null;
  if (backend !== 'cli') {
    let DatabaseSync;
    try { ({ DatabaseSync } = createRequire(import.meta.url)('node:sqlite')); } catch {}
    if (DatabaseSync) {
      const db = new DatabaseSync(path, { readOnly });
      db.exec('PRAGMA busy_timeout=5000');
      return { exec: sql => db.exec(sql), rows: sql => db.prepare(sql).all(), close: () => db.close(), kind: 'node' };
    }
  }
  const probe = spawnSync('sqlite3', ['-version'], { encoding: 'utf8', timeout: 5000 });
  if (probe.error || probe.status !== 0) return null;
  const run = sql => {
    const args = [...(readOnly ? ['-readonly'] : []), '-json', path];
    const result = spawnSync('sqlite3', args, { input: `.timeout 5000\n${sql}\n`, encoding: 'utf8', timeout: 30000, maxBuffer: 128 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error('History SQLite operation failed');
    return result.stdout.trim();
  };
  return { exec: sql => { run(sql); }, rows: sql => JSON.parse(run(sql) || '[]'), close() {}, kind: 'cli' };
}
