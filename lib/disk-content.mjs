import { basename, dirname, join } from 'node:path';
import { referenceIndex, referenced, personalOutput } from './disk-references.mjs';
import { copiedFileCheck } from './disk-copied-file.mjs';

// A scratch location is not a deletion license. Unknown content belongs to a person.
const BUILDS = new Set(['DerivedData', '.build', 'target', 'node_modules', '.next', 'dist', '.turbo', '.npm', '.pnpm-store', '.yarn-cache', 'cargo-target']);
export function groupedBuildDirectory(path) {
  const name = basename(path);
  if (name === 'Intermediates.noindex' || name.endsWith('-target')) return true;
  if (!['incremental', 'deps'].includes(name)) return false;
  for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) {
    if (basename(parent) === 'target' || basename(parent).endsWith('-target')) return true;
  }
  return false;
}
export function reproducible(fs, path) {
  const stat = fs.lstatSync(path), name = basename(path);
  if (stat.isSymbolicLink()) return false;
  if (stat.isDirectory()) return BUILDS.has(name) || name.endsWith('.xcresult') || groupedBuildDirectory(path);
  return stat.isFile() && (/\.o$/.test(name) || (/\.log$/.test(name) && stat.size > 1024 ** 2));
}
const PERSONAL_EXEMPT = new Set(['node_modules', '.npm', '.pnpm-store', '.yarn-cache', 'DerivedData']);
const exempt = path => PERSONAL_EXEMPT.has(basename(path)) || path.endsWith('.xcresult');
export function contentReason(d, item) {
  if (['run-results', 'scratch-worktree'].includes(item.type)) return 'person review required: whole copies can hold unfetched results';
  const index = referenceIndex(d.referenceText, item.project || item.owner || 'trantor');
  if (!index) return 'card and Live references unavailable';
  const root = d.fs.lstatSync(item.path);
  if (referenced(index, item.path, { file: root.isFile() })) return 'named by a card note or Live reference';
  if (!reproducible(d.fs, item.path)) return 'person review required: not reproducible build output';
  if (!root.isDirectory()) return '';
  const copied = copiedFileCheck(d, item);
  const stack = [{ path: item.path, exempt: exempt(item.path) }];
  let seen = 0;
  while (stack.length) {
    const folder = stack.pop();
    let entries;
    try { entries = d.fs.readdirSync(folder.path, { withFileTypes: true }); }
    catch { return 'content inventory unreadable'; }
    for (const entry of entries) {
      if (seen % 256 === 0) d.checkpoint?.pause?.();
      if (++seen > (d.entryBudget || 400000)) return 'content inventory incomplete';
      const path = join(folder.path, entry.name);
      if (referenced(index, path, { file: entry.isFile() })) return 'contains a card or Live reference';
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { stack.push({ path, exempt: folder.exempt || exempt(path) }); continue; }
      if (entry.isFile() && !folder.exempt && (personalOutput.test(entry.name) || (groupedBuildDirectory(item.path) && /\.(?:py|sh|bash|zsh|mjs|cjs|js|jsx|ts|tsx|rb|pl|swift|rs)$/i.test(entry.name))) && !copied(path)) {
        return `person review required: personal file ${path}`;
      }
    }
  }
  return '';
}
export function scratchContents(d, root) {
  const safe = [], kept = [], stack = [root];
  let seen = 0;
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = d.fs.readdirSync(dir, { withFileTypes: true }); } catch { kept.push({ path: dir, reason: 'KEPT: unreadable scratch folder' }); continue; }
    for (const entry of entries) {
      if (seen % 256 === 0) d.checkpoint?.pause?.();
      if (++seen > (d.entryBudget || 400000)) { kept.push({ path: root, reason: 'KEPT: scratch inventory incomplete' }); return { safe, kept }; }
      const path = join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (reproducible(d.fs, path)) { safe.push(path); continue; }
      if (entry.isDirectory()) { if (entry.name !== '.git') stack.push(path); continue; }
      const stat = d.fs.lstatSync(path);
      kept.push({ path, bytes: stat.size, ageMs: Math.max(0, d.now - stat.mtimeMs), reason: 'KEPT: person review required' });
    }
  }
  return { safe, kept: summarizeKept(kept) };
}

// Preserve single-file detail, but a directory of retained files needs one total.
export function summarizeKept(rows) {
  const files = new Map(), others = [], seen = new Set();
  for (const row of rows) {
    const key = JSON.stringify([row.path, row.project, row.reason]);
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.reason !== 'KEPT: person review required' || !row.path) { others.push(row); continue; }
    const parent = dirname(row.path), groupKey = JSON.stringify([parent, row.project]);
    const group = files.get(groupKey) || { rows: [], bytes: 0, ageMs: Infinity };
    group.rows.push(row); group.bytes += row.bytes || 0; group.ageMs = Math.min(group.ageMs, row.ageMs ?? Infinity);
    files.set(groupKey, group);
  }
  for (const group of files.values()) {
    const row = group.rows[0];
    if (group.rows.length === 1) others.push(row);
    else others.push({ path: dirname(row.path), project: row.project, bytes: group.bytes, ageMs: group.ageMs,
      files: group.rows.length, reason: `KEPT: person review required (${group.rows.length} files)` });
  }
  return others;
}
