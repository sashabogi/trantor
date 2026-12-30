// oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: names are untrusted model output; validate all text fields before storing them.
// Name masked source in batches, then describe parts and supported human actions.
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { fallbackFileName, humanize } from './floorplan/names.mjs';
import { maskSecrets } from './floorplan/mask.mjs';
import { AGENTS, CALL_TIMEOUT_MS, agentCommand, createAgentCall, parseAgentAnswer } from './naming-cli.mjs';
import { rateLimitedCall } from './naming-retry.mjs';
import { namingPrompt, sourceExcerpt, batches, BATCH_CHARS, flowPrompt, validateFlows } from './naming-prompts.mjs';
import { TOKEN_CEILING, PLAN_OVERHEAD, worksheetCost, filePriority, compactParts, planNaming } from './naming-budget.mjs';
import {validateName} from './naming-validation.mjs';
import { INPUT_POLICY, inputKind, notesText } from './input-shape.mjs';
import { describeParts, oversizedPart, splitPart } from './part-worksheets.mjs';
import { projectContext, projectSummaryPrompt, validateProjectSummary, summaryResult } from './project-summary.mjs';
export { fallbackFileName, humanize, AGENTS, CALL_TIMEOUT_MS, agentCommand, namingPrompt };
export { chooseNamer, PLAN_NAMES } from './naming-plan.mjs';
export const CONCURRENCY = 2;
export const parseNamingAnswer = parseAgentAnswer;
const TIMED_OUT = Symbol('naming-call-timed-out');
const BUDGET_LIMITED=Symbol('naming-budget-limited');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const clean = value => validateName(value).value;
export function fallbackNames(groups) {
  return { parts:Object.fromEntries(groups.map(g => [g.id,{name:g.label || humanize(basename(g.id)),short:'',summary:''}])), files:Object.fromEntries(groups.flatMap(g => g.files.map(f => [f.path,{name:fallbackFileName(f.path),short:'',summary:''}]))), byModel:false };
}
const within = (groups, g) => groups.filter(c => c.id === g.id || c.id.startsWith(g.id + '/'));
const notesOf = (groups, g) => notesText(within(groups, g).flatMap(c => c.files));
function fileItems(root, groups) {
  return groups.flatMap(g => g.files.map(f => ({ key:`file:${f.path}`,kind:'file',id:f.path,part:g.id,combine:!!g.label,h:f.h,code:[sourceExcerpt(root,f) || 'Source could not be read. Do not infer its behavior.'] })));
}
const load = file => { try { const v=JSON.parse(readFileSync(file,'utf8')); return v.version === 2 ? v : {version:2,done:{}}; } catch { return {version:2,done:{}}; } };
const save = (file,state) => { if (!file) return; mkdirSync(dirname(file),{recursive:true}); const tmp=`${file}.${process.pid}.tmp`; writeFileSync(tmp,JSON.stringify(state)); renameSync(tmp,file); };
const good = v => !!v?.name && !!v?.summary && !v.failed && !v.fallbackKept;

export async function nameProject({ root, project, groups, links = [], previous, previousHashes = {}, stateFile, agent, runCall, onProgress, onPartial, work, concurrency = CONCURRENCY, timeoutMs = CALL_TIMEOUT_MS, env, scratch, retryOptions, lastPhase = 'finished' } = {}) {
  const fallback = fallbackNames(groups), parts = {...fallback.parts}, files = {...fallback.files}, missing=[];
  const state = load(stateFile);
  state.pending ||= {}; state.rejected ||= {};
  // Since policy 1 only the SKILL.md files changed; reading everything again would cost a whole map.
  if (state.inputPolicy===1) for (const f of groups.flatMap(g=>g.files)) { if (inputKind(f)==='skill') state.pending[`file:${f.path}`]=true; }
  else if (state.inputPolicy!==INPUT_POLICY && [...groups.flatMap(g=>g.files),...(previous?.files || [])].some(f=>inputKind(f)!=='source')) {
    previous=undefined; previousHashes={}; state.done={}; state.pending={};
    delete state.projectSummary; delete state.flows; delete state.flowFingerprint;
  }
  state.inputPolicy=INPUT_POLICY;
  const context = projectContext(root);
  const summaryInput = () => projectSummaryPrompt({project,context,parts});
  const priorFiles = Object.fromEntries((previous?.files || []).map(f => [f.path,f]));
  const priorParts = Object.fromEntries((previous?.parts || []).map(p => [p.id,p]));
  for (const p of Object.keys(parts)) if (good(priorParts[p])) parts[p]={name:priorParts[p].name,short:priorParts[p].short || '',summary:priorParts[p].summary};
  for (const f of Object.keys(files)) if (good(priorFiles[f])) files[f]={name:priorFiles[f].name,short:priorFiles[f].short || '',summary:priorFiles[f].summary};
  const notes = new Map(groups.map(g => [g.id, notesOf(groups, g)]).filter(([, text]) => text));
  for (const [id, text] of notes) parts[id] = {...fallback.parts[id], short:text, summary:text};
  for (const g of groups) if (g.label) parts[g.id].name=g.label;
  const startedAt=new Date(Math.max(Date.now(),(Date.parse(previous?.madeAt)||0)+1)).toISOString();
  if (!agent || !groups.some(g=>g.files.length)) {
    state.startedAt=startedAt;state.total=0;state.completed=0;state.phase='finished';delete state.pause;
    for (const g of groups) for (const f of g.files) if (!good(priorFiles[f.path]) || previousHashes[f.path] !== f.h) state.pending[`file:${f.path}`] = true;
    save(stateFile,state);
    const waiting=groups.flatMap(g=>g.files).filter(f=>!good(priorFiles[f.path]) || previousHashes[f.path]!==f.h).length;
    if(waiting)missing.push({part:null,why:`${waiting} ${waiting===1?'file needs':'files need'} a description; choose a signed-in plan to describe ${waiting===1?'it':'them'}.`});
    const flows=validateFlows(previous?.flows,groups,links);
    if (!flows.length) missing.push({part:null,why:'Choose a signed-in plan to describe what people can do here.'});
    const value = state.projectSummary?.fingerprint === hash(summaryInput()) ? state.projectSummary : null;
    const summary = summaryResult(value,context,missing);
    return {parts,files,flows,summary,missing,byModel:false,failed:0};
  }
  const all = work?.allItems || fileItems(root,groups);
  const skipped=new Set(state.deferred || []);
  const selected=work?.limited || work?.isUpdate ? new Set(work.items.map(it=>it.id)) : null;
  const deferred=all.filter(it=>!state.pending[it.key] && (selected && !selected.has(it.id) && !good(priorFiles[it.id]) || skipped.has(it.id) && previousHashes[it.id]===it.h));
  state.deferred=deferred.map(it=>it.id);
  const failedFiles=new Set(),failedParts=new Set(),attemptedFiles=new Set();
  const deferredNotice={part:null,why:''},failedNotice={part:null,why:''},partNotice={part:null,why:''};
  const notices=()=>{
    const count=state.deferred.filter(id=>!failedFiles.has(id)).length;
    for(const [notice,n,text]of [[deferredNotice,count,`${count.toLocaleString('en-US')} less used files have no description yet, to keep the use of your plan down.`],[failedNotice,failedFiles.size,`${failedFiles.size.toLocaleString('en-US')} ${failedFiles.size===1?'file':'files'} could not be described. Update tries ${failedFiles.size===1?'it':'them'} again.`],[partNotice,failedParts.size,`${failedParts.size.toLocaleString('en-US')} ${failedParts.size===1?'part needs':'parts need'} a description; try Update again.`]]){
      notice.why=text;const at=missing.indexOf(notice);if(n && at<0)missing.push(notice);else if(!n && at>=0)missing.splice(at,1);
    }
  };
  state.startedAt = startedAt; state.total=work?.items.length ?? all.length; state.completed=0; state.phase='files';
  save(stateFile,state); onProgress?.({done:0,total:state.total,phase:state.phase});
  const runner = runCall ? null : createAgentCall(agent,{timeoutMs,env,scratch});
  const usage={calls:0,inputTokens:null,outputTokens:null};
  let unavailable=false, error=null,spent=0,fileSpent=0;
  delete state.pause;
  const request = rateLimitedCall(async (prompt,batch) => {
    const cost=Math.ceil(prompt.length/3.5)+(PLAN_OVERHEAD[agent]||0)+(batch.length ? batch.length*110 : state.phase==='flows' ? 2000 : 180);
    if(work && (spent+cost>TOKEN_CEILING || state.phase==='files' && fileSpent+cost>(work.fileBudget ?? TOKEN_CEILING))){return {ok:false,budgetLimited:true};}
    for(const it of batch)if(it.kind==='file')attemptedFiles.add(it.id);
    spent+=cost;if(state.phase==='files')fileSpent+=cost;
    usage.calls++; const result=await (runCall || runner.call)(prompt,batch);countUsage(result,usage);return result;
  }, {
    ...retryOptions,
    onPause: pause => { state.pause=pause; save(stateFile,state); onProgress?.({done: state.completed, total:state.total, pause}); },
  });
  const call = async (prompt, batch) => {
    if (unavailable) return null;
    if(prompt.length>BATCH_CHARS)throw new Error('The naming worksheet exceeds its size limit.');
    const result=await request(prompt,batch);
    const message=[result.stdout,result.stderr,result.error].filter(Boolean).join(' ');
    const refused=!result.ok || /"is_error"\s*:\s*true|"type"\s*:\s*"error"/.test(message);
    const label={claude:'Claude',codex:'Codex',kimi:'Kimi'}[agent];
    if (refused && /not logged in|not signed in|no(?:body| one) is signed in|not authenticated|authentication required|please (?:log|sign) in|login required|no credential|unauthorized|\b401\b|invalid.*(?:api key|authentication)/i.test(message)) {
      unavailable=true; error=`${label} is not logged in on this machine. Sign in and try the map again.`;
    } else if (result.rateLimited || refused && /quota/i.test(message)) {
      unavailable=true; error=`${label} cannot take more naming calls right now. Saved work can resume on the next update.`;
    }
    if(result.budgetLimited)return BUDGET_LIMITED;
    if (result.timedOut) return TIMED_OUT;
    return result.ok ? parseAgentAnswer(result.stdout || result.text || '') : null;
  };
  // Count completed file/part descriptions, including resumed answers, not inherited text or intermediate sections.
  let failed=0,updated=0;
  const changedParts=new Set();
  const processItems = async (items, target) => {
    const todo=[];
    for (const it of items) {
      const fingerprint=hash({agent,code:it.code,id:it.id,contentHash:it.h});
      it.fingerprint=fingerprint;
      const cached=state.done[it.key];
      if (cached?.fingerprint===fingerprint && clean(cached)) { target[it.id]=clean(cached); if(!it.key.startsWith('part-summary:'))updated++; continue; }
      todo.push(it);
    }
    if (state.phase==='files') state.completed=state.total-todo.length;
    save(stateFile,state);
    const queue=batches(todo,{project});
    const worker = async () => {
      while (queue.length) {
        let pending=queue.shift();
        for (let attempt=0;attempt<2 && pending.length;attempt++) {
          const answer=await call(namingPrompt(pending,{project}),pending);
          if(answer===BUDGET_LIMITED){
            pending=pending.filter(it=>{if(it.kind!=='file' || attemptedFiles.has(it.id) || state.pending[it.key])return true;if(!state.deferred.includes(it.id))state.deferred.push(it.id);delete state.pending[it.key];return false;});break;
          }
          if (answer===TIMED_OUT && pending.length>1) {
            const middle=Math.ceil(pending.length/2);
            queue.unshift(pending.slice(0,middle),pending.slice(middle));
            onProgress?.({done:state.completed,failed,total:state.total,phase:state.phase,message:'A naming batch took too long. Retrying it in two smaller batches.'});
            pending=[];
            break;
          }
          const retry=[];
          for (const it of pending) {
            const checked=validateName(answer?.[it.kind==='part'?'parts':'files']?.[it.id]),value=checked.value;
            it.retryIssues=checked.issues;
            if (value) { if(!it.key.startsWith('part-summary:'))updated++; target[it.id]=value; state.done[it.key]={...value,fingerprint:it.fingerprint}; delete state.pending[it.key]; delete state.rejected[it.key]; if (it.kind==='file') state.completed++; }
            else {state.rejected[it.key]=checked.issues;retry.push(it);}
          }
          pending=retry; save(stateFile,state);
          if (unavailable) break;
        }
        for (const it of pending) {
          failed++; delete state.done[it.key]; state.pending[it.key]=true;
          if(it.kind==='file')failedFiles.add(it.id);
          else failedParts.add(it.id);
        }
        save(stateFile,state); onProgress?.({done:state.completed,failed,total:state.total,phase:state.phase});
      }
    };
    await Promise.all(Array.from({length:Math.max(1,Math.min(CONCURRENCY,concurrency,queue.length))},worker));
  };
  try {
    const deferredIds=new Set(deferred.map(it=>it.id));
    const changed = all.filter(it => {
      if(deferredIds.has(it.id))return false;
      if (state.pending[it.key] || !good(priorFiles[it.id]) || !it.h || previousHashes[it.id]!==it.h) { changedParts.add(it.part); return true; }
      return false;
    });
    for (const g of groups) {
      const before=(previous?.files || []).filter(f=>f.part===g.id).map(f=>f.path).sort();
      if (JSON.stringify(before)!==JSON.stringify(g.files.map(f=>f.path).sort())) changedParts.add(g.id);
    }
    const order=new Map((work?.items || all).map((it,i)=>[it.id,i]));
    changed.sort((a,b)=>(order.get(a.id)??0)-(order.get(b.id)??0));
    if(work?.limited)for(const it of changed)it.combine=true;
    await processItems(changed,files);notices();
    let partItems=groups.filter(g => !notes.has(g.id)).filter(g => changedParts.has(g.id) || state.pending[`part:${g.id}`] || !good(priorParts[g.id]) || groups.some(child=>child.id.startsWith(g.id+'/') && changedParts.has(child.id))).map(g => ({key:`part:${g.id}`,kind:'part',id:g.id,h:hash(groups.filter(child=>child.id===g.id || child.id.startsWith(g.id+'/')).flatMap(child=>child.files.map(f=>[f.path,f.h]))),code:groups.filter(child=>child.id===g.id || child.id.startsWith(g.id+'/')).flatMap(child=>child.files.map(f=>JSON.stringify({path:f.path,...files[f.path]})))}));
    if(work?.limited) { const needed=new Set(partItems.map(it=>it.id));partItems=compactParts(groups,all,work.priority,files).filter(it=>needed.has(it.id)); }
    state.phase='parts'; save(stateFile,state);
    await describeParts(partItems,processItems,parts);
    for (const g of groups) if (g.label) parts[g.id].name=g.label;
    const partial=async summary=>{
      if (updated>0) await onPartial?.({parts,files,flows:[],summary:summary || context.fallback || 'The project description is still to come.',missing:[...missing,{part:null,why:summary ? 'The stories are still to come.' : 'The project description and stories are still to come.'}],byModel:true});
    };
    await partial();
    state.phase='summary'; save(stateFile,state);
    const prompt=summaryInput(), fingerprint=hash(prompt);
    let projectSummary=state.projectSummary?.fingerprint===fingerprint ? state.projectSummary : null;
    if (!projectSummary) {
      save(stateFile,state);
      for (let attempt=0;attempt<2 && !projectSummary;attempt++) projectSummary=validateProjectSummary(await call(prompt,[]));
      if (projectSummary) { state.projectSummary={...projectSummary,fingerprint}; save(stateFile,state); }
    }
    const summary=summaryResult(projectSummary,context,missing);
    onProgress?.({done:state.completed,failed,total:state.total,phase:state.phase,message:'The project description has been checked.'});
    await partial(summary);
    state.phase='flows'; save(stateFile,state);
    const flowInput=flowPrompt({root,project,groups,parts,files,links});
    let flows=[];
    if (links.length>=3) {
      const fingerprint=hash(flowInput);
      if (state.flowFingerprint===fingerprint) flows=validateFlows(state.flows,groups,links);
      else {
        save(stateFile,state);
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
    if (!flows.length) missing.push({part:null,why:'There is not enough information to describe what people can do here step by step.'});
    else if (flows.length < 3) missing.push({part:null,why:flows.length===1 ? "Only one thing people do here could be found out. The other actions are not yet described." : "Only two things people do here could be found out. The other actions are not yet described."});
    notices();
    state.phase=lastPhase; save(stateFile,state);
    const named=Object.values({...parts,...files}).filter(value=>clean(value)).length-notes.size;
    if (!named && all.length) error ||= `${{claude:"Claude",codex:"Codex",kimi:"Kimi"}[agent]} could not describe any files. Check its sign-in and try the map again.`;
    return {parts,files,flows,summary,missing,byModel:true,failed,usage,named,updated,error};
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
export function prepareNamingEstimate({root,project,groups,links=[],recentPaths=[],eligiblePaths}) {
  const allItems=fileItems(root,groups),items=eligiblePaths ? allItems.filter(it=>eligiblePaths.has(it.id)) : allItems,fb=fallbackNames(groups);
  let tokens=0,calls=0;
  const count=items=>{for(const batch of batches(items,{project})){calls++;tokens+=Math.ceil(namingPrompt(batch,{project}).length/3.5)+batch.length*110;}};
  if(!allItems.length)return {files:0,describes:0,tokens:0,calls:0,items,allItems};
  count(items);
  let pending=groups.filter(g=>!notesOf(groups,g)).map(g=>({kind:'part',id:g.id,code:groups.filter(c=>c.id===g.id || c.id.startsWith(g.id+'/')).flatMap(c=>c.files.map(f=>JSON.stringify({path:f.path,name:fb.files[f.path].name,short:'A'.repeat(55),summary:'A'.repeat(220)})))})),level=0;
  while(pending.length){
    count(pending.filter(item=>!oversizedPart(item)));
    const large=pending.filter(oversizedPart),chunks=large.flatMap(item=>splitPart(item,level));
    if(!chunks.length)break;count(chunks);
    pending=large.map(item=>({...item,code:splitPart(item,level).map(chunk=>JSON.stringify({section:chunk.id,name:'A'.repeat(40),short:'A'.repeat(55),summary:'A'.repeat(220)}))}));level++;
  }
  const beforeExtras={tokens,calls};
  if(links.length>=3){calls++;tokens+=Math.ceil(flowPrompt({root,project,groups,parts:fb.parts,files:fb.files,links}).length/3.5)+2000;}
  calls++;tokens+=Math.ceil(projectSummaryPrompt({project,context:projectContext(root),parts:Object.fromEntries(groups.map(g=>[g.id,{name:fb.parts[g.id].name,summary:'A'.repeat(220)}]))}).length/3.5)+180;
  const allPriority=filePriority(groups,recentPaths),priority=allPriority.filter(p=>!eligiblePaths || eligiblePaths.has(p)),compact=compactParts(groups,allItems,allPriority,Object.fromEntries(allItems.map(it=>[it.id,{summary:'A'.repeat(180)}]))).filter(it=>!notesOf(groups,groups.find(g=>g.id===it.id))),compactCost=worksheetCost(compact,project);
  return {files:allItems.length,describes:items.length,tokens,calls,items,allItems,itemsByPath:new Map(items.map(it=>[it.id,it])),priority,allPriority,compactParts:compact,compact:{tokens:compactCost.tokens+tokens-beforeExtras.tokens,calls:compactCost.calls+calls-beforeExtras.calls}};
}
export function estimateNaming({agent='codex',plan=null,prepared,...options}) {
  const quote=prepared || prepareNamingEstimate(options);
  const selected=planNaming(quote,agent,options.project);
  return {files:quote.files,tokens:selected.tokens,calls:selected.calls,describes:selected.describes,limited:selected.limited,with:agent,plan};
}
