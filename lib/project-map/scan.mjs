// The scan: every file of the project, what language it is, its symbols and imports, its
// content hash (so an update names only what changed), and — for a hand-written server —
// the requests it can receive (routes.mjs). Builds on the vendored Floorplan scanner pieces.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listGitFiles, classify, gitRun, themeRoots, toPosix } from './floorplan/common.mjs';
import { extract } from './floorplan/extract.mjs';
import { inputKind } from './input-shape.mjs';
import { extractServerRoutes } from './routes.mjs';

const hash = (s) => createHash('sha1').update(s).digest('hex').slice(0, 12);
const OMIT_DIRS = new Set(['node_modules','vendor','dist','build','out','target','coverage','__pycache__']);
const textCategory = category => ['code','config','docs','data'].includes(category);
const CODE_EXTS_FALLBACK = /\.(mjs|cjs|js|jsx|ts|tsx|py|rs|swift|go|java|kt|rb|php|cs|cpp|c|h|hpp|vue|svelte|sh|sql|html|css|scss)$/i;

/** Files git will not list fall back to a plain walk, so a map is still possible. */
function walkFiles(root) {
  const out = [];
  const step = (dir, rel) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git') continue;
      if (e.isDirectory()) { if (!OMIT_DIRS.has(e.name)) { try { step(path.join(dir, e.name), rel + e.name + '/'); } catch {} } continue; }
      if (!e.isFile()) continue;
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

const generatedNotes = root => {
  try { const index=fs.readFileSync(path.join(root,'graft','INDEX.md'),'utf8');return index.startsWith('# graft — repo map') && index.includes('Small markdown nodes summarising this repo.') && index.includes('graft_file_api'); } catch { return false; }
};
const ownNotes = (p, generated) => generated && p.startsWith('graft/') || p.split('/').some(segment=>segment==='.trantor' || segment==='.git');
const leftOut = p => p.split('/').some(segment=>segment.startsWith('.') || OMIT_DIRS.has(segment));

/** The files a map describes, for the quick count and the scan alike, one at a time; null for one that is left out. */
function* mapFiles(root, paths, maxBytes) {
  const generated = generatedNotes(root), realRoot = fs.realpathSync(root), themes = themeRoots(paths);
  for (const p of paths) {
    if (ownNotes(p, generated)) continue;
    if (leftOut(p)) { yield null; continue; }
    const abs = path.join(root, p);
    let st;
    try { st = fs.statSync(abs); } catch { continue; }
    if (!st.isFile()) continue;
    try { if (!fs.realpathSync(abs).startsWith(realRoot + path.sep)) { yield null; continue; } } catch { yield null; continue; }
    const { category, lang } = classify(p, st.size, { themes });
    if (!textCategory(category) || st.size > maxBytes) { yield null; continue; }
    let bytes;
    try { bytes = fs.readFileSync(abs); } catch { bytes = Buffer.alloc(0); }
    // A text file with a zero byte in it is no text, whatever its name says.
    if (bytes.includes(0)) { yield null; continue; }
    yield { path: p, category, lang, st, text: () => bytes.toString('utf8') };
  }
}

/** How many files a scan would describe, without working out what is in them, and a key that changes when any of them does. */
export function quickLook(root, { maxFileKb = 2048 } = {}) {
  root = path.resolve(root);
  let paths = null;
  try { paths = listGitFiles(root).files; } catch {}
  paths ||= walkFiles(root);
  const seen = createHash('sha256');
  let files = 0;
  for (const file of mapFiles(root, paths, maxFileKb * 1024)) {
    if (file) { files++; seen.update(`${file.path}\0${file.st.size}\0${file.st.mtimeMs}\n`); }
  }
  return { files, key: seen.digest('hex') };
}

/**
 * Scan `root`. Returns { root, scannedAt, commit, files, problems } where each file is
 * { path, category, lang, bytes, loc, h, sig, symbols, imports, routes, tooLarge }.
 */
export function scanProject(root, { maxFileKb = 2048, details = true } = {}) {
  root = path.resolve(root);
  const problems = [];
  let listed = null;
  try {
    const r = listGitFiles(root);
    if (r.files != null) listed = r.files;
    else problems.push({ code: 'git_failed', message: /not a git repository/i.test(String(r.error)) ? "This folder has no saved history, so what changed is not known." : "The file history could not be read. The map uses the files in this folder." });
  } catch {
    problems.push({ code: 'git_failed', message: "The file history could not be read. The map uses the files in this folder." });
  }
  const paths = listed || walkFiles(root);
  if (!paths.length) problems.push({ code: 'no_files', message: 'No readable project files were found in this folder.' });
  const fileSet = new Set(paths);
  const files = [];
  let omitted = 0;
  for (const file of mapFiles(root, paths, maxFileKb * 1024)) {
    if (!file) { omitted++; continue; }
    const { path: p, category, lang, st, text } = file, f = { path: p, category, lang, bytes: st.size, loc: 0 }, src = text();
    f.role = contentRole(src, f);
    f.references = inputKind(f)==='source' ? contentReferences(src) : [];
    f.loc = src.split('\n').filter((l) => l.trim()).length;
    f.h = hash(src);
    if (category === 'code' && inputKind(f)==='source' && src.length && CODE_EXTS_FALLBACK.test(p)) {
      try {
        if(details || !/\.(?:[cm]?js|jsx|ts|tsx|vue|svelte)$/i.test(p)) Object.assign(f, extract(src, lang, p));
        else f.imports=quickImports(src);
        f.routes = extractServerRoutes(src.replace(/\breq\.url\b/g,'pathname')).map((r) => ({ ...r, file: p }));
        f.sig = hash(JSON.stringify([(f.symbols || []).map((s) => s.name).sort(), (f.routes || []).map((r) => `${r.method} ${r.path}`).sort(), f.doc || '']));
      } catch (e) { f.extractError = String(e.message || e); }
    }
    files.push(f);
  }
  if (omitted) problems.push({code:'omitted',message:`${omitted} ${omitted===1 ? 'file was' : 'files were'} left out: project tools and settings, generated or locked files, images, files too large to read, or links outside this folder.`});
  // resolve imports to project files: the raw material for the map's links
  for (const f of files) {
    if (!f.imports) continue;
    for (const imp of f.imports) imp.resolved = resolveImport(imp.spec, f.path, fileSet);
  }
  for (const f of files) for (const ref of f.references || []) {
    let target=null;
    if (ref.kind==='request') target=files.find(other=>other.routes?.some(route=>route.path===ref.spec.split('?')[0]));
    else target=files.find(other=>other.path===resolveImport(ref.spec,f.path,fileSet));
    if (target && target.path!==f.path) (f.imports ||= []).push({...ref,resolved:target.path});
  }
  let commit = null;
  try { commit = gitRun(root, ['rev-parse', 'HEAD']).out?.trim() || null; } catch {}
  return { root: toPosix(root), scannedAt: new Date().toISOString(), commit, files, problems };
}

/** Evidence in the content wins over the containing folder for a small project. */
function contentRole(source, file) {
  if (file.category === 'data' || file.lang === 'sql') return 'data';
  if (file.category === 'docs') return 'docs';
  if (file.category === 'config') return 'data';
  if (/\b(?:createServer|Deno\.serve|Bun\.serve)\s*\(|\.listen\s*\(|\bapp\.(?:get|post|put|delete|use)\s*\(/.test(source)) return 'server';
  if (['html','css','scss'].includes(file.lang) || /\b(?:document|window)\.|\b(?:createRoot|addEventListener|useState)\s*\(|<\/?[A-Za-z][^>]*>|\bstruct\s+\w+\s*:\s*View\b/.test(source)) return 'app';
  return null;
}

function contentReferences(source) {
  const references=[];
  const patterns=[
    ['request', /\bfetch\s*\(\s*['"](\/[^'"]+)['"]/g],
    ['file', /<(?:script|link)\b[^>]*\b(?:src|href)=['"](\.?\.?\/[^'"]+)['"]/gi],
    ['file', /\b(?:readFileSync|readFile|URL)\s*\(\s*['"](\.\.?\/[^'"]+)['"]/g],
  ];
  for (const [kind,pattern] of patterns) for (const match of source.matchAll(pattern)) references.push({kind,spec:match[1],line:source.slice(0,match.index).split('\n').length});
  return references;
}

// Map planning needs dependency paths, not the full symbol catalogue.
function quickImports(source) {
  const imports=[];
  const pattern=/\b(?:import\s+(?:(?:type\s+)?(?:[\w$]+\s*,?\s*)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)?\s*from\s*)?|export\s+(?:type\s+)?(?:\{[^}]*\}|\*(?:\s+as\s+[\w$]+)?)\s*from\s*|(?:require|import)\s*\(\s*)['"]([^'"\n]+)['"]/g;
  const skip=/\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/;
  for(const match of source.matchAll(new RegExp(`${skip.source}|${pattern.source}`,'g')))if(match[1])imports.push({spec:match[1],line:source.slice(0,match.index).split('\n').length});
  return imports;
}
