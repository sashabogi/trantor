// The scan: every file of the project, what language it is, its symbols and imports, its
// content hash (so an update names only what changed), and — for a hand-written server —
// the requests it can receive (routes.mjs). Builds on the vendored Floorplan scanner pieces.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listGitFiles, classify, gitRun, themeRoots, WALK_IGNORE_DIRS, toPosix } from './floorplan/common.mjs';
import { extract } from './floorplan/extract.mjs';
import { extractServerRoutes } from './routes.mjs';

const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const CODE_EXTS_FALLBACK = /\.(mjs|cjs|js|jsx|ts|tsx|py|rs|swift|go|java|kt|rb|php|cs|cpp|c|h|hpp|vue|svelte|sh|sql|html|css|scss)$/i;

/** Files git will not list fall back to a plain walk, so a map is still possible. */
function walkFiles(root) {
  const out = [];
  const step = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') && e.name !== '.env.example') continue;
      if (e.isDirectory()) { if (!WALK_IGNORE_DIRS.has(e.name)) { try { step(path.join(dir, e.name), rel + e.name + '/'); } catch {} } continue; }
      if (!e.isFile()) continue;
      if (e.name === 'package-lock.json' || e.name === 'pnpm-lock.yaml') continue;
      out.push(rel + e.name);
    }
  };
  step(root, '');
  return out;
}

/** How one import specifier maps onto a project file, or null when it isn't one of ours. */
export function resolveImport(spec, from, fileSet) {
  if (!spec.startsWith('./') && !spec.startsWith('../')) return null;
  const base = toPosix(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
  const cands = [base, `${base}.mjs`, `${base}.js`, `${base}.ts`, `${base}.tsx`, `${base}.jsx`, `${base}.json`,
    `${base}/index.mjs`, `${base}/index.js`, `${base}/index.ts`, `${base}/mod.rs`, `${base}/__init__.py`, `${base}.py`, `${base}.rs`, `${base}.swift`];
  for (const c of cands) if (fileSet.has(c)) return c;
  return null;
}

/**
 * Scan `root`. Returns { root, scannedAt, commit, files, problems } where each file is
 * { path, category, lang, bytes, loc, h, sig, symbols, imports, routes, tooLarge }.
 */
export function scanProject(root, { maxFileKb = 2048 } = {}) {
  root = path.resolve(root);
  const problems = [];
  let listed = null;
  try {
    const r = listGitFiles(root);
    if (r.files != null) listed = r.files;
    else problems.push({ code: 'git_failed', message: `git could not list the files here: ${r.error?.message || r.error}` });
  } catch (e) {
    problems.push({ code: 'git_failed', message: `git could not list the files here: ${e.message}` });
  }
  const paths = listed || walkFiles(root);
  if (!paths.length) problems.push({ code: 'no_files', message: `No files found under ${toPosix(root)}.` });
  const fileSet = new Set(paths);
  const themes = themeRoots(paths);
  const maxBytes = maxFileKb * 1024;
  const files = [];
  for (const p of paths) {
    const abs = path.join(root, p);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    const { category, lang } = classify(p, st.size, { themes });
    const f = { path: p, category, lang, bytes: st.size, loc: 0 };
    const readable = (category === 'code' || category === 'config' || category === 'docs') && st.size <= maxBytes;
    if (readable) {
      let src;
      try { src = fs.readFileSync(abs, 'utf8'); } catch { src = ''; }
      if (src.includes('\x00')) { f.category = 'asset'; files.push(f); continue; }
      f.loc = src.split('\n').filter((l) => l.trim()).length;
      f.h = hash(src);
      if (category === 'code' && src.length && CODE_EXTS_FALLBACK.test(p)) {
        try {
          Object.assign(f, extract(src, lang, p));
          f.routes = extractServerRoutes(src).map((r) => ({ ...r, file: p }));
          f.sig = hash(JSON.stringify([(f.symbols || []).map((s) => s.name).sort(), (f.routes || []).map((r) => `${r.method} ${r.path}`).sort(), f.doc || '']));
        } catch (e) { f.extractError = String(e.message || e); }
      }
    } else if (category === 'code' || category === 'config' || category === 'docs') {
      f.tooLarge = true;
      f.h = null;
    }
    files.push(f);
  }
  // resolve imports to project files: the raw material for the map's links
  for (const f of files) {
    if (!f.imports) continue;
    for (const imp of f.imports) imp.resolved = resolveImport(imp.spec, f.path, fileSet);
  }
  let commit = null;
  try { commit = gitRun(root, ['rev-parse', 'HEAD'])?.trim() || null; } catch {}
  return { root: toPosix(root), scannedAt: new Date().toISOString(), commit, files, problems };
}
