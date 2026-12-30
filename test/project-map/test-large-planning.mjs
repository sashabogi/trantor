import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {execFileSync} from 'node:child_process';
import {scanProject} from '../../lib/project-map/scan.mjs';
import {estimate,makeMap,statusInfo} from '../../lib/project-map/engine.mjs';
const description={name:'Project work',short:'Does the supplied work.',summary:'Provides the work described in the supplied source.'};
function fixture(t){const root=fs.mkdtempSync(join(tmpdir(),'map-large-'));t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;}
function answer(prompt){const v={files:{},parts:{}};for(const[,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))v[kind==='file'?'files':'parts'][id]=description;return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:[],missing:'Users unknown.'}}:prompt.startsWith('Find what')?{flows:[]}:v)};}
test('generated graft notes are excluded by their content with and without git; a user graft folder stays',t=>{
 const root=fixture(t);fs.mkdirSync(join(root,'graft'));fs.writeFileSync(join(root,'main.mjs'),'export const value=1;');
 fs.writeFileSync(join(root,'graft/INDEX.md'),'# My garden graft notes');fs.writeFileSync(join(root,'graft/tree.md'),'A note about trees.');
 assert.ok(scanProject(root).files.some(f=>f.path==='graft/tree.md'));
 const header='# graft — repo map\n\nSmall markdown nodes summarising this repo.\ngraft_file_api\n';fs.writeFileSync(join(root,'graft/INDEX.md'),header);
 const oldPath=process.env.PATH;process.env.PATH='';try{assert.deepEqual(scanProject(root).files.map(f=>f.path),['main.mjs']);}finally{process.env.PATH=oldPath;}
 execFileSync('git',['init','-q'],{cwd:root});assert.deepEqual(scanProject(root).files.map(f=>f.path),['main.mjs']);
});
test('large quotes and runs describe a priority subset within 400000 tokens, then update only changes',async t=>{
 const root=fixture(t),bus=join(root,'.bus');execFileSync('git',['init','-q'],{cwd:root});
 for(let i=0;i<350;i++)fs.writeFileSync(join(root,`worker${i}.mjs`),'// Supplies repeated work.\n'+'export const value=1;\n'.repeat(220));
 fs.writeFileSync(join(root,'main.mjs'),'export function start(){return true;}');
 const scan=scanProject(root),quote=estimate(scan,{root,agent:'codex'});assert.ok(quote.tokens<=400000);assert.ok(quote.describes<quote.files);assert.equal(quote.files,351);
 const prompts=[],progress=[],env={...process.env,AGENT_BUS_DIR:bus};
 const made=await makeMap({root,project:'large',env,yes:true,withAgent:'codex',runCall:p=>{prompts.push(p);progress.push(statusInfo('large',{root,env}).progress);return answer(p);}});
 assert.equal(progress.find(p=>p.phase==='parts').total,made.estimate.describes);assert.equal(progress.find(p=>p.phase==='parts').done,made.estimate.describes);
 assert.equal(made.map.files.length,351);assert.equal(made.map.files.filter(f=>f.summary).length,made.estimate.describes);assert.ok(made.map.parts.every(p=>p.summary));assert.ok(prompts[0].includes('## file: main.mjs'));assert.ok(prompts.every(p=>p.length<=40000));assert.ok(made.map.missing.some(m=>/less used files have no description yet/.test(m.why)));
 const deferred=made.map.files.find(f=>!f.summary);prompts.length=0;
 await makeMap({root,project:'large',env,yes:true,withAgent:'codex',runCall:p=>{prompts.push(p);return answer(p);}});assert.ok(prompts.every(p=>!p.includes('## file:')),'unchanged deferred files stay deferred');
 fs.writeFileSync(join(root,deferred.path),'export function changed(){return true;}');prompts.length=0;
 const update=await makeMap({root,project:'large',env,yes:true,withAgent:'codex',runCall:p=>{prompts.push(p);return answer(p);}});
 assert.deepEqual(prompts.flatMap(p=>[...p.matchAll(/^## file: (.+)$/gm)].map(m=>m[1])),[deferred.path]);assert.ok(update.map.files.find(f=>f.path===deferred.path).summary);
});

test('file priority favours entry points, then routes, incoming use and recent changes',async()=>{
 const {filePriority}=await import('../../lib/project-map/naming-budget.mjs');
 const files=[{path:'test/main.mjs',routes:[{path:'/test'}]},{path:'src/widget.test.mjs'},{path:'old.mjs'},{path:'recent.mjs'},{path:'used.mjs'},{path:'handler.mjs',routes:[{path:'/items'}]},{path:'main.mjs',imports:[{resolved:'used.mjs'}]}];
 assert.deepEqual(filePriority([{id:'root',files}],['recent.mjs']),['main.mjs','handler.mjs','used.mjs','recent.mjs','old.mjs','test/main.mjs','src/widget.test.mjs']);
});

test('planning keeps multiline imports and re-exports as links without the symbol catalogue',t=>{
 const root=fixture(t);execFileSync('git',['init','-q'],{cwd:root});
 fs.writeFileSync(join(root,'main.mjs'),'import {\n first,\n second\n} from "./shared.mjs";\nexport {\n third\n} from "./other.mjs";\n');
 fs.writeFileSync(join(root,'shared.mjs'),'export const first=1,second=2;');fs.writeFileSync(join(root,'other.mjs'),'export const third=3;');
 fs.appendFileSync(join(root,'main.mjs'),`// import './fake.mjs';\n/* import './fake.mjs'; */\nconst example="import './fake.mjs';";\n`);
 const file=scanProject(root,{details:false}).files.find(f=>f.path==='main.mjs');assert.deepEqual(file.imports.map(i=>i.resolved),['shared.mjs','other.mjs']);
});


test('bounded part evidence spans source folders, includes file texts and changes with every member',async()=>{
 const {compactParts}=await import('../../lib/project-map/naming-budget.mjs');
 const files=[{path:'ios/assets/a.json',h:'a',category:'data'},{path:'ios/assets/b.json',h:'b',category:'data'}];
 for(const folder of ['chat','activity','widget'])for(let n=0;n<6;n++)files.push({path:`ios/${folder}/screen${n}.swift`,h:`${folder}${n}`,category:'code'});
 const items=files.map(f=>({id:f.path,code:[f.category==='data'?'File structure: object':`1: import Foundation\n2: // Shows ${f.path.split('/')[1]} to the person using the phone app.\n3: struct Screen {}`]}));
 const paths=files.map(f=>f.path),texts={[paths.at(-1)]:{summary:'Shows the current job on the home screen.'}};
 const part=compactParts([{id:'ios',files}],items,paths,texts)[0],prompt=part.code.join('\n');
 for(const folder of ['chat','activity','widget'])assert.match(prompt,new RegExp(`Shows ${folder}`));
 assert.match(prompt,/Shows the current job on the home screen/);assert.doesNotMatch(prompt,/import Foundation/);assert.ok(prompt.length<=4000);
 const changed=structuredClone(files);changed.at(-1).h='changed';assert.notEqual(part.h,compactParts([{id:'ios',files:changed}],items,paths,texts)[0].h);
});


test('a changed member refreshes its part even when the file description stays the same',async t=>{
 const root=fixture(t),env={...process.env,AGENT_BUS_DIR:join(root,'.bus')};execFileSync('git',['init','-q'],{cwd:root});
 fs.writeFileSync(join(root,'main.mjs'),'export const value=1;');
 await makeMap({root,project:'changed',env,yes:true,withAgent:'claude',runCall:answer});
 fs.writeFileSync(join(root,'main.mjs'),'export const value=2;');
 const prompts=[];await makeMap({root,project:'changed',env,yes:true,withAgent:'claude',runCall:p=>{prompts.push(p);return answer(p);}});
 assert.ok(prompts.some(p=>p.includes('## part:')));
});


test('a data-only part receives safe structure instead of empty folder counts',async()=>{
 const {compactParts}=await import('../../lib/project-map/naming-budget.mjs');
 const files=[{path:'configs/settings.json',category:'config',h:'settings'}],items=[{id:files[0].path,code:['File structure: {"fields":{"enabled":"boolean"},"unnamedEntries":2}']}];
 const text=compactParts([{id:'configs',files}],items,[files[0].path])[0].code.join('\n');
 assert.match(text,/enabled/);assert.match(text,/boolean/);assert.match(text,/structure/);
});


test('parts with no opening comment use a test declaration as behavioral evidence',async()=>{
 const {compactParts}=await import('../../lib/project-map/naming-budget.mjs');
 const files=[{path:'test/attribution/record.mjs',category:'code',h:'record'}],items=[{id:files[0].path,code:["1: import test from 'node:test';\n2: test('records who changed a card',()=>{});"]}];
 assert.match(compactParts([{id:'test/attribution',files}],items,[files[0].path])[0].code.join('\n'),/records who changed a card/);
});
