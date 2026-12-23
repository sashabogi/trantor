// #17754: a Git process records its identity durably before exec; a dead carry cannot orphan an unowned writer.
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync, renameSync, openSync, closeSync, fsyncSync} from 'node:fs';
import {dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID} from 'node:crypto';
import {readState, writeState} from './store.mjs';
export const runner = fileURLToPath(import.meta.url);
export function processStart(pid) {
  try {
    if (process.platform === 'linux') {
      const fields = readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1).split(' ');
      return fields[0] === 'Z' ? null : fields[19];
    }
    return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8', timeout: 2000, env: {...process.env, TZ: 'UTC', LC_ALL: 'C'},
    }).trim() || null;
  } catch { return null; }
}
export function writeJournal(j) {
  const temp = `${j.file}.${randomUUID()}.tmp`, data = JSON.stringify(j);
  writeFileSync(temp, data, {flag: 'wx', mode: 0o600, flush: true});
  writeFileSync(j.file + ".copy", data, {mode: 0o600, flush: true});
  renameSync(temp, j.file);
  const fd = openSync(dirname(j.file), 'r');
  try { fsyncSync(fd); } finally {
    closeSync(fd); }
}
export const readJournal = (file, fallback = true) => {
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    if (j?.project && j.file && j.gitDir && j.inode && j.incoming?.workCommit) return j;
  } catch { /* try the durable copy */ }
  return fallback ? readJournal(file + ".copy", false) : null;
};
export const childAlive = j => j.child?.start && processStart(j.child.pid) === j.child.start;
if (process.argv[1] === runner) {
  const file = process.argv[2], pid = Number(process.argv[3]);
  const j = readJournal(file), start = processStart(pid);
  if (!j) throw new Error('damaged carry journal; run trantor carry recover');
  if (!Number.isSafeInteger(pid) || pid < 1 || !start) throw new Error('cannot identify carry Git process');
  const tracked = {...j, child: {pid, start}};
  writeJournal(tracked);
  const state = readState(process.env, j.project);
  if (state.journal?.file === file) writeState(process.env, j.project, {...state, journal: tracked});
}
