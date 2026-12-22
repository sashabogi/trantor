// #17754: backups contain replaced bytes and index versions, never repository history.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CarryStop, gitText, onDisk, readBlobs, syncFolder } from "./git.mjs";
import { carryDir } from "./store.mjs";
import { backupRoot, look, parentsOf } from "./transaction.mjs";

const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

export function archive(ctx, side, dir, mine, paths) {
  const staged = paths.filter(path => mine.tracked.has(path)).map((path, key) => ({ path, key, ...mine.tracked.get(path) })).filter(row => row.mode !== '160000');
  const blobs = new Map();
  for (const entry of staged) {
    if (!blobs.has(entry.oid)) blobs.set(entry.oid, []);
    blobs.get(entry.oid).push(entry);
  }
  readBlobs(ctx, side.dir, [...blobs.keys()], { isolated: true, onBlob: (oid, data) => {
    for (const entry of blobs.get(oid)) writeFileSync(join(dir, 'staged-' + entry.key), data, { flag: 'wx', mode: 0o600, flush: true });
  } });
  const refs = gitText(ctx, mine.root, ['for-each-ref', '--format=%(refname) %(objectname)'], { isolated: true });
  writeFileSync(join(dir, 'refs'), refs, { flag: 'wx', mode: 0o600, flush: true });
  syncFolder(dir);
  return { staged, format: side.format };
}

export function describeBackup(project, dir) {
  const id = dir.split("/").at(-1);
  return { id, dir, command: `trantor carry backups ${project} --restore ${id}` };
}

function copyEntry(root, entry, data) {
  for (const path of parentsOf(entry.path)) {
    const folder = onDisk(root, path);
    if (!look(folder)) mkdirSync(folder);
    else if (!look(folder).isDirectory()) throw new CarryStop('error', 'a backup path is not a folder');
  }
  const dest = onDisk(root, entry.path);
  if (entry.link) symlinkSync(data, dest);
  else { writeFileSync(dest, data, { flag: 'wx', mode: entry.mode }); chmodSync(dest, entry.mode); }
}

function extract(backup) {
  const meta = JSON.parse(readFileSync(join(backup.dir, 'journal.json')));
  const dir = mkdtempSync(join(backup.dir, 'recovered-'));
  for (const entry of meta.originals) copyEntry(dir, entry, readFileSync(join(backup.dir, 'before-' + entry.key)));
  const staged = mkdtempSync(join(dir, '.carry-staged-'));
  const metadata = mkdtempSync(join(dir, '.carry-metadata-'));
  for (const entry of meta.staged ?? []) copyEntry(staged, { ...entry, link: entry.mode === '120000', mode: entry.mode === '100755' ? 0o755 : 0o644 }, readFileSync(join(backup.dir, 'staged-' + entry.key)));
  for (const name of ['index', 'refs', 'journal.json']) {
    if (existsSync(join(backup.dir, name))) writeFileSync(join(metadata, name), readFileSync(join(backup.dir, name)), { flag: 'wx', mode: 0o600 });
  }
  const entries = readdirSync(backup.dir);
  for (const entry of meta.originals) {
    for (const file of entries.filter(name => name.startsWith(`editor-${entry.key}-`))) {
      const variant = mkdtempSync(join(dir, '.carry-editor-'));
      copyEntry(variant, entry, readFileSync(join(backup.dir, file)));
    }
    const aside = entry.aside;
    if (!aside) continue;
    if (look(aside)?.isFile() || look(aside)?.isSymbolicLink()) {
      const variant = mkdtempSync(join(dir, '.carry-displaced-'));
      copyEntry(variant, entry, entry.link ? readlinkSync(aside, {encoding: "buffer"}) : readFileSync(aside));
    }
  }
  return dir;
}

function size(dir) {
  return readdirSync(dir, { withFileTypes: true }).reduce((total, entry) => {
    const path = join(dir, entry.name);
    return total + (entry.isDirectory() ? size(path) : entry.isSymbolicLink() ? 0 : statSync(path).size);
  }, 0);
}

export function backups(ctx, project, id, remove = '') {
  const root = backupRoot(ctx.env, project);
  const entries = existsSync(root) ? readdirSync(root, { withFileTypes: true }) : [];
  const list = entries.filter(entry => entry.isDirectory() && /^[a-f0-9-]{36}$/.test(entry.name))
    .map(entry => describeBackup(project, join(root, entry.name)))
    .filter(entry => existsSync(join(entry.dir, 'journal.json')))
    .map(entry => {
      try {
        const { time, head, branch, ref, originals = [], preparedDir } = JSON.parse(readFileSync(join(entry.dir, 'journal.json')));
        return { ...entry, time, head, branch, ref, preparedDir, displaced: originals.map(row => row.aside).filter(Boolean), bytes: size(entry.dir) + (preparedDir && existsSync(preparedDir) ? size(preparedDir) : 0) + originals.reduce((sum, row) => sum + (row.aside ? Number(look(row.aside)?.size ?? 0) : 0), 0) };
      } catch { return { ...entry, problem: 'the journal is unreadable. The raw backup files are still in this directory' }; }
    }).sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''));
  const retiredPrefix = project + '.git.old-';
  for (const name of readdirSync(carryDir(ctx.env))) {
    if (!name.startsWith(retiredPrefix) || !/^[a-f0-9-]{36}$/.test(name.slice(retiredPrefix.length))) continue;
    const dir = join(carryDir(ctx.env), name), id = 'store-' + name.slice(retiredPrefix.length);
    list.push({ id, dir, kind: 'retired-store', bytes: size(dir), command: `trantor carry backups ${project} --restore ${id}` });
  }
  const bytes = list.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
  if (!id && !remove) return { project, status: 'ok', backups: list, bytes,
    message: `${list.length} local backup(s), ${bytes} bytes in ${root}${bytes > 1024 ** 3 ? '. Backups exceed 1 GB; remove only with trantor carry backups --remove <id>' : ''}` };
  const match = list.find(entry => entry.id === (remove || id));
  if (!match) throw new CarryStop('error', 'no such backup in ' + root);
  if (remove) {
    if (match.preparedDir) rmSync(match.preparedDir, { force: true, recursive: true });
    for (const path of match.displaced ?? []) rmSync(path, { force: true });
    rmSync(match.dir, { recursive: true });
    return { project, status: 'ok', message: 'Removed backup ' + remove };
  }
  if (match.kind === 'retired-store') return { project, status: 'ok', backup: match,
    message: `Private refs remain in ${match.dir}. Inspect with git --git-dir=${quote(match.dir)} for-each-ref refs/trantor` };
  const dir = extract(match);
  return { project, status: 'restored', dir, backup: match, message: 'Recovered replaced files in ' + dir + '. Staged bytes, index and refs are under .carry-* there' };
}
