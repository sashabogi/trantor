import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {execFileSync,spawn} from 'node:child_process';
import {makeMap,statusInfo,mapHome} from '../../lib/project-map/engine.mjs';
import {startTestHub} from '../lib/test-hub.mjs';
import {keyFile,generate,signRequest} from '../../lib/identity.mjs';
const ROOT=resolve(import.meta.dirname,'../..');
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'map-state-')),root=join(dir,'project'),bus=join(dir,'bus'),home=join(dir,'home');
 for(const p of [root,bus,home])mkdirSync(p);
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 writeFileSync(join(root,'list.mjs'),'export const items = [];');
 const env={...process.env,HOME:home,AGENT_BUS_DIR:bus,RELAY_PROJECT:'home',RELAY_HOST_ID:'studio-mac',RELAY_URL:'http://127.0.0.1:9',TRANTOR_NO_KEYCHAIN:'1'};
 delete env.RELAY_SESSION;delete env.RELAY_AGENT;
 const git=(...args)=>execFileSync('git',args,{cwd:root,env,encoding:'utf8',timeout:5000}).trim();
 git('init','-q');git('add','list.mjs');git('-c','user.name=Map test','-c','user.email=map@example.invalid','commit','-qm','Start the list');
 return {dir,root,bus,env,git};
}
function cli(root,env,...args){return new Promise((resolveRun,reject)=>{
 const child=spawn(process.execPath,[join(ROOT,'bin/map.mjs'),...args],{cwd:root,env,stdio:['ignore','pipe','pipe']});
 let stdout='',stderr='';const timer=setTimeout(()=>child.kill('SIGKILL'),15000);
 child.stdout.on('data',d=>stdout+=d);child.stderr.on('data',d=>stderr+=d);
 child.on('error',reject);child.on('close',code=>{clearTimeout(timer);resolveRun({code,stdout,stderr});});
});}
const refused={ok:true,stdout:JSON.stringify({type:'result',is_error:true,result:'Not logged in. Please run /login.'})};

test('a map stores the scanned commit and reports later commits and changed files',async t=>{
 const {root,env,git}=fixture(t);
 const made=await makeMap({root,env,project:'home',yes:true});
 assert.equal(made.map.commit,git('rev-parse','HEAD'));
 writeFileSync(join(root,'list.mjs'),'export const items = [1];');git('add','list.mjs');git('-c','user.name=Map test','-c','user.email=map@example.invalid','commit','-qm','Add an item');
 assert.deepEqual(statusInfo('home',{root,env}).behind,{commits:1,files:1});
});

test('actual CLI uploads to an enforcing hub without RELAY_SESSION and retains scope refusals',async t=>{
 const {root,bus,env}=fixture(t),hub=await startTestHub({env:{RELAY_AUTH:'enforce',RELAY_ENROLL:'tofu'}});
 t.after(()=>hub.stop());
 const seat={...generate(),name:'studio-mac:home',kind:'agent'};
 const send=async(method,path,payload)=>{const body=payload&&JSON.stringify(payload);const options={method,headers:{'content-type':'application/json',...signRequest(seat,{method,path,body})}};if(body) options.body=body;const r=await fetch(hub.base+path,options);return {status:r.status,body:await r.json()};};
 assert.equal((await send('POST','/enroll',{name:seat.name,kind:'agent',scopes:[{project:'home',role:'write'}]})).status,200);
 mkdirSync(join(bus,'keys'));writeFileSync(keyFile(join(bus,'keys'),'studio-mac:home'),JSON.stringify(seat));
 const runEnv={...env,RELAY_URL:hub.base};
 const made=await cli(root,runEnv,'make','--project','home','--yes','--json');
 assert.equal(made.code,0,made.stderr);assert.doesNotMatch(made.stderr,/hub copy:/);
 const read=await send('GET','/project-map?project=home');
 assert.equal(read.status,200);assert.equal(read.body.map.commit,JSON.parse(made.stdout).map.commit);
 const denied=await cli(root,{...runEnv,RELAY_SESSION:'studio-mac:home'},'make','--project','forbidden','--yes','--json');
 assert.match(denied.stderr,/hub copy:.*forbidden/);
 assert.equal((await send('GET','/project-map?project=forbidden')).status,403);
});

test('a first CLI map with a logged-out plan writes no map and reports its reason',async t=>{
 const {root,dir,env}=fixture(t),bin=join(dir,'bin');mkdirSync(bin);
 writeFileSync(join(bin,'claude'),`#!${process.execPath}\nconsole.log(${JSON.stringify(refused.stdout)});\n`,{mode:0o755});
 const runEnv={...env,PATH:`${bin}:${env.PATH}`};
 const made=await cli(root,runEnv,'make','--project','home','--yes','--with','claude','--json');
 assert.equal(made.code,1);assert.match(made.stderr,/Claude is not logged in/);
 assert.equal(existsSync(join(mapHome('home',env),'map.json')),false);
 const shown=JSON.parse((await cli(root,runEnv,'show','--project','home','--json')).stdout);
 assert.equal(shown.state,'none');assert.match(shown.error,/Claude is not logged in/);
});

test('a logged-out update preserves an older description and exposes the failure',async t=>{
 const {root,env}=fixture(t),description={name:'Shopping list',short:'Keeps planned purchases.',summary:'People can keep a list of planned purchases.'};
 const answer=prompt=>({ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'No audience information.'}}:{files:{'list.mjs':description},parts:{root:description}})});
 await makeMap({root,env,project:'home',yes:true,withAgent:'claude',runCall:answer});
 writeFileSync(join(root,'list.mjs'),'export const items = [1];');
 const updated=await makeMap({root,env,project:'home',yes:true,withAgent:'claude',runCall:async()=>refused});
 assert.equal(updated.map.files[0].summary,description.summary);
 assert.match(statusInfo('home',{root,env}).error,/Claude is not logged in/);
 assert.ok(JSON.parse(readFileSync(join(mapHome('home',env),'naming-state.json'))).pending['file:list.mjs']);
});

test('update progress counts unchanged current files once and completes changed files',async t=>{
 const {root,env}=fixture(t),description={name:'Shopping list',short:'Keeps planned purchases.',summary:'People keep planned purchases here.'};
 const answer=prompt=>{const v={files:{},parts:{}};for(const[,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]=description;return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'Users not documented.'}}:v)};};
 for(let i=0;i<20;i++)writeFileSync(join(root,`list${i}.mjs`),'export const items=[];');
 await makeMap({root,env,project:'home',yes:true,withAgent:'codex',runCall:answer});
 writeFileSync(join(root,'list.mjs'),'export const items=[1];');
 let observed=false;
 await makeMap({root,env,project:'home',yes:true,withAgent:'codex',runCall:prompt=>{
  if(!observed){observed=true;const p=statusInfo('home',{root,env}).progress;assert.equal(p.done,20);assert.equal(p.total,21);assert.equal(p.phase,'files');}
  return answer(prompt);
 }});
 assert.ok(observed);assert.equal(statusInfo('home',{root,env}).progress.total,21);assert.equal(statusInfo('home',{root,env}).progress.done,21);
});

test('unselected plans have separate quotes and an empty folder costs zero',async t=>{
 const {root,env}=fixture(t);
 const shown=JSON.parse((await cli(root,env,'show','--project','home','--json')).stdout);
 assert.equal(shown.estimate.with,null);
 assert.ok(shown.estimate.byPlan.codex>shown.estimate.byPlan.claude);
 assert.ok(shown.estimate.byPlan.kimi>shown.estimate.byPlan.claude);
 rmSync(join(root,'list.mjs'));
 const empty=JSON.parse((await cli(root,env,'show','--project','empty','--json')).stdout);
 assert.equal(empty.estimate.files,0);assert.equal(empty.estimate.tokens,0);
 assert.deepEqual(empty.estimate.byPlan,{codex:0,claude:0,kimi:0});
});

test('the hub map survives a hub restart',async t=>{
 const {dir}=fixture(t),hubDir=join(dir,'hub');
 const map=JSON.parse(readFileSync(join(ROOT,'test/fixtures/project-map.json')));
 let hub;
 try{
  hub=await startTestHub({dir:hubDir,env:{RELAY_STORE:'json',RELAY_AUTH:'off'}});
  const sent=await fetch(hub.base+'/project-map',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(map)});assert.equal(sent.status,200);
  await hub.stop();hub=null;
  hub=await startTestHub({dir:hubDir,env:{RELAY_STORE:'json',RELAY_AUTH:'off'}});
  const read=await fetch(hub.base+`/project-map?project=${map.project}`);assert.equal(read.status,200);
  assert.deepEqual((await read.json()).map,map);
 }finally{if(hub)await hub.stop();}
});


test('a sign-in refusal stops after the first call and leaves no first map',async t=>{
 const {root,env}=fixture(t);let calls=0;
 const result=await makeMap({root,env,project:'home',yes:true,withAgent:'claude',concurrency:1,runCall:async()=>{calls++;return {ok:false,stderr:'Nobody is signed in.'};}});
 assert.equal(calls,1);assert.equal(result.made,false);assert.match(result.error,/Claude is not logged in/);
 assert.equal(existsSync(join(mapHome('home',env),'map.json')),false);
});

test('Claude without a credentials file uses its real home without changing its configuration',async t=>{
 const {dir,env}=fixture(t),bin=join(dir,'bin'),config=join(env.HOME,'.claude');
 mkdirSync(bin);mkdirSync(config);writeFileSync(join(bin,'package.json'),'{}');
 const settings='{"doNotChange":true}';writeFileSync(join(config,'settings.json'),settings);
 const command=`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
const args=process.argv.slice(2);
if(process.env.HOME!==process.env.EXPECTED_HOME || process.env.CLAUDE_CONFIG_DIR || fs.existsSync(path.join(process.env.HOME,'.claude/.credentials.json')))process.exit(1);
if(!args.includes('--safe-mode') || !args.includes('--strict-mcp-config') || args[args.indexOf('--setting-sources')+1]!=='' || args[args.indexOf('--tools')+1]!=='' || !args.includes('--no-session-persistence'))process.exit(2);
if(process.cwd()===process.env.HOME)process.exit(3);
console.log(JSON.stringify({type:'result',result:JSON.stringify({projectSummary:{sentences:['This is a shopping list.','People use it to plan purchases.'],missing:null}})}));
`;
 writeFileSync(join(bin,'claude'),command,{mode:0o755});
 const runEnv={...env,EXPECTED_HOME:env.HOME,PATH:`${bin}:${env.PATH}`};delete runEnv.CLAUDE_CONFIG_DIR;
 const {createAgentCall,parseAgentAnswer}=await import('../../lib/project-map/naming-cli.mjs');
 const runner=createAgentCall('claude',{env:runEnv,scratch:dir,timeoutMs:5000});
 try{const result=await runner.call('Describe the supplied product.');assert.ok(result.ok);assert.equal(parseAgentAnswer(result.stdout).projectSummary.sentences.length,2);}
 finally{runner.close();}
 assert.equal(readFileSync(join(config,'settings.json'),'utf8'),settings);
 assert.equal(existsSync(join(config,'.credentials.json')),false);
 assert.deepEqual((await import('node:fs')).readdirSync(config),['settings.json']);
});
