// Quote and select bounded work before a person approves a large first map.
import {createHash} from 'node:crypto';
import {inputKind} from './input-shape.mjs';
import {batches,namingPrompt} from './naming-prompts.mjs';
export const TOKEN_CEILING=400000;
export const PLAN_OVERHEAD={codex:10600,claude:900,kimi:6000};
export function worksheetCost(items,project){
 let tokens=0,calls=0;
 for(const batch of batches(items,{project})){calls++;tokens+=Math.ceil(namingPrompt(batch,{project}).length/3.5)+batch.length*110;}
 return {tokens,calls};
}
export function filePriority(groups,recentPaths=[]) {
 const files=groups.flatMap(g=>g.files),incoming=new Map(),recent=new Set(recentPaths);
 for(const f of files)for(const imp of f.imports||[])if(imp.resolved)incoming.set(imp.resolved,(incoming.get(imp.resolved)||0)+1);
 const score=f=>[Number(!/(?:^|\/)(?:tests?|__tests__|spec|e2e|fixtures?)(?:\/|$)|(?:^|[./_-])(?:test|spec)(?:[./_-]|$)/i.test(f.path)),Number(/(?:^|\/)(?:index|main|server|cli|page|route)(?:[./-]|$)/i.test(f.path)),(f.routes||[]).length,incoming.get(f.path)||0,Number(recent.has(f.path))];
 return files.sort((a,b)=>{const aa=score(a),bb=score(b);for(let i=0;i<aa.length;i++)if(aa[i]!==bb[i])return bb[i]-aa[i];return a.path.localeCompare(b.path);}).map(f=>f.path);
}
const PART_SOURCE_CHARS=2900,PART_DESCRIPTION_CHARS=1000;
function sourceLine(item) {
 const lines=(item?.code || []).join('\n').split('\n').map(line=>line.replace(/^\d+: /,''));
 const comment=lines.find(line=>/^\s*(?:\/\/|\/\*|#(?!!)|\*|--)\s*\w.{20}/.test(line) && !/copyright|created by|SPDX|license|eslint|oxlint/i.test(line));
 const check=lines.find(line=>/^\s*(?:test|it|describe)(?:\.\w+)?\s*\(/.test(line));
 const declaration=lines.find(line=>/^\s*(?:export (?!\{)|pub |def |class |struct |func |function |return |module\.exports)/.test(line));
 return (comment || check || declaration || '').trim().slice(0,180);
}
export function compactParts(groups,items,priority,descriptions={}) {
 const byPath=new Map(items.map(it=>[it.id,it])),rank=new Map(priority.map((p,i)=>[p,i]));
 return groups.map(g=>{
  const candidates=groups.filter(c=>c.id===g.id || c.id.startsWith(g.id+'/')).flatMap(c=>c.files).sort((a,b)=>(rank.get(a.path)??Infinity)-(rank.get(b.path)??Infinity));
  const dirs=new Map();
  for(const f of candidates){const dir=f.path.slice(g.id.length+1).split('/').slice(0,-1).slice(0,3).join('/') || '.';if(!dirs.has(dir))dirs.set(dir,[]);dirs.get(dir).push(f);}
  const folders=[...dirs].sort((a,b)=>b[1].length-a[1].length),code=[`This part contains ${candidates.length} files. The folder counts and representative source evidence below cover different areas; describe only supported behavior.`];
  let size=code[0].length;
  const add=(row,limit)=>{if(size+row.length+1>limit)return false;code.push(row);size+=row.length+1;return true;};
  for(const [folder,files]of folders.slice(0,25))add(JSON.stringify({folder,files:files.length}),700);
  const sourceFolders=folders.map(([,files])=>files.filter(f=>['source','skill'].includes(inputKind(f))));
  const sources=sourceFolders.some(files=>files.length) ? sourceFolders : folders.map(([,files])=>files);
  for(let round=0;round<6;round++)for(const files of sources){const f=files[round];if(f)add(JSON.stringify(inputKind(f)==='source' ? {path:f.path,says:sourceLine(byPath.get(f.path))} : {path:f.path,structure:(byPath.get(f.path)?.code || []).join('\n').slice(0,500)}),PART_SOURCE_CHARS);}
  // Texts made in the first pass supplement the spread of source evidence.
  const limit=size+PART_DESCRIPTION_CHARS;
  for(const f of candidates){const text=descriptions[f.path]?.summary;if(text)add(JSON.stringify({path:f.path,description:text.slice(0,180)}),limit);}
  // Any member changing invalidates this part, even when the bounded sample stays the same.
  const h=createHash('sha256').update(JSON.stringify(candidates.map(f=>[f.path,f.h]))).digest('hex');
  return {key:`part:${g.id}`,kind:'part',id:g.id,h,code};
 });
}
export function planNaming(prepared,agent,project) {
 const key=agent || 'codex';prepared.plans ||= new Map();
 if(prepared.plans.has(key))return prepared.plans.get(key);
 const overhead=PLAN_OVERHEAD[agent] || PLAN_OVERHEAD.codex;
 const full=prepared.tokens+prepared.calls*overhead;
 if(full<=TOKEN_CEILING){const result={tokens:full,calls:prepared.calls,describes:prepared.describes,limited:false,items:prepared.items};prepared.plans.set(key,result);return result;}
 const reserve=prepared.compact.tokens+prepared.compact.calls*overhead;
 const ranked=prepared.priority.map(path=>({...prepared.itemsByPath.get(path),combine:true}));
 let low=0,high=ranked.length;
 while(low<high){const mid=Math.ceil((low+high)/2),cost=worksheetCost(ranked.slice(0,mid),project);if(reserve+cost.tokens+cost.calls*overhead<=TOKEN_CEILING)low=mid;else high=mid-1;}
 const items=ranked.slice(0,low),cost=worksheetCost(items,project);
 const result={tokens:Math.min(TOKEN_CEILING,reserve+cost.tokens+cost.calls*overhead),calls:prepared.compact.calls+cost.calls,describes:items.length,limited:true,items,fileBudget:Math.max(0,TOKEN_CEILING-reserve),partItems:prepared.compactParts,blocked:reserve>TOKEN_CEILING};prepared.plans.set(key,result);return result;
}
