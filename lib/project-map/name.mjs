// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: names are untrusted model output; validate all text fields before storing them.
// Name masked source in batches, then describe parts and supported human actions.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fallbackFileName, humanize } from './floorplan/names.mjs';
import { maskSecrets } from './floorplan/mask.mjs';
import { AGENTS, CALL_TIMEOUT_MS, agentCommand, createAgentCall, parseAgentAnswer } from './naming-cli.mjs';
import { rateLimitedCall } from './naming-retry.mjs';
import { namingPrompt, sourceExcerpt, batches, flowPrompt, validateFlows } from './naming-prompts.mjs';
import { projectContext, projectSummaryPrompt, validateProjectSummary, summaryResult } from './project-summary.mjs';
export { fallbackFileName, humanize, AGENTS, CALL_TIMEOUT_MS, agentCommand, namingPrompt };
export { chooseNamer, PLAN_NAMES } from './naming-plan.mjs';
export const CONCURRENCY = 2;
export const parseNamingAnswer = parseAgentAnswer;
const TIMED_OUT = Symbol('naming-call-timed-out');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = value => {
  if (!value || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100 || /[/\\]/.test(value.name) || typeof value.short !== 'string' || !value.short.trim() || value.short.length > 70 || typeof value.summary !== 'string' || !value.summary.trim() || value.summary.length > 500) return null;
  if (/\b(?:MCP server|registry|middleware|ORM|webhook|endpoint)\b|React in a Rust shell/i.test([value.name,value.short,value.summary].join(' '))) return null;
  return { name:maskSecrets(value.name.trim()), short:maskSecrets(value.short.trim()), summary:maskSecrets(value.summary.trim()) };
};
export function fallbackNames(groups) {
  return { parts:Object.fromEntries(groups.map(g => [g.id,{name:humanize(basename(g.id)),short:'',summary:''}])), files:Object.fromEntries(groups.flatMap(g => g.files.map(f => [f.path,{name:fallbackFileName(f.path),short:'',summary:''}]))), byModel:false };
}
function fileItems(root, groups) {
  return groups.flatMap(g => g.files.map(f => ({ key:`file:${f.path}`,kind:'file',id:f.path,part:g.id,h:f.h,code:[sourceExcerpt(root,f) || 'Source could not be read. Do not infer its behavior.'] })));
}
const load = file => { try { const v=JSON.parse(readFileSync(file,'utf8')); return v.version === 2 ? v : {version:2,done:{}}; } catch { return {version:2,done:{}}; } };
const save = (file,state) => { if (!file) return; mkdirSync(dirname(file),{recursive:true}); const tmp=`${file}.${process.pid}.tmp`; writeFileSync(tmp,JSON.stringify(state)); renameSync(tmp,file); };
const good = v => !!v?.name && !!v?.summary && !v.failed && !v.fallbackKept;

export async function nameProject({ root, project, groups, links = [], previous, previousHashes = {}, stateFile, agent, runCall, onProgress, concurrency = CONCURRENCY, timeoutMs = CALL_TIMEOUT_MS, env, scratch, retryOptions } = {}) {
  const fallback = fallbackNames(groups), parts = {...fallback.parts}, files = {...fallback.files}, missing=[];
  const state = load(stateFile);
  const context = projectContext(root);
  const summaryInput = () => projectSummaryPrompt({project,context,parts});
  state.pending ||= {};
  const priorFiles = Object.fromEntries((previous?.files || []).map(f => [f.path,f]));
  const priorParts = Object.fromEntries((previous?.parts || []).map(p => [p.id,p]));
  for (const p of Object.keys(parts)) if (good(priorParts[p])) parts[p]={name:priorParts[p].name,short:priorParts[p].short || '',summary:priorParts[p].summary};
  for (const f of Object.keys(files)) if (good(priorFiles[f])) files[f]={name:priorFiles[f].name,short:priorFiles[f].short || '',summary:priorFiles[f].summary};
  if (!agent) {
    for (const g of groups) for (const f of g.files) if (!good(priorFiles[f.path]) || previousHashes[f.path] !== f.h) state.pending[`file:${f.path}`] = true;
    save(stateFile,state);
    for (const g of groups) for (const f of g.files) if (!good(priorFiles[f.path]) || previousHashes[f.path] !== f.h) missing.push({part:g.id,why:good(priorFiles[f.path]) ? `${f.path} changed; its previous description is kept until an agent can read it again.` : `${f.path} has a fallback name because no naming agent is available.`});
    const flows=validateFlows(previous?.flows,groups,links);
    if (!flows.length) missing.push({part:null,why:'No supported steps could be described without a naming agent.'});
    const value = state.projectSummary?.fingerprint === hash(summaryInput()) ? state.projectSummary : null;
    const summary = summaryResult(value,context,missing);
    return {parts,files,flows,summary,missing,byModel:false,failed:0};
  }
  const all = fileItems(root,groups);
  state.startedAt ||= new Date().toISOString(); state.total=all.length+groups.length+1;
  const runner = runCall ? null : createAgentCall(agent,{timeoutMs,env,scratch});
  const usage={calls:0,inputTokens:null,outputTokens:null};
  let unavailable=false;
  delete state.pause;
  const request = rateLimitedCall(async (...args) => { usage.calls++; const result=await (runCall || runner.call)(...args); countUsage(result,usage); return result; }, {
    ...retryOptions,
    onPause: pause => { state.pause=pause; save(stateFile,state); onProgress?.({done: Object.keys(state.done).length, total:state.total, pause}); },
  });
  const call = async (prompt, batch) => {
    if (unavailable) return null;
    const result=await request(prompt,batch);
    if (result.rateLimited || !result.ok && /quota|not logged in|no credential|unauthorized|401/i.test((result.stdout || '')+' '+(result.stderr || '')+' '+(result.error || ''))) unavailable=true;
    if (result.timedOut) return TIMED_OUT;
    return result.ok ? parseAgentAnswer(result.stdout || result.text || '') : null;
  };
  let failed=0, done=0;
  const changedParts=new Set();
  const processItems = async (items, target) => {
    const todo=[];
    for (const it of items) {
      const fingerprint=hash({agent,code:it.code,id:it.id,contentHash:it.h});
      it.fingerprint=fingerprint;
      const cached=state.done[it.key];
      if (cached?.fingerprint===fingerprint && clean(cached)) { target[it.id]=clean(cached); continue; }
      todo.push(it);
    }
    const queue=batches(todo);
    const worker = async () => {
      while (queue.length) {
        let pending=queue.shift();
        for (let attempt=0;attempt<2 && pending.length;attempt++) {
          const answer=await call(namingPrompt(pending,{project}),pending);
          if (answer===TIMED_OUT && pending.length>1) {
            const middle=Math.ceil(pending.length/2);
            queue.unshift(pending.slice(0,middle),pending.slice(middle));
            onProgress?.({done,failed,total:state.total,message:'A naming batch took too long. Retrying it in two smaller batches.'});
            pending=[];
            break;
          }
          const retry=[];
          for (const it of pending) {
            const value=clean(answer?.[it.kind==='part'?'parts':'files']?.[it.id]);
            if (value) { target[it.id]=value; state.done[it.key]={...value,fingerprint:it.fingerprint}; delete state.pending[it.key]; done++; }
            else retry.push(it);
          }
          pending=retry; save(stateFile,state);
        }
        for (const it of pending) {
          failed++; delete state.done[it.key]; state.pending[it.key]=true;
          missing.push({part:it.part || it.id,why:`${it.id} could not be described after two attempts; its previous or fallback name is kept.`});
        }
        save(stateFile,state); onProgress?.({done,failed,total:state.total});
      }
    };
    await Promise.all(Array.from({length:Math.max(1,Math.min(CONCURRENCY,concurrency,queue.length))},worker));
  };
  try {
    const changed = all.filter(it => {
      if (state.pending[it.key] || !good(priorFiles[it.id]) || !it.h || previousHashes[it.id]!==it.h) { changedParts.add(it.part); return true; }
      return false;
    });
    for (const g of groups) {
      const before=(previous?.files || []).filter(f=>f.part===g.id).map(f=>f.path).sort();
      if (JSON.stringify(before)!==JSON.stringify(g.files.map(f=>f.path).sort())) changedParts.add(g.id);
    }
    await processItems(changed,files);
    const partItems=groups.filter(g => changedParts.has(g.id) || state.pending[`part:${g.id}`] || !good(priorParts[g.id]) || groups.some(child=>child.id.startsWith(g.id+'/') && changedParts.has(child.id))).map(g => ({key:`part:${g.id}`,kind:'part',id:g.id,code:groups.filter(child=>child.id===g.id || child.id.startsWith(g.id+'/')).flatMap(child=>child.files.map(f=>JSON.stringify({path:f.path,...files[f.path]})))}));
    await processItems(partItems,parts);
    const prompt=summaryInput(), fingerprint=hash(prompt);
    let projectSummary=state.projectSummary?.fingerprint===fingerprint ? state.projectSummary : null;
    if (!projectSummary) {
      for (let attempt=0;attempt<2 && !projectSummary;attempt++) projectSummary=validateProjectSummary(await call(prompt,[]));
      if (projectSummary) { state.projectSummary={...projectSummary,fingerprint}; save(stateFile,state); }
    }
    const summary=summaryResult(projectSummary,context,missing);
    onProgress?.({done,failed,total:state.total,message:'The project description has been checked.'});
    const flowInput=flowPrompt({root,project,groups,parts,files,links});
    let flows=[];
    if (links.length>=3) {
      const fingerprint=hash(flowInput);
      if (state.flowFingerprint===fingerprint) flows=validateFlows(state.flows,groups,links);
      else {
        let answered=false;
        for (let attempt=0;attempt<2;attempt++) {
          const answer=await call(flowInput,[]);
          flows=validateFlows(answer?.flows,groups,links);
          answered=Array.isArray(answer?.flows) && (answer.flows.length===0 || flows.length>0);
          if (flows.length || Array.isArray(answer?.flows) && answer.flows.length===0) break;
        }
        state.flows=flows; if (answered && !unavailable) state.flowFingerprint=fingerprint; save(stateFile,state);
      }
    }
    if (!flows.length) missing.push({part:null,why:'No sequence of at least three steps could be supported by the links and entry points found in the code.'});
    else if (flows.length < 3) missing.push({part:null,why:`Only ${flows.length} action(s) could be supported by the supplied code; the map does not invent the remaining actions.`});
    return {parts,files,flows,summary,missing,byModel:true,failed,usage};
  } finally { runner?.close(); }
}

/** Compatibility for engine callers during the coordinated migration. */
export async function nameWithAgent(options) {
  return nameProject({root:options.root || process.cwd(),...options});
}
function countUsage(result, total) {
  for (const line of String(result.stdout || '').split('\n')) {
    try { const v=JSON.parse(line), u=v.usage; if (!u) continue;
      total.inputTokens=(total.inputTokens || 0)+(u.input_tokens || 0)+(u.cache_creation_input_tokens || 0)+(u.cache_read_input_tokens || 0);
      total.outputTokens=(total.outputTokens || 0)+(u.output_tokens || 0);
    } catch {}
  }
}
// Includes measured CLI context overhead, every actual source worksheet, expected answers,
// file descriptions passed to the second pass, and the action worksheet. Retries are extra.
export function estimateNaming({root,project,groups,links=[],agent='codex',plan=null}) {
  const items=fileItems(root,groups), fb=fallbackNames(groups);
  const overhead={codex:10600,claude:900,kimi:6000}[agent] || 10600;
  let tokens=0, calls=0;
  for (const batch of batches(items)) { calls++; tokens+=Math.ceil(namingPrompt(batch,{project}).length/3.5)+overhead+batch.length*110; }
  const partItems=groups.map(g=>({kind:'part',id:g.id,code:groups.filter(c=>c.id===g.id || c.id.startsWith(g.id+'/')).flatMap(c=>c.files.map(f=>JSON.stringify({path:f.path,name:fb.files[f.path].name,short:'A'.repeat(55),summary:'A'.repeat(220)})))}));
  for (const batch of batches(partItems)) { calls++; tokens+=Math.ceil(namingPrompt(batch,{project}).length/3.5)+overhead+batch.length*110; }
  if (links.length>=3) { calls++; tokens+=Math.ceil(flowPrompt({root,project,groups,parts:fb.parts,files:fb.files,links}).length/3.5)+overhead+2000; }
  calls++; tokens+=Math.ceil(projectSummaryPrompt({project,context:projectContext(root),parts:Object.fromEntries(groups.map(g=>[g.id,{name:fb.parts[g.id].name,summary:'A'.repeat(220)}]))}).length/3.5)+overhead+180;
  return {files:items.length,tokens:Math.ceil(tokens),with:agent,plan,calls};
}
