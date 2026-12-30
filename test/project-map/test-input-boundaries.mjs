import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {sourceExcerpt} from '../../lib/project-map/naming-prompts.mjs';
import {nameProject} from '../../lib/project-map/name.mjs';
import {estimate,makeMap,statusInfo} from '../../lib/project-map/engine.mjs';
const marker='PatientMarkerZebulon';
function fixture(t){const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'map-boundary-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
const description={name:'Saved records',short:'Keeps records.',summary:'Describes the structure of saved records.'};
const answer=prompt=>{const v={files:{},parts:{}};for(const [,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]=description;return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'No audience information.'}}:prompt.startsWith('Find what')?{flows:[]}:v)};};
test('data shapes never contain values, dynamic keys, comments or malformed fragments',t=>{
 const root=fixture(t),samples={
  'patients.csv':`name,phone,condition\n"${marker}\nsecond line",555-0142,migraine\n`,
  'patients.tsv':`name\tcondition\n${marker}\tmigraine`,
  'records.json':JSON.stringify({patients:{[marker]:{name:marker,phone:'555-0142'}}}),
  'broken.json':`{"name":"${marker}"`,
  'settings.yaml':`patients:\n  ${marker}:\n    name: ${marker}\n`,
  'settings.toml':`name = "${marker}"`,
  'records.sql':`-- ${marker}\nCREATE TABLE patients (name TEXT DEFAULT '${marker}', phone TEXT);\nINSERT INTO patients VALUES ('${marker}','555-0142');\nCOPY patients FROM stdin;\n${marker}\n\\.`,
  'private.txt':`${marker}\nline two\nline three`, 'private.md':`# ${marker}\nprivate\nrecord`,
 };
 for(const[path,body]of Object.entries(samples)){fs.writeFileSync(join(root,path),body);const excerpt=sourceExcerpt(root,{path,category:'data'});assert.ok(excerpt);assert.doesNotMatch(excerpt,new RegExp(marker+'|555-0142|migraine'),path);}
});
test('all provider quotes share one source worksheet build',t=>{
 const root=fixture(t),files=Array.from({length:45},(_,i)=>({path:`file${i}.mjs`,category:'code',h:'v1'}));
 for(const f of files)fs.writeFileSync(join(root,f.path),'export const value=1;');
 const original=fs.readFileSync;let reads=0;
 fs.readFileSync=(file,...args)=>{if(files.some(f=>join(root,f.path)===String(file)))reads++;return original(file,...args);};syncBuiltinESMExports();
 try{const result=estimate({files},{root});assert.ok(result.byPlan.claude);assert.equal(reads,files.length);}
 finally{fs.readFileSync=original;syncBuiltinESMExports();}
});
test('large parent descriptions never produce an oversized naming call',async t=>{
 const root=fixture(t),files=Array.from({length:700},(_,i)=>({path:`desktop/file${i}.mjs`,h:'v1'}));
 const full={name:'Records',short:'Records '+'.'.repeat(50),summary:'Record details '+'.'.repeat(450)};
 const previous={files:files.map(f=>({...f,...full,part:'desktop'})),parts:[]};let maximum=0;
 await nameProject({root,project:'sample',agent:'claude',groups:[{id:'desktop',files}],previous,previousHashes:Object.fromEntries(files.map(f=>[f.path,f.h])),runCall:prompt=>{maximum=Math.max(maximum,prompt.length);return answer(prompt);}});
 assert.ok(maximum<=40000,`largest prompt: ${maximum}`);
});
test('a first map survives interruption after files and parts before summary',async t=>{
 const root=fixture(t),bus=join(root,'.bus');fs.writeFileSync(join(root,'main.mjs'),'export const items=[];');execFileSync('git',['init','-q'],{cwd:root});
 const env={...process.env,AGENT_BUS_DIR:bus};
 await assert.rejects(makeMap({root,env,project:'sample',yes:true,withAgent:'claude',runCall:prompt=>{if(prompt.startsWith('Describe this product'))throw Error('cut after parts');return answer(prompt);}}),/cut after parts/);
 const info=statusInfo('sample',{root,env});assert.equal(info.state,'ready');assert.equal(info.map.files.length,1);assert.ok(info.map.madeAt>=info.progress.startedAt);assert.ok(info.map.files[0].summary);assert.match(info.error,/goes on from there/);assert.ok(info.map.missing.some(x=>/still to come/.test(x.why)));
});

test('real CLI stdin stays shape-only through file retries, parts, summary, flows and old-cache refresh',async t=>{
 const root=fixture(t),project=join(root,'project'),bin=join(root,'bin'),capture=join(root,'stdin.jsonl');fs.mkdirSync(project);fs.mkdirSync(bin);
 const bodies={
  'patients.csv':`name,phone\n"${marker}\nprivate",555-0142\n`,
  'nested.json':JSON.stringify({patients:{[marker]:{name:marker}}}),
  'broken.json':`{"name":"${marker}"`,
  'records.sql':`CREATE TABLE patients (name TEXT DEFAULT '${marker}'); INSERT INTO patients VALUES ('${marker}');`,
  'settings.yaml':`patients:\n  ${marker}:\n    name: ${marker}\n`,
  'private.md':`# ${marker}\nsecond\nthird`,
  'settings.toml':`name="${marker}"`,
  'private.txt':`${marker}\nsecond\nthird`,
  'entry.mjs':'import data from "./nested.json"; export function show(){return data;}',
 };
 for(const[path,body]of Object.entries(bodies))fs.writeFileSync(join(project,path),body);
 fs.writeFileSync(join(project,'package.json'),JSON.stringify({name:'sample',description:'A sample project.',privateField:marker}));
 fs.writeFileSync(join(bin,'package.json'),'{}');
 fs.writeFileSync(join(bin,'claude'),`#!${process.execPath}
const fs=require('node:fs'),p=fs.readFileSync(0,'utf8'),file=process.env.MAP_CAPTURE;
const first=!fs.existsSync(file);fs.appendFileSync(file,JSON.stringify(p)+'\\n');
const result={files:{},parts:{}};for(const[,kind,id]of p.matchAll(/^## (file|part): (.+)$/gm))result[kind==='file'?'files':'parts'][id]=${JSON.stringify(description)};
console.log(JSON.stringify({type:'result',result:JSON.stringify(first?{}:p.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'Users not documented.'}}:p.startsWith('Find what')?{flows:[]}:result)}));
`,{mode:0o755});
 const files=Object.keys(bodies).map(path=>({path,h:'old',category:path.endsWith('.mjs')?'code':'data'}));
 const groups=files.map((file,i)=>({id:`part${i}`,files:[file]})),links=groups.slice(1).map((g,i)=>({from:groups[i].id,to:g.id}));
 const old={name:marker,short:marker,summary:marker};
 const stateFile=join(root,'state.json');fs.writeFileSync(stateFile,JSON.stringify({version:2,done:{},projectSummary:{summary:marker},flows:[{id:'old',title:marker,steps:[]}]}));
 const {createAgentCall}=await import('../../lib/project-map/naming-cli.mjs');
 const runner=createAgentCall('claude',{scratch:root,env:{...process.env,HOME:root,PATH:`${bin}:${process.env.PATH}`,MAP_CAPTURE:capture},timeoutMs:5000});
 let result;
 try{result=await nameProject({root:project,project:'sample',groups,links,agent:'claude',stateFile,previous:{files:files.map(f=>({...f,...old})),parts:groups.map(g=>({id:g.id,...old}))},previousHashes:Object.fromEntries(files.map(f=>[f.path,f.h])),runCall:runner.call,concurrency:1});}
 finally{runner.close();}
 const prompts=fs.readFileSync(capture,'utf8').trim().split('\n').map(JSON.parse);
 assert.ok(prompts.some(p=>p.startsWith('Describe this product')));assert.ok(prompts.some(p=>p.startsWith('Find what')));assert.ok(prompts.filter(p=>p.includes('## file: patients.csv')).length>=2,'the retry is captured too');
 for(const p of prompts){assert.doesNotMatch(p,new RegExp(marker+'|555-0142'));assert.ok(p.length<=40000);}
 assert.doesNotMatch(JSON.stringify(result),new RegExp(marker));
});

test('a cut story call leaves the new map visible while making, and resumes only the story',async t=>{
 const root=fixture(t),bus=join(root,'.bus'),env={...process.env,AGENT_BUS_DIR:bus};
 const sources={
  'app/page.mjs':'document.body.onclick=()=>fetch("/quote");',
  'server/index.mjs':'import {quote} from "../shared/prices.mjs"; export function route(req,res){ if(req.url === "/quote" && req.method === "GET")res.end(quote()); }',
  'shared/prices.mjs':'import data from "../data/prices.json"; export function quote(){return data;}',
  'data/prices.json':'{"price":12}',
 };
 for(const[path,body]of Object.entries(sources)){fs.mkdirSync(join(root,path.split('/')[0]),{recursive:true});fs.writeFileSync(join(root,path),body);}
 execFileSync('git',['init','-q'],{cwd:root});
 const {acquireLock}=await import('../../lib/project-map/engine.mjs');const release=acquireLock('sample',env);
 try{await assert.rejects(makeMap({root,env,project:'sample',yes:true,withAgent:'claude',runCall:prompt=>{
  if(prompt.startsWith('Find what')){const info=statusInfo('sample',{root,env});assert.equal(info.state,'making');assert.equal(info.map.files.length,4);assert.ok(info.map.madeAt>=info.progress.startedAt);throw Error('cut story');}
  return answer(prompt);
 }}),/cut story/);}finally{release();}
 const ready=statusInfo('sample',{root,env});assert.equal(ready.state,'ready');assert.match(ready.error,/goes on from there/);assert.ok(ready.map.missing.some(x=>x.why==='The stories are still to come.'));
 const prompts=[];await makeMap({root,env,project:'sample',yes:true,withAgent:'claude',runCall:prompt=>{prompts.push(prompt);return answer(prompt);}});
 assert.equal(prompts.length,1);assert.ok(prompts[0].startsWith('Find what'));assert.equal(statusInfo('sample',{root,env}).error,null);
});
