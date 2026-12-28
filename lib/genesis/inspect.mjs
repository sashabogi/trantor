import { lstat, readdir, realpath } from 'node:fs/promises';
import { existsSync, realpathSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { asString } from '../decode.mjs';
import { checkoutFor, readConfig, readProjectId } from '../project.mjs';

import { sensitivePath } from './paths.mjs';
import { selectExclusions, firstMessageFiles } from './selection.mjs';
export { literalPattern, sensitivePath } from './paths.mjs';
export function git(dir, args, env = process.env, timeout = 1500) {
  return spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 });
}
export function gitState(dir, env) {
  if (!existsSync(join(dir, '.git'))) return 'none';
  const result = git(dir, ['rev-parse', '--verify', 'HEAD'], env);
  if (result.error) throw new Error('Could not read Git in this folder. Try again.');
  return result.status === 0 ? 'ready' : 'no-commit';
}
const canonical = path => { try { return realpathSync(path); } catch { return resolve(path); } };
export function projectAt(folder, env) {
  const marked = readProjectId(folder);
  if (marked) return marked;
  return Object.entries(readConfig(env).projectFolders ?? {}).find(([, path]) => asString(path) && canonical(path) === folder)?.[0] ?? null;
}
export function takenName(name, folder, env) {
  const config = readConfig(env);
  const names = new Set([name, ...Object.keys(config.projectFolders ?? {}), ...Object.keys(config.hubs ?? {})]);
  for (const id of names) {
    if (id.toLowerCase() !== name.toLowerCase()) continue;
    const path = checkoutFor(id, env);
    if (path && canonical(path) !== folder) return id;
    if (!path && (Object.hasOwn(config.hubs ?? {}, id) || Object.hasOwn(config.projectFolders ?? {}, id))) return id;
  }
  return null;
}
export const folderSlug = folder => basename(folder).normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'project';

export async function scanFolder(folder, { budgetMs = 7000 } = {}) {
  const all = [], sensitive = [], nested = [];
  let incomplete = false, stopped = false, timer, entriesCount = 0;
  const end = Date.now() + budgetMs;
  async function walk(dir, prefix = '', inRepository = false, inSensitive = false) {
    if (stopped || Date.now() >= end) { incomplete = true; return; }
    let entries;
    try {
      const st = await lstat(dir);
      if (!(st.mode & 0o444) || !(st.mode & 0o111)) throw new Error('permission denied');
      entries = await readdir(dir, { withFileTypes: true });
      if (!prefix) entriesCount = entries.length;
    } catch (error) { throw new Error(`Could not read folder ${prefix || folder}: ${error.message}`); }
    for (const entry of entries) {
      if (stopped || Date.now() >= end || all.length >= 100000) { incomplete = true; return; }
      if (entry.name === '.git' && !inRepository) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      const secret = sensitivePath(path);
      if (secret && !inSensitive) sensitive.push(path);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        const repository = inRepository || existsSync(join(full, '.git'));
        if (repository && !inRepository) nested.push(path);
        await walk(full, path, repository, inSensitive || secret);
      } else if (entry.isFile()) {
        const st = await lstat(full);
        all.push({ path, bytes: st.size });
      }
    }
  }
  try {
    await Promise.race([walk(folder), new Promise(resolve => { timer = setTimeout(() => { stopped = true; incomplete = true; resolve(); }, budgetMs); })]);
  } finally { clearTimeout(timer); stopped = true; }
  return { all, sensitive, nested, incomplete, entriesCount };
}
export async function inspectFolder(input, { env = process.env, budgetMs = 7000 } = {}) {
  if (!asString(input)?.trim()) throw new Error('Choose a folder first.');
  let folder = resolve(input), stat;
  try { folder = await realpath(folder); stat = await lstat(folder); }
  catch (e) { if (e.code !== 'ENOENT') throw new Error(`Could not read folder: ${e.message}`); }
  const name = folderSlug(folder);
  const result = { folder, name, exists: !!stat, isFolder: !!stat?.isDirectory(), empty: true, git: 'none', project: projectAt(folder, env), nameTaken: takenName(name, folder, env), big: [], restBytes: 0, files: [], sensitive: [], incomplete: false };
  if (!result.isFolder) return result;
  const scan = await scanFolder(folder, { budgetMs });
  result.empty = scan.entriesCount === 0;
  result.git = gitState(folder, env);
  const selection = selectExclusions(scan);
  result.big = result.git === 'ready' ? [] : selection.big;
  result.restBytes = scan.all.filter(f => !sensitivePath(f.path) && !selection.excluded(f.path)).reduce((n, f) => n + f.bytes, 0);
  result.files = firstMessageFiles(scan.all, selection.excluded);
  result.sensitive = scan.sensitive.filter(path => !selection.excluded(path));
  result.incomplete = scan.incomplete;
  return result;
}
