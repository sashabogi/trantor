import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {flowPrompt} from '../../lib/project-map/naming-prompts.mjs';
import {makeMap,mapHome} from '../../lib/project-map/engine.mjs';
const description={name:'Shared work',short:'Does the work requested by a person.',summary:'Runs the requested work and returns its result.'};
function fixture(t){const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'map-stories-')));execFileSync('git',['init','-q'],{cwd:root});t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
function answer(prompt,change=()=>{}){const v={files:{},parts:{}};for(const[,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]={...description};change(v);return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'Users unknown.'}}:prompt.startsWith('Find what')?{flows:[]}:v)};}
test('story input retains later product parts and weights product links above tests',()=>{
 const ids=[...Array.from({length:40},(_,i)=>`desktop/area${i}`),'hub','ios','lib','test'],groups=ids.map(id=>({id,kind:id==='test'?'tool':'app',files:[]})),parts=Object.fromEntries(ids.map(id=>[id,{...description,summary:'long '.repeat(100)}]));
 const links=[{from:'test',to:'hub',count:900},{from:'hub',to:'lib',count:99},{from:'ios',to:'hub',count:80}];
 const prompt=flowPrompt({project:'sample',groups,parts,files:{},links}),data=JSON.parse(prompt.split('\n').at(-1));
 for(const id of ['hub','ios','lib'])assert.ok(data.parts.some(p=>p.id===id));assert.ok(data.parts.every(p=>!('summary' in p)));assert.equal(data.links[0].from,'hub');assert.ok(prompt.length<=40000);
});
test('long short text is kept at a word boundary, and rejected summaries get specific retry feedback',async t=>{
 const root=fixture(t),env={...process.env,AGENT_BUS_DIR:join(root,'.bus')},prompts=[];
 fs.writeFileSync(join(root,'main.mjs'),'export function run(){return true;}');
 let first=true;const result=await makeMap({root,project:'retry',env,yes:true,withAgent:'claude',runCall:p=>{prompts.push(p);return answer(p,v=>{for(const f of Object.values(v.files)){f.short='This useful description explains how a person can carry out the requested work safely.';if(first){f.summary='Uses middleware. '+'x'.repeat(500);first=false;}}});}});
 const retry=prompts.filter(p=>/^## file:/m.test(p))[1];assert.match(retry,/middleware/);assert.match(retry,/17 characters/);assert.ok(result.map.files[0].summary);assert.ok(result.map.files[0].short.length<=70);assert.ok('This useful description explains how a person can carry out the requested work safely.'.startsWith(result.map.files[0].short+' '));
});
test('seven rejected files produce one missing notice and are actually retried on update',async t=>{
 const root=fixture(t),env={...process.env,AGENT_BUS_DIR:join(root,'.bus')};for(let i=0;i<10;i++)fs.writeFileSync(join(root,`work${i}.mjs`),'export const value=1;');
 const result=await makeMap({root,project:'failed',env,yes:true,withAgent:'claude',runCall:p=>answer(p,v=>{for(const id of Object.keys(v.files))if(Number(id.match(/\d+/)[0])<7)v.files[id].summary='Uses middleware.';})});
 assert.deepEqual(result.map.missing.filter(m=>/^\d+ files could not be described/.test(m.why)).map(m=>m.why),['7 files could not be described. Update tries them again.']);
 const state=JSON.parse(fs.readFileSync(join(mapHome('failed',env),'naming-state.json')));assert.equal(Object.keys(state.pending).filter(k=>k.startsWith('file:')).length,7);
 const asked=[];await makeMap({root,project:'failed',env,yes:true,withAgent:'claude',runCall:p=>{asked.push(...[...p.matchAll(/^## file: (.+)$/gm)].map(m=>m[1]));return answer(p);}});assert.equal(asked.length,7);
});


test('story sources follow entry chains across several product areas',async t=>{
 const {flowSources}=await import('../../lib/project-map/flow-source.mjs'),root=fixture(t),groups=[];
 for(const family of ['alpha','beta','gamma'])for(let n=0;n<4;n++){
  const id=`${family}/area${n}`,file=`${id}/${n?'work':'page'}.mjs`,next=`${family}/area${n+1}/work.mjs`;
  fs.mkdirSync(join(root,id),{recursive:true});fs.writeFileSync(join(root,file),`// Runs the requested ${family} action.\nexport function run(){return true;}`);
  groups.push({id,kind:'app',files:[{path:file,imports:n<3?[{resolved:next,spec:'../work.mjs'}]:[],routes:n===0?[{path:'/run',line:2}]:[]}]});
 }
 const sources=flowSources(root,groups);for(const family of ['alpha','beta','gamma'])assert.equal(sources.filter(f=>f.part.startsWith(family+'/')).length,4);
});

test('budget deferrals have one notice while failed selected files remain pending',async t=>{
 const root=fixture(t),env={...process.env,AGENT_BUS_DIR:join(root,'.bus')};for(let i=0;i<350;i++)fs.writeFileSync(join(root,`work${i}.mjs`),'// Repeated work.\n'+'export const value=1;\n'.repeat(220));
 const rejected=new Set();const made=await makeMap({root,project:'limited',env,yes:true,withAgent:'codex',runCall:p=>answer(p,v=>{for(const id of Object.keys(v.files)){if(rejected.size<7)rejected.add(id);if(rejected.has(id))v.files[id].summary='Uses middleware.';}})});
 assert.equal(made.map.missing.filter(m=>/less used files/.test(m.why)).length,1);assert.equal(made.map.missing.filter(m=>/files could not be described/.test(m.why)).length,1);
 const asked=[];await makeMap({root,project:'limited',env,yes:true,withAgent:'codex',runCall:p=>{asked.push(...[...p.matchAll(/^## file: (.+)$/gm)].map(m=>m[1]));return answer(p);}});assert.deepEqual(new Set(asked),rejected);
});
