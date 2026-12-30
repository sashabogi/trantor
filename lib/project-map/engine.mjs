// The engine: make, update and show the project map (schema trantor/project-map@1 — one
// JSON per project, plain words; whatever could not be found out stands in "missing", never
// as a zero that looks like a fact). Never more than one update runs per project at a time;
// a cut run resumes from its naming-state file.
import fs from 'node:fs';
import path from 'node:path';
import { join } from 'node:path';
import { resolveProject, readConfig } from './project.mjs';
import { scanProject, quickLook } from './scan.mjs';
import { groupFiles, languageShares, KINDS } from './group.mjs';
import { recentCommits, describeRecent } from './recent.mjs';
import { fallbackFileName, humanize, nameProject, prepareNamingEstimate, estimateNaming, chooseNamer, AGENTS } from './name.mjs';
import { maskSecrets } from './floorplan/mask.mjs';
import { gitRun } from './floorplan/common.mjs';
import { INPUT_POLICY,inputKind } from './input-shape.mjs';
import { planNaming } from './naming-budget.mjs';
import { namingAvailability } from './naming-plan.mjs';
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
const quoteFile = (project, env) => join(mapHome(project, env), 'quote.json');
const namingFile = (project, env) => join(mapHome(project, env), 'naming-state.json');
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const writeJson = (file, value) => { fs.mkdirSync(path.dirname(file), { recursive: true }); const tmp = `${file}.${process.pid}.tmp`; fs.writeFileSync(tmp, JSON.stringify(value)); fs.renameSync(tmp, file); };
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
  return {
    namer: AGENTS.includes(namer) || namer === 'auto' ? namer : null,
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
      endSaving(project, env);
      recordError(project, 'The last run stopped before it finished. The next one goes on from there.', env);
      result = release;
    }, { waitMs: 5_000 });
  } catch {
    return null; // the mutex stayed busy: another process is mid take/recovery
  }
  return result;
}

/** The map is saved and sent: only now is the run over for whoever watches it. */
export function endSaving(project, env = process.env) {
  const state = readJson(namingFile(project, env));
  if (state?.phase === 'saving') writeJson(namingFile(project, env), { ...state, phase: 'finished' });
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
  const parentId = (g) => g.parent || (!g.label && g.kind === 'library' && serverId && g.id !== serverId && /^(shared|lib|core|common)$/.test(g.id) ? serverId : null);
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
    ...[['tooLarge','too large to read'],['extractError','not readable in detail']].flatMap(([key,reason])=>{const n=scan.files.filter(f=>f[key]).length;return n ? [{part:null,why:`${n} ${n===1?'file was':'files were'} ${reason}, so some details may be missing.`}] : [];}),
  ];
  const mappedFiles = groups.flatMap(g=>g.files);
  return {
    schema: SCHEMA,
    project,
    madeAt: new Date().toISOString(),
    commit: scan.commit || previous?.commit || '',
    summary: names.summary,
    stats: {
      files: files.length,
      lines: mappedFiles.reduce((s, f) => s + (f.loc || 0), 0),
      routes: routes.length,
    },
    parts, files, links, flows, recent, missing,
  };
}

/** Count the source worksheets, expected answers and CLI context before naming. */
export function estimate(scan, { root = process.cwd(), project = '', agent = null, plan = null, prepared } = {}) {
  const groups = groupFiles(scan.files);
  const options={root,project,groups,links:partLinks(groups),agent,plan};
  prepared ||= prepareNamingEstimate({...options,recentPaths:recentCommits(root,{limit:5}).flatMap(c=>c.files)});
  const quotes=AGENTS.map(provider=>[provider,estimateNaming({...options,prepared,agent:provider})]);
  return quoteOf(Object.fromEntries(quotes),{agent,plan});
}
/** One answer from the three plans' quotes; without a plan it is counted for Codex. */
function quoteOf(plans,{agent=null,plan=null}={}) {
  const quotes=Object.entries(plans),quote={...plans[agent || 'codex'],with:agent,plan};
  quote.byPlan=Object.fromEntries(quotes.map(([provider,value])=>[provider,value.tokens]));
  quote.describesByPlan=Object.fromEntries(quotes.map(([provider,value])=>[provider,value.describes]));
  return quote;
}

export { PLAN_NAMES } from './naming-plan.mjs';

/** Explicit choice wins; auto reads the same fresh quota ledger as capacity. */
export async function resolveNamer(settings, withAgent, options = {}) {
  return (await chooseNamer({ settings, withAgent, ...options })).agent;
}

/** A quote for the CLI before a map exists; it makes no model calls. */
export async function estimateMap({ root = process.cwd(), project, env = process.env, withAgent, capacity } = {}) {
  project ||= resolveProject(root);
  const availability=await namingAvailability(env);
  const choice = await chooseNamer({ settings: mapSettings(project, env), withAgent, project, env, capacity, availability });
  return refreshEstimate(quoteOf(countQuote({root,project,env}),choice),{env,availability,why:choice.why});
}

const quoteKey = root => { const look=quickLook(root);return {...look,key:`${INPUT_POLICY}:${path.resolve(root)}:${look.key}`}; };
/** What each plan would take, worked out once for the files as they are now. */
export function countQuote({root=process.cwd(),project,env=process.env,look=quoteKey(root)}) {
  const kept=readJson(quoteFile(project,env));
  if (kept?.key===look.key && kept.plans) return kept.plans;
  try {
    const groups=groupFiles(scanProject(root,{details:false}).files),options={root,project,groups,links:partLinks(groups)};
    const prepared=prepareNamingEstimate({...options,recentPaths:recentCommits(root,{limit:5}).flatMap(c=>c.files)});
    const plans=Object.fromEntries(AGENTS.map(agent=>[agent,estimateNaming({...options,prepared,agent})]));
    writeJson(quoteFile(project,env),{key:look.key,plans});
    return plans;
  } catch (error) { writeJson(quoteFile(project,env),{key:look.key,failed:true}); throw error; }
}
/**
 * The answer for a page that must not wait: the whole quote when it was worked out for these files,
 * else `counting` with the number of files, and the caller has it worked out beside this.
 */
export async function quickEstimate({root=process.cwd(),project,env=process.env,withAgent,capacity}={}) {
  const look=quoteKey(root),kept=readJson(quoteFile(project,env)),known=kept?.key===look.key;
  const availability=await namingAvailability(env);
  const ask={settings:mapSettings(project,env),project,env,capacity,availability,timeoutMs:1500};
  // A plan named in Settings is taken as it is; whether every plan is nearly empty is asked beside it.
  const auto=await chooseNamer({...ask,withAgent:'auto'}),choice=(withAgent ?? ask.settings.namer)==='auto' ? auto : await chooseNamer({...ask,withAgent});
  const refresh=async quote=>({...await refreshEstimate(quote,{env,availability,why:choice.why}),...(auto.low && {low:auto.low})});
  if (known && kept.plans) return {estimate:await refresh(quoteOf(kept.plans,choice)),counting:null};
  if (known && kept.failed) return {estimate:null,counting:null};
  return {estimate:null,counting:await refresh({files:look.files,with:choice.agent,plan:choice.plan})};
}
/** Works the quote out unless somebody else is at it. */
export function countQuoteOnce(options) {
  const env=options.env || process.env,file=join(mapHome(options.project,env),'quote.lock');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  if (fs.existsSync(file) && lockStale(file)) { try { fs.unlinkSync(file); } catch {} }
  try { fs.writeFileSync(file,String(process.pid),{flag:'wx'}); } catch { return false; }
  try { countQuote({...options,env});return true; }
  finally { try { fs.unlinkSync(file); } catch {} }
}

const NO_PLAN = { low:'No signed-in plan has enough left to start now.', none:'Choose a signed-in plan.', unknown:'Choose a signed-in plan. Its remaining allowance could not be checked.' };

/** Refresh local sign-in evidence without rescanning project files. */
export async function refreshEstimate(quote,{env=process.env,availability,why='unknown'}={}) {
  if (!quote) return null;
  availability ||= await namingAvailability(env);
  const result={...quote};
  result.available=availability.filter(row=>row.available).map(row=>row.provider);
  result.possible=availability.filter(row=>row.installed).map(row=>row.provider);
  result.signedIn=Object.fromEntries(availability.map(row=>[row.provider,row.available]));
  if (result.with && !result.available.includes(result.with)) { result.with=null; result.plan=null; }
  if (!result.with) result.reason=result.available.length ? NO_PLAN[why] : 'Sign in first to make a map: Claude, Codex or Kimi.';
  else delete result.reason;
  return result;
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
  const requested=opts.withAgent ?? settings.namer;
  const availability=requested==='auto' && !opts.runCall ? await namingAvailability(env) : undefined;
  const { agent, plan, why } = await chooseNamer({ settings, withAgent: opts.withAgent, project, env, capacity: opts.capacity, availability });
  const scan = scanProject(root,{details:false});
  const groups = groupFiles(scan.files);
  const previous = loadMap(project, env);
  const isUpdate = !!previous;
  if (requested==='auto' && !agent && !previous) {
    const error=why==='low' || availability?.some(row=>row.available) ? NO_PLAN[why] : 'Sign in first, then choose Claude, Codex or Kimi. No signed-in plan with a current allowance is available.';
    recordError(project,error,env);
    return {made:false,reason:'no-naming-plan',error};
  }
  const links=partLinks(groups),recentPaths=recentCommits(root,{limit:5}).flatMap(c=>c.files);
  const previousHashes=loadState(project,env)?.hashes || {};
  let checkpoint={};
  try{checkpoint=JSON.parse(fs.readFileSync(join(mapHome(project,env),'naming-state.json'),'utf8'));}catch{}
  const skillsAgain=checkpoint.inputPolicy===1;
  const refreshInputs=!skillsAgain && checkpoint.inputPolicy!==INPUT_POLICY && [...scan.files,...(previous?.files || [])].some(f=>inputKind(f)!=='source');
  const oldFiles=new Map((previous?.files || []).map(f=>[f.path,f]));
  const deferred=new Set(checkpoint.deferred || []);
  const eligiblePaths=previous && !refreshInputs ? new Set(scan.files.filter(f=>previousHashes[f.path]!==f.h || skillsAgain && inputKind(f)==='skill' || checkpoint.pending?.[`file:${f.path}`] || !oldFiles.get(f.path)?.summary && !deferred.has(f.path)).map(f=>f.path)) : undefined;
  const prepared=prepareNamingEstimate({root,project,groups,links,recentPaths,eligiblePaths});
  const work={...planNaming(prepared,agent,project),allItems:prepared.allItems,priority:prepared.allPriority,isUpdate};
  const est = estimate(scan, { root, project, agent, plan,prepared });
  if(work.blocked)return {made:false,reason:'too-many-parts',error:'This project has too many parts to describe within the 400,000-token limit.'};
  if (!isUpdate && !opts.yes) {
    const ok = opts.ask && await opts.ask({ ...est, project });
    if (!ok) return { made: false, reason: 'not-approved' };
  }
  const persist=(names,incomplete=false)=>{
    const map=buildMap({project,root,scan,groups,names,previous});
    if(incomplete && previous)map.commit=previous.commit || '';
    const json=JSON.stringify(map,null,2);
    if(json.length>MAX_MAP_BYTES)return null;
    fs.mkdirSync(mapHome(project,env),{recursive:true});
    const write=(file,body)=>{const tmp=`${file}.${process.pid}.tmp`;fs.writeFileSync(tmp,body);fs.renameSync(tmp,file);};
    write(mapFile(project,env),json+'\n');
    write(stateFile(project,env),JSON.stringify({scannedAt:scan.scannedAt,hashes:Object.fromEntries(scan.files.filter(f=>f.h).map(f=>[f.path,f.h])),byModel:names.byModel,estimate:est,error:names.error||null,incomplete},null,2));
    return map;
  };
  const names = await nameProject({
    root, project, groups, links, previous, work,
    previousHashes,
    stateFile: join(mapHome(project, env), 'naming-state.json'),
    agent, runCall: opts.runCall, onProgress: opts.onProgress,
    onPartial:async names=>{if(persist(names,true)) await opts.onSaved?.();},
    concurrency: opts.concurrency, env, scratch: opts.scratch, lastPhase: opts.lastPhase,
  });
  if (agent && !previous && names.named === 0 && names.error) {
    recordError(project,names.error,env);
    return {made:false,reason:'naming-failed',error:names.error};
  }
  if(previous && !agent){
    const error=why==='low' ? NO_PLAN.low : 'Choose a signed-in plan to update this map; the saved map has been kept.';
    recordError(project,error,env);return {made:false,reason:'no-naming-plan',error,map:previous};
  }
  if(previous && !names.updated && (names.error || names.failed)){
    const error=names.error || 'No new descriptions could be made; the saved map has been kept. Try Update again.';
    recordError(project,error,env);return {made:false,reason:'naming-failed',error,map:previous};
  }
  const byModel = names.byModel;
  if (!agent) names.missing.push({part:null,why:'Choose a signed-in plan to add descriptions to this map.'});
  const map=persist(names,!!names.error);
  if(!map)return {made:false,reason:'too-large'};
  return {made:true,map,mapFile:mapFile(project,env),estimate:est,byModel};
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
    const done = ns.completed ?? 0;
    if (ns.startedAt && Number.isFinite(ns.total)) {
      progress = { done, total: ns.total, startedAt: ns.startedAt };
      if (ns.phase) progress.phase = ns.phase;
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
  return { state: making ? 'making' : map ? 'ready' : 'none', map, progress, behind, error: recorded || (stopped || map && !making && loadState(project,env)?.incomplete ? 'The last run stopped before it finished. The next one goes on from there.' : null) };
}
