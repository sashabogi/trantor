// The four small faults of #19045: what an SKILL.md may send, notes folders, no plan left, the quick quote, saving.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {dirname,join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {sourceExcerpt} from '../../lib/project-map/naming-prompts.mjs';
import {INPUT_POLICY,notesText,skillHead} from '../../lib/project-map/input-shape.mjs';
import {chooseNamer} from '../../lib/project-map/naming-plan.mjs';
import {acquireLock,countQuoteOnce,endSaving,makeMap,mapHome,quickEstimate,refreshEstimate,statusInfo} from '../../lib/project-map/engine.mjs';

const CLI=fileURLToPath(new URL('../../bin/map.mjs',import.meta.url));
const HEADING='MarkerInHeadingZebulon',BODY='MarkerInBodyQuillon',OTHER='MarkerInFieldYarrow',SAID='MarkerInDescriptionOkapi';
const SKILL=`---\nname: invoices\ndescription: Writes invoices for ${SAID}.\nowner: ${OTHER}\n---\n# ${HEADING}\n${BODY}\n`;
const described={name:'Something useful',short:'Does something useful.',summary:'Does something useful for the people here.'};
const answer=prompt=>{const v={files:{},parts:{}};for(const [,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]=described;return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'Not known.'}}:prompt.startsWith('Find what')?{flows:[]}:v)};};
/** Above 40 files the folders are the parts. */
function project(t,extra={}) {
 const root=fs.realpathSync(fs.mkdtempSync(join(tmpdir(),'map-after-')));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
 const files={...Object.fromEntries(Array.from({length:42},(_,i)=>[`src/file${i}.mjs`,`export const value${i}=${i};`])),...extra};
 for(const[path,body]of Object.entries(files)){fs.mkdirSync(join(root,dirname(path)),{recursive:true});fs.writeFileSync(join(root,path),body);}
 execFileSync('git',['init','-q'],{cwd:root});
 return {root,env:{...process.env,HOME:root,AGENT_BUS_DIR:join(root,'.bus')}};
}
const row=(provider,used,extra={})=>({provider,ok:true,ageMs:10,windows:[{usedPct:used}],...extra});
const signedIn=(...names)=>['claude','codex','kimi'].map(provider=>({provider,installed:true,available:names.includes(provider)}));

test('of a SKILL.md only the name and description from its head go out, from every place that sends files',async t=>{
 const {root,env}=project(t,{'skills/invoices/SKILL.md':SKILL,'docs/helper/SKILL.md':SKILL,'skills/invoices/notes.md':`# ${HEADING}\n${BODY}`});
 const sent=[];
 await makeMap({root,env,project:'after',yes:true,withAgent:'claude',runCall:prompt=>{sent.push(prompt);return answer(prompt);}});
 const all=sent.join('\n');
 assert.match(all,new RegExp(SAID));assert.match(all,/invoices/);
 for(const marker of [HEADING,BODY,OTHER])assert.doesNotMatch(all,new RegExp(marker));
});
test('a head that is missing, open or not valid never lets the text below it through',t=>{
 const {root}=project(t);
 const read=body=>{fs.writeFileSync(join(root,'SKILL.md'),body);return sourceExcerpt(root,{path:'SKILL.md',category:'docs'});};
 for(const body of [`# ${HEADING}\ndescription: ${BODY}`,`---\nname: a\ndescription: ${BODY}\n# never closed`,`text\n---\ndescription: ${BODY}\n---\n`,`---\nname: a\nowner: ${OTHER}\n---\n${BODY}`])
  assert.equal(read(body),`File length: ${body.length} characters.`);
 assert.deepEqual(skillHead(`---\nname: a\ndescription: Use when: it rains\nowner: ${OTHER}\n---\n${BODY}`),{name:'a',description:'Use when: it rains'});
 assert.deepEqual(skillHead(`---\r\nname: a\r\ndescription: >\r\n  Two\r\n  lines\r\n---\r\n${BODY}`),{name:'a',description:'Two lines'});
});
test('a folder of notes says what it is without an agent; one other file in it and the agent is asked',async t=>{
 const notes=Object.fromEntries(Array.from({length:24},(_,i)=>[`patients/note${i}.md`,`# ${HEADING}\n${BODY}`]));
 const {root,env}=project(t,notes),asked=[];
 const run=()=>makeMap({root,env,project:'after',yes:true,withAgent:'claude',runCall:prompt=>{asked.push(...[...prompt.matchAll(/^## part: (.+)$/gm)].map(m=>m[1]));return answer(prompt);}});
 const part=(await run()).map.parts.find(p=>p.id==='patients');
 assert.equal(part.summary,"24 notes. Their contents aren't sent.");assert.equal(part.short,part.summary);
 assert.deepEqual(asked,['src']);
 fs.writeFileSync(join(root,'patients/list.mjs'),'export const list=[];');
 assert.equal((await run()).map.parts.find(p=>p.id==='patients').summary,described.summary);
 assert.equal(notesText([{path:'a/x.md'}]),"1 note. Its contents aren't sent.");assert.equal(notesText([{path:'a/x.md'},{path:'a/y.txt'}]),"2 text files. Their contents aren't sent.");
 assert.equal(notesText([{path:'a/README.md'}]),null);assert.equal(notesText([]),null);
});
test('a notes folder does not turn a failed first run into a map',async t=>{
 const {root,env}=project(t,{'notes/a.md':'one'});
 const result=await makeMap({root,env,project:'after',yes:true,withAgent:'claude',runCall:()=>({ok:false,stderr:'Not logged in'})});
 assert.equal(result.made,false);assert.match(result.error,/Claude is not logged in/);
});
test('a map from before reads only its SKILL.md files again',async t=>{
 const {root,env}=project(t,{'skills/invoices/SKILL.md':SKILL,'skills/invoices/guide.md':'guide','data/list.json':'{"items":[]}'});
 let asked=[];
 const run=()=>makeMap({root,env,project:'after',yes:true,withAgent:'claude',runCall:prompt=>{asked.push(...[...prompt.matchAll(/^## file: (.+)$/gm)].map(m=>m[1]));return answer(prompt);}});
 await run();
 const file=join(mapHome('after',env),'naming-state.json'),state=JSON.parse(fs.readFileSync(file,'utf8'));
 assert.equal(state.inputPolicy,INPUT_POLICY);
 delete state.done['file:skills/invoices/SKILL.md'];fs.writeFileSync(file,JSON.stringify({...state,inputPolicy:1}));
 asked=[];await run();assert.deepEqual(asked,['skills/invoices/SKILL.md']);
 asked=[];await run();assert.deepEqual(asked,[]);
});
test('auto says "too little left" only when every signed-in plan was read and is nearly empty',async t=>{
 const ask=(providers,...names)=>chooseNamer({settings:{namer:'auto'},capacity:{budgets:{providers}},availability:signedIn(...names)});
 assert.equal((await ask([row('claude',97),row('codex',100)],'claude','codex')).why,'low');
 assert.equal((await ask([row('claude',97),row('codex',95,{stale:true})],'claude','codex')).why,'unknown');
 assert.equal((await ask([row('claude',97)],'claude','codex')).why,'unknown');
 assert.equal((await ask([row('claude',97),row('codex',10)],'claude','codex')).agent,'codex');
 assert.equal((await chooseNamer({settings:{},availability:signedIn('claude')})).why,'none');
 const said=async(why,...names)=>(await refreshEstimate({files:1},{availability:signedIn(...names),why})).reason;
 assert.equal(await said('low','claude'),'No signed-in plan has enough left to start now.');
 assert.match(await said('unknown','claude'),/could not be checked/);assert.equal(await said('none','claude'),'Choose a signed-in plan.');
 assert.match(await said('low'),/^Sign in first/);
 const {root,env}=project(t);
 const made=await makeMap({root,env,project:'after',yes:true,withAgent:'auto',capacity:{budgets:{providers:[row('claude',97)]}},runCall:()=>assert.fail('must not call')});
 assert.equal(made.error,'No signed-in plan has enough left to start now.');
});
test('the quick answer has the number of files at once and the whole quote once it is worked out, until a file changes',async t=>{
 const {root,env}=project(t),options={root,env,project:'after',withAgent:'claude'};
 const first=await quickEstimate(options);
 assert.equal(first.estimate,null);assert.equal(first.counting.files,42);
 assert.equal(countQuoteOnce(options),true);
 const second=await quickEstimate(options);
 assert.equal(second.counting,null);assert.equal(second.estimate.files,42);assert.ok(second.estimate.byPlan.claude>0);
 fs.writeFileSync(join(root,'src/new.mjs'),'export const more=1;');
 assert.equal((await quickEstimate(options)).counting.files,43);
 // Somebody else is at it: this process holds the lock.
 fs.writeFileSync(join(mapHome('after',env),'quote.lock'),String(process.pid));
 assert.equal(countQuoteOnce(options),false);
});
test('the command answers "show --quick" without waiting and has the quote worked out beside it',async t=>{
 const {root,env}=project(t);
 const show=()=>JSON.parse(execFileSync(process.execPath,[CLI,'show','--quick','--project','after','--json'],{cwd:root,env,encoding:'utf8',timeout:15000}));
 assert.equal(show().counting.files,42);
 let seen;for(let i=0;i<40 && !seen?.estimate;i++){await new Promise(r=>setTimeout(r,250));seen=show();}
 assert.equal(seen.estimate.files,42);assert.equal(seen.counting,undefined);
});
test('the first count and the worked out one name the same files (#19072)',async t=>{
 const {root,env}=project(t,{'src/zero.mjs':'export const a="\0";','src/late.txt':'x'.repeat(9000)+'\0','notes.md':'# Notes','picture.png':'\0'}),options={root,env,project:'after',withAgent:'claude'};
 fs.symlinkSync('/etc/hostname',join(root,'src/outside.txt'));
 const first=(await quickEstimate(options)).counting.files;
 countQuoteOnce(options);
 assert.equal((await quickEstimate(options)).estimate.files,first);assert.equal(first,43);
});
test('with every plan nearly empty the answer says how much is left and when there is more (#19072)',async t=>{
 const {root,env}=project(t),soon=new Date(Date.now()+3600e3).toISOString(),later=new Date(Date.now()+86400e3).toISOString(),past=new Date(Date.now()-60e3).toISOString();
 const ask=(...providers)=>chooseNamer({settings:{namer:'auto'},capacity:{budgets:{providers}},availability:signedIn(...providers.map(p=>p.provider))});
 const two=(...windows)=>({windows});
 assert.deepEqual((await ask(row('claude',0,two({usedPct:96,resetsAt:soon},{usedPct:91.5,resetsAt:Date.parse(later)},{usedPct:20,resetsAt:null})),row('codex',100),row('kimi',0,{windows:[],kind:'quota',remainingPct:3,resetTime:soon}))).low,
  [{plan:'claude',left:4,at:later},{plan:'codex',left:0,at:null},{plan:'kimi',left:3,at:soon}]);
 // A reading from before the reset says nothing about now.
 assert.equal((await ask(row('claude',0,two({usedPct:97,resetsAt:past})))).why,'unknown');
 const enough=await ask(row('claude',97),row('codex',10));assert.equal(enough.agent,'codex');assert.equal(enough.low,undefined);
 const bin=join(root,'bin');fs.mkdirSync(bin);fs.writeFileSync(join(bin,'claude'),'#!/bin/sh\nexit 0\n',{mode:0o755});
 fs.mkdirSync(join(root,'.claude'));fs.writeFileSync(join(root,'.claude/.credentials.json'),JSON.stringify({claudeAiOauth:{accessToken:'x',refreshToken:'x',expiresAt:Date.now()+3600e3}}));
 for(const withAgent of ['auto','claude']){
  const got=await quickEstimate({root,env:{...env,PATH:bin},project:'after',withAgent,capacity:{budgets:{providers:[row('claude',97)]}}});
  assert.deepEqual((got.counting ?? got.estimate).low,[{plan:'claude',left:3,at:null}]);
 }
});
test('a run is "saving" until its map is saved and sent, also after it was cut there',async t=>{
 const {root,env}=project(t),phase=()=>statusInfo('after',{root,env}).progress.phase;
 await makeMap({root,env,project:'after',yes:true,withAgent:'claude',lastPhase:'saving',runCall:answer});
 assert.equal(phase(),'saving');endSaving('after',env);assert.equal(phase(),'finished');
 const file=join(mapHome('after',env),'naming-state.json');
 fs.writeFileSync(file,JSON.stringify({...JSON.parse(fs.readFileSync(file,'utf8')),phase:'saving'}));
 fs.writeFileSync(join(mapHome('after',env),'update.lock'),'99999999');
 const release=acquireLock('after',env);assert.ok(release);t.after(release);assert.equal(phase(),'finished');
});
