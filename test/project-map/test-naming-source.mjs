import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nameProject, estimateNaming, parseNamingAnswer, fallbackNames } from '../../lib/project-map/name.mjs';
import { chooseNamer } from '../../lib/project-map/naming-plan.mjs';
import { sourceExcerpt, validateFlows } from '../../lib/project-map/naming-prompts.mjs';
import { agentCommand } from '../../lib/project-map/naming-cli.mjs';

const description = {name:'Order totals',short:'Adds up the prices in an order.',summary:'Adds all item prices and returns zero for an empty order.'};
const forms = {
  claude: answer => JSON.stringify({type:'result',subtype:'success',is_error:false,result:JSON.stringify(answer),usage:{input_tokens:2,cache_creation_input_tokens:968,output_tokens:83}}),
  codex: answer => [JSON.stringify({type:'thread.started',thread_id:'example'}),JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(answer)}}),JSON.stringify({type:'turn.completed',usage:{input_tokens:10732,output_tokens:53}})].join('\n'),
  kimi: answer => [JSON.stringify({role:'meta',type:'system.version',version:'2.11.0'}), JSON.stringify({role:'assistant',content:JSON.stringify(answer)}), JSON.stringify({role:'meta',type:'session.resume_hint',content:'To resume this session: kimi -r example'})].join('\n'),
};
function fixture(t, count=2) {
  const root=mkdtempSync(join(tmpdir(),'map-naming-test-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'shop'));
  const files=Array.from({length:count},(_,i)=>({path:`shop/order-${i}.mjs`,h:`v1-${i}`,lang:'javascript',category:'code'}));
  for (const f of files) writeFileSync(join(root,f.path),'// Adds prices in this order.\nexport function total(items) { return items.reduce((n, item) => n + item.price, 0); }\n');
  return {root,project:'sample-shop',groups:[{id:'shop',files}],stateFile:join(root,'state.json'),agent:'codex'};
}
const fake = (format='codex',record=[]) => async prompt => {
  record.push(prompt); const answer=prompt.startsWith('Describe this product') ? {projectSummary:{sentences:[],missing:'The product audience is not supplied.'}} : {files:{},parts:{}};
  for (const [,kind,id] of prompt.matchAll(/^## (file|part): (.+)$/gm)) answer[kind==='file'?'files':'parts'][id]=description;
  return {ok:true,stdout:forms[format](answer)};
};
for (const [agent,wrap] of Object.entries(forms)) test(`${agent}: actual CLI envelope is decoded`,()=>assert.deepEqual(parseNamingAnswer(wrap({files:{'order.mjs':description}}))?.files['order.mjs'],description));
test('batches source by part, masks secrets, then names the part from file texts',async t=>{
  const options=fixture(t,80),prompts=[];
  writeFileSync(join(options.root,'shop/order-0.mjs'),'const accessToken="not-a-real-login-9362";\nexport function total(items) { return items.length; }');
  const result=await nameProject({...options,runCall:fake('claude',prompts)});
  assert.equal(prompts.length,10); assert.equal(result.failed,0);
  assert.match(prompts[0],/export function total/); assert.match(prompts[0],/«hidden»/); assert.doesNotMatch(prompts[0],/not-a-real-login-9362/);
  assert.match(prompts.at(-2),/Adds all item prices/); assert.doesNotMatch(prompts.at(-2),/export function/);
  assert.equal(Object.keys(result.files).length,80);
});
test('malformed or missing items retry once, then preserve valid siblings',async t=>{
  const options=fixture(t),prompts=[];
  const result=await nameProject({...options,runCall:async prompt=>{
    prompts.push(prompt);
    if (prompt.includes('## part:') || prompt.startsWith('Describe this product')) return fake() (prompt);
    return {ok:true,stdout:forms.codex({files:{'shop/order-0.mjs':description,'shop/order-1.mjs':{...description,short:'x'.repeat(71)}}})};
  }});
  assert.equal(prompts.length,4); assert.doesNotMatch(prompts[1],/## file: shop\/order-0.mjs/);
  assert.equal(result.failed,1); assert.ok(result.missing.some(m=>m.why==='1 file could not be described. Update tries it again.'));
});
test('resume reuses validated source and parts; changed file alone is sent next',async t=>{
  const options=fixture(t),prompts=[];
  await nameProject({...options,runCall:fake()});
  await nameProject({...options,runCall:fake('codex',prompts)}); assert.equal(prompts.length,0);
  const before=await nameProject({...options,runCall:fake()});
  const previous={files:Object.entries(before.files).map(([path,v])=>({path,part:'shop',...v})),parts:Object.entries(before.parts).map(([id,v])=>({id,...v}))};
  writeFileSync(join(options.root,'shop/order-1.mjs'),'export function total() { return 50; }');
  options.groups[0].files[1].h='v2';
  const after=await nameProject({...options,previous,previousHashes:{'shop/order-0.mjs':'v1-0','shop/order-1.mjs':'v1-1'},runCall:fake('codex',prompts)});
  assert.equal(prompts.filter(p=>p.includes('## file:')).length,1);
  assert.doesNotMatch(prompts[0],/## file: shop\/order-0.mjs/); assert.equal(after.files['shop/order-0.mjs'].name,description.name);
});
test('no agent keeps good names and admits new or changed files',async t=>{
  const options=fixture(t),previous={files:[{path:'shop/order-0.mjs',...description}],parts:[{id:'shop',...description}]};
  const result=await nameProject({...options,agent:null,previous,runCall:()=>assert.fail('must not call')});
  assert.equal(result.files['shop/order-0.mjs'].name,description.name);
  assert.equal(result.parts.shop.summary,description.summary);
  assert.ok(result.missing.some(m=>/files need a description/.test(m.why)));
});
test('auto chooses most remaining across healthy fresh plans, ignoring scoped bonuses',async()=>{
  const row=(provider,used,extra={})=>({provider,ok:true,ageMs:10,windows:[{usedPct:used}],...extra});
  const capacity={budgets:{providers:[row('kimi',30),row('codex',20),row('claude',1,{low:true})]}};
  assert.equal((await chooseNamer({settings:{namer:'auto'},capacity})).agent,'codex');
  capacity.budgets.providers[1].stale=true;
  assert.equal((await chooseNamer({settings:{namer:'auto'},capacity})).agent,'kimi');
  capacity.localOnly=true;
  assert.equal((await chooseNamer({settings:{namer:'auto'},capacity})).agent,null);
});
test('flows need existing directed links and at least three backed steps',()=>{
  const groups=['a','b','c','d'].map(id=>({id})), links=[{from:'a',to:'b'},{from:'b',to:'c'},{from:'c',to:'d'}];
  const flow={id:'place-order',title:'When you place an order',steps:links.map(l=>({...l,text:'Saves the order.'}))};
  assert.equal(validateFlows([flow],groups,links).length,1);
  assert.equal(validateFlows([{...flow,steps:[...flow.steps.slice(0,2),{from:'c',to:'missing',text:'Invented.'}]}],groups,links).length,0);
  const returned=[links[0],{from:'a',to:'c'},links[2]];
  assert.equal(validateFlows([{...flow,steps:returned.map(l=>({...l,text:'The caller continues after the previous call returns.'}))}],groups,[...links,returned[1]]).length,1);
});
test('source includes late exports and refuses symlinks outside the root',t=>{
  const options=fixture(t);
  writeFileSync(join(options.root,'shop/order-0.mjs'),'const value = 1;\n'.repeat(1000)+'export const finish = () => value;\n');
  assert.match(sourceExcerpt(options.root,options.groups[0].files[0]),/export const finish/);
  symlinkSync('/etc/passwd',join(options.root,'shop/link.mjs'));
  assert.equal(sourceExcerpt(options.root,{path:'shop/link.mjs'}),null);
});
test('estimates include real source batches, answers and CLI overhead',t=>{
  const options=fixture(t,80),est=estimateNaming(options);
  assert.equal(est.files,80); assert.equal(est.calls,10); assert.ok(est.tokens>20000);
  assert.equal(fallbackNames([{id:'desktop/src/orders',files:[]}]).parts['desktop/src/orders'].name,'Orders');
});
test('CLI commands are isolated and have no unnecessary tools',()=>{
  assert.ok(agentCommand('claude','{}').args.includes('--safe-mode'));
  assert.ok(agentCommand('codex','{}').args.includes('project_doc_max_bytes=0'));
  assert.ok(agentCommand('kimi','{}').args.includes('stream-json'));
});
test('a failed changed description stays pending after the engine saves new hashes',async t=>{
  const options=fixture(t,1),previous={files:[{path:'shop/order-0.mjs',part:'shop',...description}],parts:[{id:'shop',...description}]};
  await nameProject({...options,previous,previousHashes:{},runCall:async()=>({ok:false})});
  const prompts=[];
  await nameProject({...options,previous,previousHashes:{'shop/order-0.mjs':'v1-0'},runCall:fake('codex',prompts)});
  assert.ok(prompts.some(p=>p.includes('## file: shop/order-0.mjs')));
});
test('an update without an agent leaves changed names pending for the next agent run',async t=>{
  const options=fixture(t,1),previous={files:[{path:'shop/order-0.mjs',part:'shop',...description}],parts:[{id:'shop',...description}]};
  await nameProject({...options,agent:null,previous,previousHashes:{}});
  const prompts=[];
  await nameProject({...options,previous,previousHashes:{'shop/order-0.mjs':'v1-0'},runCall:fake('codex',prompts)});
  assert.ok(prompts.some(p=>p.includes('## file: shop/order-0.mjs')));
});
test('exhausted rate retries keep remaining names pending',async t=>{
  const options=fixture(t,210); let calls=0, time=0;
  const result=await nameProject({...options,concurrency:1,retryOptions:{now:()=>time,sleep:async ms=>{time+=ms;}},runCall:async()=>{calls++;return {ok:false,stdout:'{"type":"error","message":"429 Too Many Requests"}'};}});
  assert.equal(calls,6); assert.equal(result.failed,211); assert.ok(result.missing.some(m=>m.why==='210 files could not be described. Update tries them again.'));
});
test('fake executable CLIs return the recorded Claude, Codex and Kimi wire forms',async t=>{
  const {runCli}=await import('../../lib/project-map/naming-cli.mjs');
  const options=fixture(t);
  const cli=join(options.root,'fake-cli.mjs');
  writeFileSync(cli,'let text=""; for await (const chunk of process.stdin) text+=chunk; process.stdout.write(text);');
  for (const wrap of Object.values(forms)) {
    const result=await runCli({cmd:process.execPath,args:[cli],input:wrap({files:{'order.mjs':description}}),cwd:options.root,timeoutMs:5000});
    assert.ok(result.ok); assert.deepEqual(parseNamingAnswer(result.stdout).files['order.mjs'],description);
  }
});
test('auth homes link login files but exclude project instructions and tool settings',async t=>{
  const {isolatedHome}=await import('../../lib/project-map/naming-cli.mjs');
  const {existsSync,lstatSync,readlinkSync}=await import('node:fs');
  const options=fixture(t),original=join(options.root,'original');
  mkdirSync(join(original,'.codex'),{recursive:true});
  writeFileSync(join(original,'.codex','auth.json'),'{}');
  writeFileSync(join(original,'.codex','AGENTS.md'),'Do not load this.');
  writeFileSync(join(original,'.codex','config.toml'),'Do not load this.');
  const home=isolatedHome({env:{HOME:original},scratch:options.root});
  try {
    assert.ok(lstatSync(join(home.env.CODEX_HOME,'auth.json')).isSymbolicLink());
    assert.equal(readlinkSync(join(home.env.CODEX_HOME,'auth.json')),join(original,'.codex','auth.json'));
    assert.equal(existsSync(join(home.env.CODEX_HOME,'AGENTS.md')),false);
    assert.equal(existsSync(join(home.env.CODEX_HOME,'config.toml')),false);
    assert.notEqual(home.env.HOME,original);
  } finally {home.close();}
  assert.ok(existsSync(original));
});

test('a rate-limited batch pauses visibly and resumes without using its validation retry',async t=>{
  const options=fixture(t,2), prompts=[], progress=[];
  let time=0, calls=0;
  const answer=fake('codex',prompts);
  const result=await nameProject({...options,concurrency:1,
    retryOptions:{now:()=>time,sleep:async ms=>{time+=ms;}},
    onProgress:p=>progress.push(p),
    runCall:async prompt=>{ calls++; return calls===1 ? {ok:false,stderr:'429 retry after 2 seconds'} : answer(prompt); },
  });
  assert.equal(result.failed,0);
  assert.equal(result.usage.calls,4);
  assert.equal(time,2000);
  assert.ok(progress.some(p=>p.pause?.retryAt));
  assert.equal(prompts.filter(p=>p.includes('## file:')).length,1);
});

test('a missing flow answer is retried on the next update',async t=>{
  const options=fixture(t,4);
  options.groups=options.groups[0].files.map((f,i)=>({id:`part${i}`,files:[f]}));
  options.links=[0,1,2].map(i=>({from:`part${i}`,to:`part${i+1}`}));
  await nameProject({...options,runCall:async prompt=>prompt.startsWith('Find what') ? {ok:false} : fake()(prompt)});
  let calls=0;
  const flow={id:'place-order',title:'When you place an order',steps:options.links.map(l=>({...l,text:'Passes the order to the next part.'}))};
  const result=await nameProject({...options,runCall:async prompt=>{
    calls++;
    assert.match(prompt,/^Find what/);
    return {ok:true,stdout:forms.codex({flows:[flow]})};
  }});
  assert.equal(calls,1);
  assert.deepEqual(result.flows,[flow]);
  assert.ok(result.missing.some(m=>m.why.includes('Only one thing people do here')));
});

test('timed-out source batches are halved and successful halves are kept',async t=>{
  const options=fixture(t,8), sizes=[];
  const answer=fake();
  const result=await nameProject({...options,concurrency:1,runCall:async(prompt,batch)=>{
    if(batch[0]?.kind==='file') {
      sizes.push(batch.length);
      if(batch.length>2) return {ok:false,timedOut:true};
    }
    return answer(prompt);
  }});
  assert.equal(result.failed,0);
  assert.deepEqual(sizes,[8,4,2,2,4,2,2]);
  assert.equal(Object.values(result.files).filter(v=>v.summary).length,8);
});

test('a CLI deadline is reported as a timeout so its batch can be split',async()=>{
  const {runCli}=await import('../../lib/project-map/naming-cli.mjs');
  const result=await runCli({cmd:process.execPath,args:['-e','setInterval(() => {}, 1000)'],timeoutMs:25});
  assert.equal(result.ok,false);
  assert.equal(result.timedOut,true);
});

test('even a higher requested concurrency starts at most two naming calls',async t=>{
  const options=fixture(t,30),answer=fake();
  let active=0,maximum=0;
  const result=await nameProject({...options,concurrency:20,runCall:async prompt=>{
    active++; maximum=Math.max(maximum,active);
    await new Promise(resolve=>setImmediate(resolve));
    const value=await answer(prompt);
    active--;
    return value;
  }});
  assert.equal(result.failed,0);
  assert.equal(maximum,2);
});

test('flow evidence follows entry files to late cross-part calls and masks source',async t=>{
  const {flowSources}=await import('../../lib/project-map/flow-source.mjs');
  const {flowPrompt}=await import('../../lib/project-map/naming-prompts.mjs');
  const options=fixture(t,4),files=options.groups[0].files;
  options.groups=files.map((f,i)=>({id:`part${i}`,files:[f]}));
  files[0].routes=[{method:'POST',path:'/order',line:2}];
  for(let i=0;i<3;i++) files[i].imports=[{resolved:files[i+1].path,names:['move'],locals:{move:'move'}}];
  writeFileSync(join(options.root,files[1].path),'const padding = 1;\n'.repeat(1000)+'export function next() {\nconst accessToken="fake-flow-login-9362";\nreturn move(accessToken);\n}\n');
  const evidence=flowSources(options.root,options.groups);
  assert.equal(evidence.length,4);
  const code=evidence.find(f=>f.path===files[1].path).code;
  assert.match(code,/1003: return move/);
  assert.match(code,/«hidden»/);
  assert.doesNotMatch(code,/fake-flow-login/);
  const names=fallbackNames(options.groups);
  const prompt=flowPrompt({...options,...names,links:[]});
  assert.ok(prompt.length<=40000);
  assert.match(prompt,/return move/);
});

test('a change outside the sampled excerpt still invalidates the file description',async t=>{
  const options=fixture(t,1),file=options.groups[0].files[0];
  const body='const padding = 1;\n'.repeat(1000);
  writeFileSync(join(options.root,file.path),body+'const hiddenChange = 1;\n');
  const first=await nameProject({...options,runCall:fake()});
  const previous={files:[{path:file.path,part:'shop',...first.files[file.path]}],parts:[{id:'shop',...first.parts.shop}]};
  const before=sourceExcerpt(options.root,file);
  writeFileSync(join(options.root,file.path),body+'const hiddenChange = 2;\n');
  file.h='changed-outside-excerpt';
  assert.equal(sourceExcerpt(options.root,file),before);
  const prompts=[];
  await nameProject({...options,previous,previousHashes:{[file.path]:'v1-0'},runCall:fake('codex',prompts)});
  assert.equal(prompts.filter(p=>p.includes('## file:')).length,1);
});
