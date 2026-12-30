// Quote and select bounded work before a person approves a large first map.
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
 const score=f=>[Number(/(?:^|\/)(?:index|main|server|cli|page|route)(?:[./-]|$)/i.test(f.path)),(f.routes||[]).length,incoming.get(f.path)||0,Number(recent.has(f.path))];
 return files.sort((a,b)=>{const aa=score(a),bb=score(b);for(let i=0;i<aa.length;i++)if(aa[i]!==bb[i])return bb[i]-aa[i];return a.path.localeCompare(b.path);}).map(f=>f.path);
}
export function compactParts(groups,items,priority) {
 const byPath=new Map(items.map(it=>[it.id,it])),rank=new Map(priority.map((p,i)=>[p,i]));
 return groups.map(g=>{
  const candidates=groups.filter(c=>c.id===g.id || c.id.startsWith(g.id+'/')).flatMap(c=>c.files).sort((a,b)=>rank.get(a.path)-rank.get(b.path));
  const code=[`This part contains ${candidates.length} files. These are limited source excerpts; describe only the supported purpose.`];
  for(const f of candidates.slice(0,2)){const it=byPath.get(f.path);code.push(JSON.stringify({path:f.path,evidence:it.code.join('\n').slice(0,450)}));}
  return {key:`part:${g.id}`,kind:'part',id:g.id,code};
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
