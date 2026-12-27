import { readdirSync, readFileSync, statSync, openSync, closeSync, readSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { asString } from '../decode.mjs';
import { sqlite, quote } from './sqlite.mjs';
import { SEAT_NAME } from '../crew-preamble.mjs';
export function seatFor(cwd, scope) {
  if (asString(cwd) === null) return undefined;
  const root = join(scope.bus, 'worktrees', scope.project);
  const name = basename(cwd);
  return dirname(resolve(cwd)) === root && SEAT_NAME.test(name) ? name : undefined;
}
export function readJson(path) { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } }
export function children(path) { try { return readdirSync(path, { withFileTypes: true }); } catch { return []; } }
function walk(root, accept, depth = 7) {
  if (!depth) return [];
  return children(root).flatMap(e => e.isDirectory() && !['subagents', 'sub-agents'].includes(e.name)
    ? walk(join(root, e.name), accept, depth - 1) : e.isFile() && accept(e.name) ? [join(root, e.name)] : []);
}
export function inScope(cwd, scope) {
  if (asString(cwd) === null || !cwd.startsWith('/')) return false;
  return scope.roots.includes(resolve(cwd));
}
function header(path) {
  const fd = openSync(path, 'r'), rows = [];
  let pending = Buffer.alloc(0), position = 0;
  const buffer = Buffer.alloc(65536);
  try {
    while (rows.length < 64) {
      const size = readSync(fd, buffer, 0, buffer.length, position);
      if (!size) break;
      position += size;
      pending = Buffer.concat([pending, buffer.subarray(0, size)]);
      let from = 0, end;
      while ((end = pending.indexOf(10, from)) !== -1) {
        try {
          const row = JSON.parse(pending.subarray(from, end).toString('utf8'));
          rows.push(row);
          if (row.cwd || row.type === 'session_meta') return rows;
        } catch {}
        from = end + 1;
      }
      pending = pending.subarray(from);
    }
    return rows;
  } finally { closeSync(fd); }
}
function identity(file, agent, scope) {
  if (agent === 'kimi') {
    if (basename(file) === 'wire.jsonl') {
      if (basename(dirname(file)) !== 'main' || basename(dirname(dirname(file))) !== 'agents') return null;
      const state = readJson(join(dirname(dirname(dirname(file))), 'state.json'));
      return state?.id === basename(dirname(dirname(dirname(file)))) && inScope(state.cwd, scope) ? { id: state.id, cwd: state.cwd } : null;
    }
    const hash = basename(dirname(dirname(file)));
    const cwd = scope.roots.find(root => createHash('md5').update(root).digest('hex') === hash);
    return cwd ? { id: basename(dirname(file)), cwd } : null;
  }
  const rows = header(file);
  if (agent === 'codex') {
    const meta = rows.find(row => row.type === 'session_meta')?.payload;
    if (meta?.source?.subagent || meta?.source === 'subagent') return null;
    return meta?.id && inScope(meta.cwd, scope) ? { id: meta.id, cwd: meta.cwd } : null;
  }
  if (rows.some(row => row.isSidechain)) return null;
  const meta = rows.find(row => row.cwd);
  return meta && inScope(meta.cwd, scope) ? { id: meta.sessionId || basename(file, '.jsonl'), cwd: meta.cwd } : null;
}
export function discover(scope, known = new Map()) {
  const { home } = scope;
  const claudeFolders = new Set(scope.roots.map(root => root.replace(/[^a-zA-Z0-9]/g, '-')));
  const paths = [];
  for (const folder of claudeFolders) {
    for (const entry of children(join(home, '.claude/projects', folder))) {
      if (entry.isFile() && entry.name.endsWith('.jsonl') && !entry.name.startsWith('agent-')) paths.push(['claude', join(home, '.claude/projects', folder, entry.name)]);
    }
  }
  for (const path of walk(join(home, '.codex/sessions'), name => name.endsWith('.jsonl'))) paths.push(['codex', path]);
  for (const path of walk(join(home, '.kimi/sessions'), name => name === 'context.jsonl')) paths.push(['kimi', path]);
  for (const path of walk(join(home, '.kimi-code/sessions'), name => name === 'wire.jsonl')) paths.push(['kimi', path]);
  return paths.flatMap(([agent, path]) => {
    const stat = statSync(path), old = known.get(path);
    const stamp = `${stat.dev}:${stat.ino}`;
    const id = old?.stamp === stamp && old.identity?.cwd ? old.identity : identity(path, agent, scope);
    return [{ path, agent, identity: id, seat: seatFor(id?.cwd, scope), stamp, size: stat.size, mtime: stat.mtimeMs, chat: id ? `${agent}:${id.id}` : null }];
  });
}
export function openCodeSources(scope, backend) {
  const path = join(scope.home, '.local/share/opencode/opencode.db');
  try { if (!statSync(path).size) return []; } catch { return []; }
  const db = sqlite(path, { readOnly: true, backend });
  if (!db) throw new Error('Reading OpenCode history requires node:sqlite or sqlite3');
  try {
    return db.rows(`SELECT id,directory,time_created,time_updated FROM session WHERE (parent_id IS NULL OR parent_id='') AND directory IN (${scope.roots.map(quote).join(',')})`).map(row => ({ path: `${path}#${row.id}`, dbPath: path, agent: 'opencode', identity: { id: row.id, cwd: row.directory }, seat: seatFor(row.directory, scope), chat: `opencode:${row.id}`, stamp: row.id, size: row.time_updated, mtime: row.time_updated }));
  } finally { db.close(); }
}
export function openCodeRows(source, after = 0, backend) {
  const db = sqlite(source.dbPath, { readOnly: true, backend });
  if (!db) throw new Error('Reading OpenCode history requires SQLite');
  try {
    return db.rows(`SELECT m.id, m.time_created, m.time_updated, m.data, p.data AS part FROM message m JOIN part p ON p.message_id=m.id WHERE m.session_id=${quote(source.identity.id)} AND (m.time_updated>=${Number(after)} OR EXISTS(SELECT 1 FROM part changed WHERE changed.message_id=m.id AND changed.time_updated>=${Number(after)})) ORDER BY m.time_created,m.id,p.time_created,p.id`);
  } finally { db.close(); }
}
