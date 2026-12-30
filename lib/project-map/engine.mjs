// The engine: make, update and show the project map (schema trantor/project-map@1 — one
// JSON per project, plain words; whatever could not be found out stands in "missing", never
// as a zero that looks like a fact). Never more than one update runs per project at a time;
// a cut run resumes from its naming-state file.
import fs from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { resolveProject, readConfig } from './project.mjs';
import { scanProject } from './scan.mjs';
import { groupFiles, languageShares, KINDS } from './group.mjs';
import { recentCommits, describeRecent } from './recent.mjs';
import { fallbackFileName, humanize, nameProject, estimateNaming, chooseNamer, AGENTS } from './name.mjs';
import { maskSecrets } from './floorplan/mask.mjs';
import { gitRun } from './floorplan/common.mjs';
import { withFileLock } from '../file-lock.mjs';

export const SCHEMA = 'trantor/project-map@1';
export const MAX_MAP_BYTES = 2 * 1024 * 1024;

/** Where a project's map lives on the machine that has the project. */
export function mapHome(project, env = process.env) {
  const dir = env.AGENT_BUS_DIR || env.RELAY_DATA_DIR || join(env.HOME || process.env.HOME || '/tmp', '.agent-bus');
  return join(dir, 'maps', project);
}
const mapFile = (project, env) => join(mapHome(project, env), 'map.json');
const stateFile = (project, env) => join(mapHome(project, env), 'state.json');
const lockFile = (project, env) => join(mapHome(project, env), 'update.lock');
const lockPid = (file) => {
  try {
    const pid = parseInt(fs.readFileSync(file, 'utf8'), 10);
    return Number.isInteger(pid) ? pid : null;
  } catch { return null; }
};
const pidAlive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};
// An empty or unreadable lock is a writer between wx-open and the pid write: held for a
// grace window, stale only after it. A lock with a parseable pid is stale once its
// process is gone.
const lockStale = (file) => {
  const pid = lockPid(file);
  if (pid !== null) return !pidAlive(pid);
  try { return Date.now() - fs.statSync(file).mtimeMs > 10_000; } catch { return false; }
};

/** The operator's yes: which agent may name, and whether updates may run by themselves. */
export function mapSettings(project, env = process.env) {
  const cfg = readConfig(env);
  const of = (o) => (o && !Array.isArray(o) ? o : {});
  const projects = of(cfg.projects);
  const mine = of(projects[project]);
  const namer = mine.map?.names ?? mine.map?.namer ?? cfg.map?.names ?? cfg.map?.namer ?? null;
  const update = mine.map?.update ?? cfg.map?.update ?? 'never';
  return {
    namer: AGENTS.includes(namer) || namer === 'auto' ? namer : null,
    update: update === 'daily' ? 'daily' : 'never',
  };
}

/** One update per project: the lock also tells a later update what changed meanwhile. */
export function acquireLock(project, env = process.env) {
  fs.mkdirSync(mapHome(project, env), { recursive: true });
  const file = lockFile(project, env);
  const release = () => { try { fs.unlinkSync(file); } catch {} };
  const take = () => {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch { return false; }
  };
  // Every take and every stale recovery goes through the same short mutex: the main lock
  // can never be renamed or unlinked while another process is mid-take, so a live lock is
  // never moved and no absent-path window ever opens.
  let result = null;
  try {
    withFileLock(file, () => {
      if (take()) { result = release; return; }
      // a lock left by a run whose process is gone would block every later map: take it back
      if (!lockStale(file)) return;
      try { fs.unlinkSync(file); } catch { return; }
      if (!take()) return;
      recordError(project, 'the previous map run stopped before it finished; this run goes on from where it was', env);
      result = release;
    }, { waitMs: 5_000 });
  } catch {
    return null; // the mutex stayed busy: another process is mid take/recovery
  }
  return result;
}

export function loadMap(project, env = process.env) {
  try { return JSON.parse(fs.readFileSync(mapFile(project, env), 'utf8')); } catch { return null; }
}
export function loadState(project, env = process.env) {
  try { return JSON.parse(fs.readFileSync(stateFile(project, env), 'utf8')); } catch { return null; }
}

/** Plain-words route list for the server's part: every request the scan saw it answer. */
function routeSteps(groups) {
  const steps = [];
  for (const g of groups) {
    if (g.kind !== 'server') continue;
    for (const f of g.files) {
      for (const r of f.routes || []) {
        steps.push({ from: g.id, to: g.id, text: `${r.method === '*' ? 'Answers' : r.method} ${r.path}${r.exact ? '' : ' and everything under it'} — one of the requests the server answers.`, route: { method: r.method, path: r.path } });
      }
    }
  }
  return steps;
}

/** Links between parts from resolved imports, with one example each. */
function partLinks(groups) {
  const partOf = new Map();
  for (const g of groups) for (const f of g.files) partOf.set(f.path, g.id);
  const links = new Map();
  for (const g of groups) {
    for (const f of g.files) {
      for (const imp of f.imports || []) {
        if (!imp.resolved) continue;
        const to = partOf.get(imp.resolved);
        if (!to || to === g.id) continue;
        const key = `${g.id}\x00${to}`;
        if (!links.has(key)) links.set(key, { from: g.id, to, kind: 'uses', count: 0, examples: [] });
        const link = links.get(key);
        link.count++;
        if (link.examples.length < 3) link.examples.push({ from: f.path, to: imp.resolved, line: imp.line || 1 });
      }
    }
  }
  return [...links.values()];
}

function buildMap({ project, root, scan, groups, names, previous, maxRecent = 5 }) {
  const commits = recentCommits(root, { limit: maxRecent });
  const recent = commits.map(c => describeRecent(c, groups, names));
  // changed: files of the part (with everything inside it) that a "recent" entry touched.
  const recentFiles = new Set(commits.flatMap((c) => c.files));
  const serverId = groups.find((o) => o.kind === 'server')?.id;
  const parentId = (g) => g.parent || (g.kind === 'library' && serverId && g.id !== serverId && /^(shared|lib|core|common)$/.test(g.id) ? serverId : null);
  const children = new Map(groups.map((g) => [g.id, groups.filter((o) => parentId(o) === g.id)]));
  const withChildren = (g) => [g, ...(children.get(g.id) || [])];
  // one plain sentence of at most 70 characters for the card; empty when unknown.
  const short = (text) => {
    const s = String(text || '').split('\n')[0].trim();
    if (!s) return '';
    return s.length > 70 ? s.slice(0, 69).trimEnd() + '…' : s;
  };
  const parts = groups.map((g) => {
    const mine = withChildren(g);
    const summary = maskSecrets(names.parts[g.id]?.summary || '', { path: g.id, lang: 'markdown', category: 'docs' });
    return {
      id: g.id,
      name: names.parts[g.id]?.name || humanize(g.id),
      kind: KINDS.includes(g.kind) ? g.kind : 'library',
      summary,
      short: short(names.parts[g.id]?.short || summary),
      files: mine.reduce((s, x) => s + x.files.length, 0),
      lines: mine.reduce((s, x) => s + x.files.reduce((a, f) => a + (f.loc || 0), 0), 0),
      languages: languageShares(g),
      parent: parentId(g),
      changed: mine.reduce((s, x) => s + x.files.filter((f) => recentFiles.has(f.path)).length, 0),
    };
  });
  const files = groups.flatMap((g) => g.files.map((f) => ({
    path: f.path,
    part: g.id,
    name: names.files[f.path]?.name || fallbackFileName(f.path),
    short: short(names.files[f.path]?.short),
    summary: maskSecrets(names.files[f.path]?.summary || '', { path: f.path, lang: f.lang, category: f.category }),
  })));
  const links = partLinks(groups);
  const routes = routeSteps(groups);
  const flows = names.flows;
  const missing = [
    ...names.missing,
    ...scan.problems.map((p) => ({ part: null, why: p.message })),
    ...scan.files.filter((f) => f.tooLarge).map((f) => ({ part: f.path.split('/')[0], why: `${f.path} was too large to read, so the map counts it but cannot say what is inside.` })),
    ...scan.files.filter((f) => f.extractError).map((f) => ({ part: f.path.split('/')[0], why: `${f.path} could not be read in detail (${f.extractError}).` })),
  ];
  const codeFiles = scan.files.filter((f) => f.category === 'code');
  return {
    schema: SCHEMA,
    project,
    madeAt: new Date().toISOString(),
    commit: scan.commit || previous?.commit || '',
    summary: names.summary,
    stats: {
      files: codeFiles.length,
      lines: codeFiles.reduce((s, f) => s + (f.loc || 0), 0),
      routes: routes.length,
    },
    parts, files, links, flows, recent, missing,
  };
}

/** Count the source worksheets, expected answers and CLI context before naming. */
export function estimate(scan, { root = process.cwd(), project = '', agent = null, plan = null } = {}) {
  const groups = groupFiles(scan.files);
  return { ...estimateNaming({ root, project, groups, links: partLinks(groups), agent, plan }), with: agent };
}

export { PLAN_NAMES } from './naming-plan.mjs';

/** Explicit choice wins; auto reads the same fresh quota ledger as capacity. */
export async function resolveNamer(settings, withAgent, options = {}) {
  return (await chooseNamer({ settings, withAgent, ...options })).agent;
}

/** A quote for the CLI before a map exists; it makes no model calls. */
export async function estimateMap({ root = process.cwd(), project, env = process.env, withAgent, capacity } = {}) {
  project ||= resolveProject(root);
  const choice = await chooseNamer({ settings: mapSettings(project, env), withAgent, project, env, capacity });
  return estimate(scanProject(root), { root, project, ...choice });
}

/**
 * Make or update the map. opts: { root, project, yes, withAgent, runCall, onProgress, ask }.
 * `ask` returns a promise for the operator's yes before the first map.
 */
export async function makeMap(opts = {}) {
  const root = path.resolve(opts.root || process.cwd());
  const env = opts.env || process.env;
  const project = opts.project || resolveProject(root);
  const settings = mapSettings(project, env);
  const { agent, plan } = await chooseNamer({ settings, withAgent: opts.withAgent, project, env, capacity: opts.capacity });
  const scan = scanProject(root);
  const groups = groupFiles(scan.files);
  const previous = loadMap(project, env);
  const isUpdate = !!previous;
  const est = estimate(scan, { root, project, agent, plan });
  if (!isUpdate && !opts.yes) {
    const ok = opts.ask && await opts.ask({ ...est, project });
    if (!ok) return { made: false, reason: 'not-approved' };
  }
  const names = await nameProject({
    root, project, groups, links: partLinks(groups), previous,
    previousHashes: loadState(project, env)?.hashes || {},
    stateFile: join(mapHome(project, env), 'naming-state.json'),
    agent, runCall: opts.runCall, onProgress: opts.onProgress,
    concurrency: opts.concurrency, env, scratch: opts.scratch,
  });
  const byModel = names.byModel;
  const map = buildMap({ project, root, scan, groups, names, previous });
  if (!agent) {
    map.missing.push({ part: null, why: 'No naming agent is available. Previous descriptions are kept; new files have fallback names (set map.namer, or use --with codex|claude|kimi).' });
  }
  fs.mkdirSync(mapHome(project, env), { recursive: true });
  const json = JSON.stringify(map, null, 2);
  if (json.length > MAX_MAP_BYTES) return { made: false, reason: 'too-large', bytes: json.length };
  fs.writeFileSync(mapFile(project, env), json + '\n');
  fs.writeFileSync(stateFile(project, env), JSON.stringify({ scannedAt: scan.scannedAt, hashes: Object.fromEntries(scan.files.filter((f) => f.h).map((f) => [f.path, f.h])), byModel, estimate: est, error: null }, null, 2));
  return { made: true, map, mapFile: mapFile(project, env), estimate: est, byModel };
}

/** Why the last run stopped, in words, for "trantor map show". */
export function recordError(project, error, env = process.env) {
  const st = loadState(project, env) || {};
  st.error = String(error || '').slice(0, 500);
  fs.mkdirSync(mapHome(project, env), { recursive: true });
  fs.writeFileSync(stateFile(project, env), JSON.stringify(st, null, 2));
}

/**
 * What "trantor map show --json" answers: the state of the map, live progress while a make or
 * update runs, how far the project is behind the map, and why the last run stopped.
 */
export function statusInfo(project, { root = process.cwd(), env = process.env } = {}) {
  const map = loadMap(project, env);
  let making = false;
  let stopped = false;
  try {
    const file = lockFile(project, env);
    if (fs.existsSync(file)) {
      if (lockStale(file)) stopped = true;
      else making = true;
    }
  } catch {}
  let progress = null;
  try {
    const ns = JSON.parse(fs.readFileSync(join(mapHome(project, env), 'naming-state.json'), 'utf8'));
    const done = Object.values(ns.done || {}).filter((v) => v && !v.failed && !v.fallbackKept).length + (ns.projectSummary ? 1 : 0);
    if (ns.startedAt && ns.total) {
      progress = { done, total: ns.total, startedAt: ns.startedAt };
      if (ns.pause) progress.pause = ns.pause;
    }
  } catch {}
  let behind = null;
  if (map?.commit && root) {
    const count = gitRun(root, ['rev-list', '--count', `${map.commit}..HEAD`]);
    const names = gitRun(root, ['diff', '--name-only', `${map.commit}..HEAD`]);
    if (count.out !== null && names.out !== null) {
      const commits = parseInt(count.out, 10);
      behind = { commits: Number.isFinite(commits) ? commits : null, files: names.out.split('\n').filter(Boolean).length };
    }
  }
  const recorded = loadState(project, env)?.error || null;
  return { state: making ? 'making' : map ? 'ready' : 'none', map, progress, behind, error: recorded || (stopped ? 'the last map run stopped before it finished; a new make goes on from where it was' : null) };
}
