import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {makeMap,statusInfo,mapHome} from '../../lib/project-map/engine.mjs';
import {scanProject} from '../../lib/project-map/scan.mjs';
import {validateFlows,flowPrompt} from '../../lib/project-map/naming-prompts.mjs';
const description={name:'Shared lists',short:'Keeps the things people need.',summary:'People save the things they need.'};
function fixture(t){const dir=fs.mkdtempSync(join(tmpdir(),'map-preserve-')),root=join(dir,'project');fs.mkdirSync(root);t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const env={...process.env,AGENT_BUS_DIR:join(dir,'bus'),HOME:join(dir,'home')};const git=(...args)=>execFileSync('git',args,{cwd:root,encoding:'utf8',timeout:5000}).trim();git('init','-q');const commit=()=>{git('add','.');git('-c','user.name=Map test','-c','user.email=map@example.invalid','commit','-qm','Update lists');};fs.writeFileSync(join(root,'main.mjs'),'export const items=[];');commit();return {root,env,commit};}
function answer(p){const v={files:{},parts:{}};for(const[,kind,id]of p.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]=description;return {ok:true,stdout:JSON.stringify(p.startsWith('Describe this product')?{projectSummary:{sentences:['Lists keeps things people need.','Families use it to plan shopping.'],missing:null}}:p.startsWith('Find what')?{flows:[]}:v)};}
for(const mode of ['signed-out','no-agent','bad-answer'])test(`${mode} update leaves the finished map and its source position unchanged`,async t=>{
 const {root,env,commit}=fixture(t),opts={root,env,project:'lists',yes:true,withAgent:'claude',runCall:answer};
 const first=await makeMap(opts),before=fs.readFileSync(join(mapHome('lists',env),'map.json'),'utf8');fs.writeFileSync(join(root,'main.mjs'),'export const items=[1];');commit();
 let saved=0;const result=await makeMap({...opts,withAgent:mode==='no-agent'?null:'claude',runCall:()=>({ok:false,stderr:mode==='signed-out'?'Not logged in.':'No answer.'}),onSaved:()=>saved++});
 assert.equal(fs.readFileSync(join(mapHome('lists',env),'map.json'),'utf8'),before);assert.equal(saved,0);assert.equal(result.made,false);const shown=statusInfo('lists',{root,env});assert.deepEqual(shown.map,first.map);assert.equal(shown.behind.commits,1);assert.ok(shown.error);assert.doesNotMatch(shown.error,/not finished/);assert.ok(Date.parse(shown.map.madeAt)<Date.parse(shown.progress.startedAt),'screen sees the old finished map, not an interrupted new one');
});
test('a cut update saves new descriptions but advances its commit only after completion',async t=>{
 const {root,env,commit}=fixture(t),opts={root,env,project:'lists',yes:true,withAgent:'claude',runCall:answer};const first=await makeMap(opts);
 fs.writeFileSync(join(root,'main.mjs'),'export const items=[1];');commit();
 await assert.rejects(makeMap({...opts,runCall:p=>{if(p.startsWith('Describe this product'))throw Error('cut summary');const r=answer(p);r.stdout=r.stdout.replaceAll('People save the things they need.','People now save and share their lists.');return r;}}),/cut summary/);
 const cut=statusInfo('lists',{root,env});assert.equal(cut.map.commit,first.map.commit);assert.equal(cut.behind.commits,1);assert.match(cut.map.files[0].summary,/now save/);
 await makeMap(opts);assert.equal(statusInfo('lists',{root,env}).behind.commits,0);
});
test('missing text is grouped and gives plain guidance without file paths or command syntax',async t=>{
 const {root,env}=fixture(t);fs.mkdirSync(join(root,'shared'));fs.writeFileSync(join(root,'shared/money.js'),'export const amount=1;');
 const made=await makeMap({root,env,project:'lists',yes:true});const words=made.map.missing.map(x=>x.why).join(' ');assert.doesNotMatch(words,/main\.mjs|shared\/|map\.namer|--with|README|package\.json|entry points|fallback|naming agent/);assert.match(words,/2 files/);
 const failed=await makeMap({root,env,project:'fresh',yes:true,withAgent:'claude',runCall:p=>p.startsWith('##')?answer(p):({ok:true,stdout:'{}'})});
 if(failed.map)assert.doesNotMatch(failed.map.missing.map(x=>x.why).join(' '),/main\.mjs|shared\/|README|package\.json|entry points|fallback|naming agent/);
});
test('stories allow a response back to an earlier caller but reject unsupported reverse travel',()=>{
 const groups=['pages','server','store'].map(id=>({id,files:[]})),links=[{from:'pages',to:'server'},{from:'server',to:'store'}];
 const steps=[{from:'pages',to:'server',text:'Pages asks Server for the saved list.'},{from:'server',to:'store',text:'Server reads the saved list from Store.'},{from:'store',to:'server',text:'Store returns the saved list to Server.'},{from:'server',to:'pages',text:'Server sends the list back to Pages.'}];
 assert.deepEqual(validateFlows([{id:'list',title:'When you open a list',steps}],groups,links)[0]?.steps,steps);
 for(const bad of [[steps[3],...steps.slice(0,3)],[...steps.slice(0,2),{...steps[2],text:'Store starts unrelated work in Server.'}]])assert.equal(validateFlows([{id:'bad',title:'Bad order',steps:bad}],groups,links).length,0);
 assert.match(flowPrompt({groups,links,parts:{},files:{}}),/reverse|opposite/);
});
test('internal metadata and generated map notes do not count as omitted files',t=>{
 const {root}=fixture(t);fs.mkdirSync(join(root,'.trantor'));fs.writeFileSync(join(root,'.trantor/project.json'),'{}');fs.mkdirSync(join(root,'graft'));fs.writeFileSync(join(root,'graft/INDEX.md'),'# graft — repo map\nSmall markdown nodes summarising this repo.\ngraft_file_api');fs.writeFileSync(join(root,'graft/note.md'),'Generated notes.');
 assert.equal(scanProject(root).problems.filter(p=>p.code==='omitted').length,0);
 fs.rmSync(join(root,'.git'),{recursive:true});assert.equal(scanProject(root).problems.filter(p=>p.code==='omitted').length,0);
 fs.writeFileSync(join(root,'image.png'),Buffer.from([0,1,2]));assert.match(scanProject(root).problems.find(p=>p.code==='omitted').message,/1 file was/);
});

test('actual CLI sign-in refusal keeps the old map and its update distance',async t=>{
 const {root,env,commit}=fixture(t);const first=await makeMap({root,env,project:'lists',yes:true,withAgent:'claude',runCall:answer});
 fs.writeFileSync(join(root,'main.mjs'),'export const items=[2];');commit();const bin=join(env.AGENT_BUS_DIR,'bin');fs.mkdirSync(bin,{recursive:true});
 fs.writeFileSync(join(bin,'claude'),`#!${process.execPath}\nconsole.log(JSON.stringify({type:'result',is_error:true,result:'Not logged in.'}));\n`,{mode:0o755});
 const runEnv={...env,PATH:`${bin}:${env.PATH}`,TRANTOR_NO_KEYCHAIN:'1',RELAY_URL:'http://127.0.0.1:9'},cli=join(import.meta.dirname,'../../bin/map.mjs');
 assert.throws(()=>execFileSync(process.execPath,[cli,'update','--project','lists','--with','claude','--yes','--json'],{cwd:root,env:runEnv,timeout:15000,stdio:['ignore','pipe','pipe']}),e=>e.status===1 && /not logged in/.test(String(e.stderr)));
 const shown=JSON.parse(execFileSync(process.execPath,[cli,'show','--project','lists','--json'],{cwd:root,env:runEnv,timeout:15000,stdio:['ignore','pipe','pipe']}));assert.deepEqual(shown.map,first.map);assert.equal(shown.state,'ready');assert.equal(shown.behind.commits,1);assert.match(shown.error,/not logged in/);assert.ok(shown.map.madeAt<shown.progress.startedAt);
});
