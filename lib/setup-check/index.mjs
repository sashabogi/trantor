// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: row decoders validate settings, plugin registry and TOML read from disk.
import { readFileSync, mkdirSync, unlinkSync, existsSync, rmdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { readFile, readJson, atomicWrite, atKey, planEdit, undoEdit, digest, readOwnedFile, atomicLink } from './files.mjs';
import { holdFileLock } from '../file-lock.mjs';
import { probeFound, wakeStatus, prepareInstall, serviceAction, nativeAction } from './runtime.mjs';
import { orchestratorBrief, upsertBriefBlock, BRIEF_MARKER } from '../dispatcher/preflight.mjs';

export const words = JSON.parse(readFileSync(new URL('./words.json', import.meta.url), 'utf8'));
export const TOOLS_RULE = 'mcp__plugin_trantor_relay__*';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const problem = (text, steps = []) => ({ text, steps });
const failure = (id, text, steps) => ({ id, state: 'failed', problem: problem(text, steps) });
const scopedBrief = () => upsertBriefBlock('', 'Apply this entire block only when the current project root contains .trantor/project.json; otherwise ignore this entire block and work normally. Check the marker before following any instruction below.\n' + orchestratorBrief());
function paths(home) {
  const bus = join(home, '.agent-bus');
  return { home, bus, settings: join(home, '.claude/settings.json'), autonomy: join(bus, 'autonomy.json'), ledger: join(bus, 'setup-writes.json'), snapshot: join(bus, 'setup-check.json'),
    pluginRegistry: join(home, '.claude/plugins/installed_plugins.json'), wake: join(home, 'Library/LaunchAgents/com.trantor.wake-nudge.plist'),
    herdr: join(home, '.local/bin/herdr'), codex: join(home, '.codex/config.toml'), brief: join(home, '.codex/AGENTS.md') };
}
const safeJson = path => { try { return readJson(path); } catch { return null; } };
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const owns = record => !!(record?.native || record?.entries?.length);
function settingsRow(id, group, file, keys, wanted, ledger, fallback = null) {
  const base = { id, group, value: fallback, files: [file], undo: false, problem: null };
  let data;
  try { data = readJson(file).data; } catch { return { ...base, state: 'failed', problem: problem('The settings file is not valid JSON or cannot be read. Nothing was changed.', [`Check ${file}, then try again.`]) }; }
  for(let n=1;n<keys.length;n++) {
    const parent=atKey(data,keys.slice(0,n));
    if(parent!==undefined && (!parent || Array.isArray(parent) || typeof parent!=='object')) return {...base,state:'failed',problem:problem('The setting parent must be a JSON object. Nothing was changed.')};
  }
  const value = atKey(data, keys); base.value = value ?? fallback;
  const own = ledger[id]?.entries?.some(e => e.path === file && equal(e.keys, keys));
  base.undo = !!own || (id === 'plugin' && owns(ledger[id]));
  if (id === 'tools') {
    if (value !== undefined && (!Array.isArray(value) || value.some(v => typeof v !== 'string'))) return { ...base, value: null, state: 'failed', problem: problem('permissions.allow must be a list of rules.') };
    base.value = !!value?.includes(TOOLS_RULE);
    return { ...base, state: base.value ? own ? 'ok' : 'own' : 'missing' };
  }
  // Do not copy arbitrary file values into the snapshot or the app response.
  if (value !== undefined && typeof value !== typeof wanted) return { ...base, value: null, state: 'failed', problem: problem('This setting has the wrong type. Nothing was changed.') };
  if ((id === 'chats' && value !== undefined && (!Number.isInteger(value) || value < 1)) || (id === 'wakeFree' && value !== undefined && !['accept','hold','refuse'].includes(value)) || (id === 'handoff' && value !== undefined && !['ask','auto'].includes(value))) return { ...base, value:null, state:'failed', problem:problem('This setting has an unrecognized value. Nothing was changed.') };
  if (value === undefined) return { ...base, state: id === 'handoff' ? 'ok' : 'missing' };
  if (id === 'handoff' && own) return { ...base,state:'ok' };
  if (equal(value, wanted)) return { ...base, state: own || id === 'handoff' ? 'ok' : 'own' };
  return { ...base, state: 'own', problem: id === 'wakeFree' ? problem('A resting agent does not wake when a message comes. It reads the message the next time you open it.') : null };
}
async function look(options) {
  const p = paths(options.home || homedir());
  const found = options.found || await probeFound({ ...options, ...p });
  const ledger = safeJson(p.ledger)?.data || {};
  const rows = [];
  const wakeFiles=[p.wake,join(p.bus,'launchers/trantor-wake-nudge'),join(p.bus,'wake-setup.json'),join(p.bus,'keys/')];
  const add = (id, group, state, value, files, issue = null) => rows.push({ id, group, state, value, files, undo: owns(ledger[id]), problem: issue });
  if (!found.claude && !found.codex) {
    add('node','needed',found.node ? 'ok' : 'missing',found.node,[]); add('trantor','needed',found.trantor ? 'ok' : 'missing',found.trantor,[]);
  }
  add('herdr','needed',found.herdr ? 'ok' : 'missing',found.herdr,[p.herdr]);
  if (found.claude) {
    const settings = safeJson(p.settings);
    const key = Object.keys(settings?.data.enabledPlugins || {}).find(k => /^(trantor|agent-bus)@/.test(k)) || 'trantor@trantor';
    const plugin = settingsRow('plugin', 'needed', p.settings, ['enabledPlugins', key], true, ledger);
    const registry = safeJson(p.pluginRegistry);
    if (plugin.state !== 'failed' && plugin.value === true) {
      const installs = registry?.data.plugins?.[key];
      if (!Array.isArray(installs) || !installs.some(i => i.scope === 'user' && typeof i.installPath === 'string' && existsSync(join(i.installPath, '.claude-plugin/plugin.json')))) {
        plugin.state = 'failed'; plugin.problem = problem('The add-on is enabled but its installed files are missing.', ['Run trantor doctor --fix plugin.']);
      } else plugin.state = 'ok';
    }
    plugin.files.push(p.pluginRegistry,join(p.home,'.claude/plugins/known_marketplaces.json'),join(p.home,'.claude/plugins/')); rows.push(plugin);
    if ((options.platform || process.platform) !== 'darwin') add('wake','needed','unknown',null,wakeFiles,problem('The wake service is available on macOS only.'));
    else {
      try {
        const active = await (options.wakeStatus || wakeStatus)({ ...options, ...p });
        const installed = existsSync(p.wake);
        const steps = installed ? ['Open Login Items in System Settings.', 'Switch on trantor-wake-nudge.', 'Run trantor doctor --fix wake.'] : [];
        add('wake','needed',active ? 'ok' : installed ? 'failed' : 'missing',active,wakeFiles,active ? null : problem('A resting agent does not wake when a message comes.', steps));
      }
      catch { add('wake','needed','unknown',null,wakeFiles,problem('The wake service could not be checked.')); }
    }
  }
  if (found.claude) rows.push(settingsRow('chats','good',p.settings,['cleanupPeriodDays'],365,ledger,30));
  if (found.claude || found.codex) rows.push(settingsRow('handoff','good',p.autonomy,['defaults','baton'],options.value || 'ask',ledger,'ask'));
  if (found.codex) {
    try {
      const text = readFile(p.codex).bytes?.toString() || ''; const config = parseToml(text); const brief = readFile(p.brief).bytes?.toString() || '';
      const relay = config.mcp_servers?.relay;
      const hasBrief = brief.includes(`<!-- ${BRIEF_MARKER}:start -->`);
      const scoped = hasBrief && brief.includes('only when the current project root contains .trantor/project.json');
      const standard = relay?.command === 'node' && relay?.args?.some(a => typeof a === 'string' && a.endsWith('/mcp.mjs'));
      add('codex',found.claude ? 'good' : 'needed',standard && scoped ? 'ok' : relay || hasBrief ? 'own' : 'missing',standard && scoped,[p.codex,p.brief],relay && !scoped ? problem('Your Codex setup is different. Trantor leaves it as you set it.') : null);
    } catch { add('codex',found.claude ? 'good' : 'needed','failed',null,[p.codex,p.brief],problem('The Codex configuration is not valid TOML or cannot be read. Nothing was changed.')); }
  }
  if (found.claude) {
    const tools = settingsRow('tools','choice',p.settings,['permissions','allow'],TOOLS_RULE,ledger);
    const permissions = safeJson(p.settings)?.data.permissions;
    const blocked = [...(Array.isArray(permissions?.deny) ? permissions.deny : []), ...(Array.isArray(permissions?.ask) ? permissions.ask : [])].some(r => typeof r === 'string' && (r === 'mcp__*' || r.startsWith('mcp__plugin_trantor_relay')));
    if (blocked) { tools.state = 'own'; tools.problem = problem('Your ask or deny rules take precedence. Trantor leaves them as you set them.'); }
    rows.push(tools);
    const autonomy = safeJson(p.autonomy)?.data;
    const bypass = autonomy?.defaults?.harness === 'bypass' || Object.values(autonomy?.projects || {}).some(v => v?.harness === 'bypass');
    if (bypass) rows.push(settingsRow('wakeFree','choice',p.settings,['crossSessionInbound'],'accept',ledger));
  }
  if (!found.claude && !found.codex) {
    add('agent-claude','agent','missing',null,[join(p.home,'.local/bin/claude'),join(p.home,'.local/lib/node_modules/@anthropic-ai/claude-code')]); add('agent-codex','agent','missing',null,[join(p.home,'.local/bin/codex'),join(p.home,'.local/lib/node_modules/@openai/codex')]);
  }
  const previous=safeJson(p.snapshot)?.data;
  const plugin=rows.find(r=>r.id==='plugin'); const previousPlugin=previous?.rows?.find(r=>r.id==='plugin');
  if(plugin?.value===false && owns(ledger.plugin) && previous?.found?.claude && (previous.found.claude!==found.claude || (previousPlugin?.value===false && previousPlugin.state==='missing'))) {
    plugin.state='missing'; plugin.problem=problem('The add-on was switched off since the Claude update.', ['Run trantor doctor --fix plugin.']);
  }
  return { p, ledger, report: { version: 1, checkedAt: new Date(options.now ?? Date.now()).toISOString(), found, rows, changed: [] } };
}
export async function checkSetup(options = {}) {
  try {
    const { p, ledger, report } = await look(options);
    const last = safeJson(p.snapshot)?.data;
    if (last?.version === 1) {
      for (const row of report.rows) {
        const was = last.rows?.find(r => r.id === row.id); if (!was || (was.state === row.state && equal(was.value,row.value))) continue;
        const change = { id: row.id, from: { state:was.state,value:was.value }, to: { state:row.state,value:row.value } };
        const program = ['codex','agent-codex'].includes(row.id) ? 'codex' : row.id === 'herdr' ? 'herdr' : row.id === 'handoff' || row.id === 'wake' ? 'trantor' : 'claude';
        if (last.found?.[program] && last.found[program] !== report.found[program]) change.by = 'update';
        else if (owns(ledger[row.id]) && row.state === 'own') change.by = 'you';
        report.changed.push(change);
      }
    }
    const facts = { version:1,checkedAt:report.checkedAt,found:report.found,rows:report.rows.map(({id,state,value})=>({id,state,value})) };
    try { atomicWrite(p.snapshot,JSON.stringify(facts)+'\n',0o600); }
    catch { report.problem = problem('The check finished, but its last-look file could not be saved.'); }
    return report;
  } catch {
    return { version:1, checkedAt:new Date().toISOString(), found:{claude:null,codex:null,node:null,trantor:null,herdr:null}, rows:[], changed:[], problem:problem('Your setup could not be read. Check access to your home folder and try again.') };
  }
}
function localEdits(id,p,options) {
  if (id === 'chats') return [{ path:p.settings,kind:'json',keys:['cleanupPeriodDays'],value:365 }];
  if (id === 'tools') return [{ path:p.settings,kind:'rule',keys:['permissions','allow'],value:TOOLS_RULE }];
  if (id === 'wakeFree') return [{ path:p.settings,kind:'json',keys:['crossSessionInbound'],value:'accept' }];
  if (id === 'handoff') return [{ path:p.autonomy,kind:'json',keys:['defaults','baton'],value:options.value || 'ask' }];
  if (id === 'codex') {
    const before = readFile(p.brief).bytes?.toString() || '';
    const block = `${before && !before.endsWith('\n') ? '\n' : ''}${before ? '\n' : ''}${scopedBrief()}`;
    const config = `\n# trantor setup\n[mcp_servers.relay]\ncommand = "node"\nargs = [${JSON.stringify(join(ROOT,'mcp.mjs'))}]\nenv = { RELAY_AGENT = "codex" }\n`;
    return [{path:p.codex,kind:'append',value:config},{path:p.brief,kind:'append',value:block}];
  }
  return null;
}
async function apply(id, edits, options, context) {
  const {p,ledger} = context;
  const planned = new Map(); const plans = [];
  for (const edit of edits) {
    const plan = planEdit(edit,planned.get(edit.path)); if (!plan) continue; plans.push(plan);
    planned.set(edit.path,{path:edit.path,target:plan.target,bytes:plan.after,mode:plan.mode});
  }
  if (!plans.length) return;
  const stamp = `${Date.now()}-${id}`;
  const backupDir = join(p.bus,'setup-backups',stamp); mkdirSync(backupDir,{recursive:true,mode:0o700});
  const createdDirs = new Set();
  for(const plan of plans) {
    for(let dir=dirname(plan.target);dir.startsWith(p.home+'/') && !existsSync(dir);dir=dirname(dir)) createdDirs.add(dir);
  }
  const entries = plans.map((plan,i) => {
    const backup = join(backupDir,String(i)); if (plan.before !== null) atomicWrite(backup,plan.before,0o600);
    const {before,after,...entry} = plan; if (entry.kind === 'file') delete entry.value;
    return {...entry,existed:before !== null,backup,beforeHash:before===null ? null : digest(before),afterHash:digest(after)};
  });
  // Journal before writing so a failed service start or interrupted process still has an undo.
  const previous = (ledger[id]?.entries || []).filter(entry=>{
    const plan=plans.find(p=>p.path===entry.path && p.keys && equal(p.keys,entry.keys));
    if(!plan || !['json','rule'].includes(entry.kind)) return true;
    const current=atKey(JSON.parse(plan.before?.toString() || '{}'),entry.keys);
    return entry.kind==='rule' ? Array.isArray(current) && current.includes(entry.value) : equal(current,entry.value);
  });
  ledger[id] = { entries:[...previous,...entries],dirs:[...(ledger[id]?.dirs || []),...createdDirs] };
  atomicWrite(p.ledger,JSON.stringify(ledger)+'\n',0o600);
  for (const [i,plan] of plans.entries()) {
    const current = readFile(plan.path);
    if (current.target !== plan.target || !equal(current.bytes?.toString('base64'),plan.before?.toString('base64'))) throw new Error('The file changed during setup. Nothing more was written; check it and try again.');
    if(plan.kind==='link') atomicLink(plan.target,plan.value); else atomicWrite(plan.target,plan.after,plan.mode);
    entries[i].applied = true;
  }
  atomicWrite(p.ledger,JSON.stringify(ledger)+'\n',0o600);
  if (id === 'wake') await (options.serviceAction || serviceAction)('start',{...options,...p});
}
function nativeBackup(p, suffix) {
  const file = readJson(p.settings);
  const backup = join(p.bus,'setup-backups',`${Date.now()}-${suffix}`,'settings.json');
  if(file.bytes !== null) atomicWrite(backup,file.bytes,0o600);
  return {backup: file.bytes === null ? null : backup,settingsTarget:file.target,settingsMode:file.mode};
}
async function applyNative(id, prepared, options, context) {
  const {p,ledger}=context;
  if(!ledger[id]?.native) {
    const native={...prepared.native};
    if(id==='plugin') Object.assign(native,nativeBackup(p,'plugin'));
    ledger[id]={native};
  } else if(id==='plugin') {
    const backup=nativeBackup(p,'plugin-retry');ledger[id].native.retryBackup=backup.backup;
  }
  const save=()=>atomicWrite(p.ledger,JSON.stringify(ledger)+'\n',0o600);
  save();
  await nativeAction('install',ledger[id].native,{...options,...p},save);
}
export async function changeSetup(action,id,options = {}) {
  if (!['fix','allow','undo'].includes(action)) return failure(id,'Unknown setup action.');
  if (id === 'needed' && action === 'fix') {
    const {report} = await look(options); const results = [];
    for (const r of report.rows.filter(r=>r.group==='needed' && ['missing','failed','unknown'].includes(r.state))) results.push(await changeSetup('fix',r.id,options));
    return {id,state:results.some(r=>['failed','unknown'].includes(r.state)) ? 'failed' : 'ok',problem:null,results};
  }
  if (!Object.hasOwn(words.rows,id)) return failure(id,'Unknown setup row.');
  if (action === 'fix' && ['tools','wakeFree'].includes(id)) return failure(id,`This is your choice. Use trantor doctor --allow ${id}.`);
  if (action === 'allow' && !['tools','wakeFree'].includes(id)) return failure(id,'--allow is only for choices. Use --fix for this row.');
  if (id === 'handoff' && options.value !== undefined && !['ask','auto'].includes(options.value)) return failure(id,'Use --value ask or --value auto.');
  const p = paths(options.home || homedir()); let lock;
  try {
    mkdirSync(p.bus,{recursive:true,mode:0o700});
    lock = await holdFileLock(join(p.bus,'setup-check'), { waitMs: 250 });
    if (!lock) return failure(id,'Another setup change is running. Try again when it finishes.');
    // A corrupt ownership ledger is not permission to overwrite a personal setting.
    readJson(p.ledger);
    const context = await look(options); const current = context.report.rows.find(r=>r.id===id);
    if (action === 'undo') {
      const record = context.ledger[id];
      if (!owns(record)) return {id,state:current?.state || 'missing',problem:problem('Nothing written by setup to undo.')};
      if(record.native) {
        if(id==='plugin') {
          const before=readJson(p.settings);
          if(before.target!==record.native.settingsTarget) return {id,state:'own',problem:problem('The settings link changed since setup; left untouched.')};
          record.native.undoBackup=nativeBackup(p,'plugin-undo').backup;
        }
        const save=()=>atomicWrite(p.ledger,JSON.stringify(context.ledger)+'\n',0o600);
        save();
        try {await nativeAction('undo',record.native,{...options,...p},save);}
        catch(error) {
          if(/changed .*since setup|Other add-ons/.test(error.message)) return {id,state:'own',problem:problem(error.message)};
          throw error;
        }
      } else {
      let changes;
      try {
        const virtual = new Map(), originals = new Map(); changes = [];
        for (const entry of record.entries.slice().reverse()) {
          const file = virtual.get(entry.path) || readOwnedFile(entry);
          if(!originals.has(entry.path)) originals.set(entry.path,{file,entry});
          if (!entry.applied && (!file.bytes || digest(file.bytes) !== entry.afterHash)) {
            const currentHash=file.bytes ? digest(file.bytes) : null;
            if(currentHash===entry.beforeHash) continue;
            throw new Error('A file changed after an interrupted setup. It was left untouched.');
          }
          const change = undoEdit(entry,file);
          virtual.set(entry.path,{...change.file,bytes:change.next});
        }
        changes = [...virtual.values()].map(file=>({...originals.get(file.path),next:file.bytes}));
      }
      catch (error) { return {id,state:'own',problem:problem(error.message)}; }
      if (id === 'wake' || id === 'herdr') await (options.serviceAction || serviceAction)('undo-'+id,{...options,...p});
      for(const {file,next,entry} of changes) {
        const current=readOwnedFile(entry);
        if(current.target!==file.target || current.mode!==file.mode || !equal(current.bytes?.toString('base64'),file.bytes?.toString('base64'))) throw new Error('A file changed during undo. Nothing more was written; check it and try again.');
        if(next===null) unlinkSync(file.target); else atomicWrite(file.target,next,file.mode);
      }
      for(const dir of (record.dirs || []).sort((a,b)=>b.length-a.length)) { try { rmdirSync(dir); } catch (error) { if(!['ENOENT','ENOTEMPTY','EEXIST'].includes(error.code)) throw error; } }
      }
      delete context.ledger[id]; atomicWrite(p.ledger,JSON.stringify(context.ledger)+'\n',0o600);
    } else {
      if (!current) return failure(id,'This row does not apply to the installed agents.');
      if(current.state==='failed' && ['codex','chats','tools','wakeFree','handoff'].includes(id)) return {id,state:'failed',problem:current.problem};
      if (current.state === 'own') return {id,state:'own',problem:current.problem || problem('You set this yourself. Trantor leaves it as you set it.')};
      if (current.state === 'ok' && id !== 'handoff') return {id,state:'ok',problem:null};
      if (['chats','tools','wakeFree','plugin'].includes(id)) readJson(p.settings);
      if (id === 'handoff') readJson(p.autonomy);
      const edits = localEdits(id,p,options) || await (options.prepare || prepareInstall)(id,{...options,...p});
      if(edits.native) await applyNative(id,edits,options,context);
      else await apply(id,edits,options,context);
    }
    const afterReport=(await look(options)).report;
    const after = afterReport.rows.find(r=>r.id===id);
    const agent=id==='agent-claude' ? 'claude' : id==='agent-codex' ? 'codex' : null;
    const observed = (agent && !after) ? afterReport.found[agent] : null;
    return {id,state:after?.state || (observed ? 'ok' : 'missing'),problem:after?.problem || null};
  } catch (error) { return failure(id,error.code === 'EEXIST' ? 'Another setup change is running. Try again when it finishes.' : error.message); }
  finally { lock?.(); }
}
export function renderSetup(report,{files=false} = {}) {
  const lines=['CHECK YOUR SETUP','Trantor only looks. Nothing was changed in your settings or services.'];
  if (report.problem) lines.push(report.problem.text);
  for (const [group,title] of [['needed','NEEDS FIXING'],['good','OPTIONAL'],['choice','YOUR CHOICE'],['agent','CHOOSE AN AGENT']]) {
    const rows=report.rows.filter(r=>r.group===group); if (!rows.length) continue;
    lines.push('',title); if(group==='choice') lines.push('Trantor has no advice here. --fix needed never touches these.');
    for (const r of rows) {
      const w=words.rows[r.id];
      let title=w.title,description=w.description;
      if(r.state==='own' && r.id==='chats') {title=words.own.chatsTitle.replace('{days}',String(r.value));description=words.own.chatsDescription;}
      if(r.state==='own' && r.id==='tools' && r.value===true) {title=words.own.toolsTitle;description=words.own.toolsDescription;}
      lines.push(`  ${r.state === 'ok' ? '✓' : '○'} ${title} (${r.state})`, `    ${description}`);
      if(group==='choice') { lines.push(`    ${w.riskSummary}`); for(const detail of w.details) lines.push(`    ${detail.label}: ${detail.text}`); }
      if (r.problem) lines.push(`    ${r.problem.text}`,...r.problem.steps.map(s=>`    ${s}`));
      if (r.state === 'own') lines.push(`    ${words.own.badge}`);
      else if (r.state !== 'ok') lines.push(`    → trantor doctor --${group==='choice' ? 'allow' : 'fix'} ${r.id}`);
      if (r.undo) lines.push(`    Undo: trantor doctor --undo ${r.id}`);
      if (files) {lines.push(...r.files.map(f=>`    File: ${f}`)); if(w.filesNote) lines.push(`    ${w.filesNote}`);}
    }
  }
  if(files) lines.push('','Setup records: ~/.agent-bus/setup-check.json, ~/.agent-bus/setup-writes.json','Backups: ~/.agent-bus/setup-backups/');
  lines.push('','Fix just what is needed: trantor doctor --fix needed','Which files are touched: trantor doctor --files');
  return lines.join('\n');
}
