import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,dirname} from 'node:path';
import {execFileSync} from 'node:child_process';
import {scanProject} from '../../lib/project-map/scan.mjs';
import {groupFiles} from '../../lib/project-map/group.mjs';
import {makeMap,estimate,statusInfo} from '../../lib/project-map/engine.mjs';

export const FERRY_FILES={
 'index.html':'<!doctype html><h1>Ferry times</h1><button id="quote">See the fare</button><script type="module" src="./page.mjs"></script>',
 'page.mjs':'document.querySelector("#quote").addEventListener("click", async () => { const result=await fetch("/quote"); document.body.dataset.fare=(await result.json()).fare; });',
 'server.mjs':'import http from "node:http";\nimport {quote} from "./prices.mjs";\nhttp.createServer((req,res)=>{ if(req.url === "/quote" && req.method === "GET") res.end(JSON.stringify(quote())); }).listen(8080);',
 'prices.mjs':'import prices from "./data/prices.json" with {type:"json"};\nimport {nextSailing} from "./sailings.mjs";\nexport function quote(){return {fare:prices.adult,sailing:nextSailing()};}',
 'sailings.mjs':'import sailings from "./data/sailings.json" with {type:"json"};\nexport function nextSailing(){return sailings[0];}',
 'data/prices.json':'{"adult":12,"child":6,"currency":"EUR"}',
 'data/sailings.json':'["09:00","12:00","15:00"]',
 'data/ports.yaml':'from: Harbour\nto: Island\n',
 'data/seats.csv':'sailing,seats\n09:00,40\n',
 'data/schema.sql':'CREATE TABLE bookings (sailing TEXT, seats INTEGER);',
 'data/notice.txt':'Arrive ten minutes before departure.',
 'README.md':'# Island Ferry\nTravellers check ferry times and fares before planning a trip.\n',
};
function fixture(t){
 const dir=mkdtempSync(join(tmpdir(),'map-ferry-')),root=join(dir,'project'),bus=join(dir,'bus');
 mkdirSync(root);mkdirSync(bus);t.after(()=>rmSync(dir,{recursive:true,force:true}));
 for(const [file,text]of Object.entries(FERRY_FILES)){mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),text);}
 execFileSync('git',['init','-q'],{cwd:root});
 return {root,env:{...process.env,AGENT_BUS_DIR:bus},project:'ferry',yes:true};
}
const names={name:'Ferry information',short:'Helps travellers check ferry times and fares.',summary:'Travellers can check ferry times and fares before planning a trip.'};
const answer=prompt=>{const result={files:{},parts:{}};for(const[,kind,id]of prompt.matchAll(/^## (file|part): (.+)$/gm))result[kind==='file'?'files':'parts'][id]=names;return {ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?{projectSummary:{sentences:['Island Ferry shows ferry times and fares.','Travellers use it to plan a crossing.'],missing:null}}:prompt.startsWith('Find what')?{flows:[]}:result)};};

test('small map includes editable data, omits machine settings and reports skipped file count',t=>{
 const {root}=fixture(t);
 const skipped={'.trantor/project.json':'{}','.claude/settings.json':'{}','.codex/config.toml':'model="unused"','.github/workflows/check.yaml':'name: check','package-lock.json':'{}','dist/bundle.js':'export const generated=true;','data/huge.csv':'x'.repeat(2*1024*1024+1)};
 for(const[file,text]of Object.entries(skipped)){mkdirSync(dirname(join(root,file)),{recursive:true});writeFileSync(join(root,file),text);}
 const scan=scanProject(root);
 assert.deepEqual(scan.files.map(f=>f.path).sort(),Object.keys(FERRY_FILES).sort());
 assert.match(scan.problems.find(p=>p.code==='omitted')?.message||'',/^7 files were left out/);
 assert.ok(scan.files.find(f=>f.path==='data/prices.json').h);
});

test('small parts follow content and shared work remains separate from the server',async t=>{
 const options=fixture(t),groups=groupFiles(scanProject(options.root).files);
 const partOf=file=>groups.find(g=>g.files.some(f=>f.path===file));
 assert.equal(partOf('index.html').kind,'app');assert.equal(partOf('page.mjs').id,partOf('index.html').id);
 assert.equal(partOf('server.mjs').kind,'server');assert.equal(partOf('prices.mjs').kind,'library');assert.equal(partOf('data/prices.json').kind,'data');
 let flowPrompt;
 const made=await makeMap({...options,withAgent:'claude',runCall:prompt=>{if(prompt.startsWith('Find what'))flowPrompt=prompt;return answer(prompt);}});
 const shared=made.map.parts.find(p=>p.id===partOf('prices.mjs').id);
 assert.equal(shared.parent,null);assert.equal(shared.name,'Shared calculations and rules');
 assert.ok(made.map.links.some(l=>l.from===partOf('server.mjs').id&&l.to===shared.id));
 assert.ok(made.map.links.some(l=>l.from===shared.id&&l.to===partOf('data/prices.json').id));
 assert.ok(flowPrompt);for(const p of made.map.parts)assert.ok(flowPrompt.includes(JSON.stringify(p.name)));
});

test('quote, progress and final map count the same files through every phase',async t=>{
 const options=fixture(t),quote=estimate(scanProject(options.root),{root:options.root,agent:'claude'}),seen=[];
 const made=await makeMap({...options,withAgent:'claude',runCall:prompt=>{seen.push(statusInfo(options.project,options).progress);return answer(prompt);}});
 assert.equal(quote.files,12);assert.equal(made.map.stats.files,12);assert.equal(made.map.files.length,12);
 assert.ok(seen.length>=3);for(const p of seen){assert.equal(p.total,12);assert.ok(p.done<=12);}
 const final=statusInfo(options.project,options).progress;assert.equal(final.done,12);assert.equal(final.total,12);assert.equal(final.phase,'finished');
});

test('a quote never names an installed but signed-out plan, even with fresh remote quota',async t=>{
 const options=fixture(t),home=join(options.env.AGENT_BUS_DIR,'home'),bin=join(home,'bin');mkdirSync(bin,{recursive:true});
 for(const name of ['codex','claude','kimi'])writeFileSync(join(bin,name),'#!/bin/sh\nexit 1\n',{mode:0o755});
 const env={...options.env,HOME:home,PATH:bin,TRANTOR_NO_KEYCHAIN:'1'};
 const {estimateMap}=await import('../../lib/project-map/engine.mjs');
 const capacity={budgets:{providers:[{provider:'codex',ok:true,ageMs:1,windows:[{usedPct:10}]}]}};
 const quote=await estimateMap({...options,env,withAgent:'codex',capacity});
 assert.equal(quote.with,null);assert.deepEqual(quote.available,[]);assert.deepEqual(quote.signedIn,{claude:false,codex:false,kimi:false});assert.deepEqual(quote.possible.sort(),['claude','codex','kimi']);assert.match(quote.reason,/Sign in first/);
 mkdirSync(join(home,'.codex'));writeFileSync(join(home,'.codex/auth.json'),JSON.stringify({tokens:{access_token:'fixture-only'}}));
 const signed=await estimateMap({...options,env,withAgent:'codex',capacity});
 assert.equal(signed.with,'codex');assert.equal(signed.signedIn.codex,true);assert.ok(signed.byPlan.claude>0);assert.deepEqual(signed.available,['codex']);
 rmSync(join(home,'.codex/auth.json'));
 const {refreshEstimate}=await import('../../lib/project-map/engine.mjs');
 const refreshed=await refreshEstimate(signed,{env});assert.equal(refreshed.with,null);assert.equal(refreshed.signedIn.codex,false);assert.deepEqual(refreshed.byPlan,signed.byPlan);assert.equal(refreshed.files,12);
});
