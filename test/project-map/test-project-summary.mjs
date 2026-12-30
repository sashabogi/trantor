import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync,symlinkSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {nameProject,parseNamingAnswer} from '../../lib/project-map/name.mjs';
import {projectContext,projectSummaryPrompt,validateProjectSummary} from '../../lib/project-map/project-summary.mjs';
import {makeMap} from '../../lib/project-map/engine.mjs';
const description={name:'Shopping lists',short:'Keeps the items you plan to buy.',summary:'People can save and share shopping lists.'};
const summary={projectSummary:{sentences:['Basket keeps shared shopping lists.','Households use it to plan what to buy.'],missing:null}};
function fixture(t) {
  const root=mkdtempSync(join(tmpdir(),'map-summary-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  mkdirSync(join(root,'shop'));
  writeFileSync(join(root,'shop/list.mjs'),'export const list = [];');
  writeFileSync(join(root,'README.md'),'# Basket\n\nShared lists for households.\n');
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'basket',description:'A household shopping list.'}));
  return {root,project:'basket',agent:'codex',stateFile:join(root,'cache.json'),groups:[{id:'shop',files:[{path:'shop/list.mjs',h:'v1'}]}]};
}
const answer=prompt=>({ok:true,stdout:JSON.stringify(prompt.startsWith('Describe this product')?summary:{files:{'shop/list.mjs':description},parts:{shop:description}})});
test('project summary uses parts and README and allowed package identity only, replaces a generic old summary, and caches unchanged evidence',async t=>{
  const options=fixture(t),prompts=[];
  const first=await nameProject({...options,previous:{summary:'A map of the supplied source.'},runCall:p=>{prompts.push(p);return answer(p);}});
  assert.equal(first.summary,summary.projectSummary.sentences.join(' '));
  const prompt=prompts.find(p=>p.startsWith('Describe this product'));
  for(const text of ['People can save and share','Shared lists for households']) assert.ok(prompt.includes(text));
  assert.match(prompt,/A household shopping list/);
  await nameProject({...options,runCall:()=>assert.fail('unchanged evidence must use cache')});
  writeFileSync(join(options.root,'README.md'),'# Basket\n\nLists for small shops.\n');
  let calls=0;
  await nameProject({...options,runCall:p=>{calls++;assert.match(p,/Lists for small shops/);return answer(p);}});
  assert.equal(calls,1,'only the project summary is refreshed');
});
test('unknown audience and malformed answers show the project description and explain missing knowledge',async t=>{
  const options=fixture(t);
  const result=await nameProject({...options,runCall:p=>p.startsWith('Describe this product')?{ok:true,stdout:JSON.stringify({projectSummary:{sentences:[],missing:'The intended users are not documented.'}})}:answer(p)});
  assert.equal(result.summary,'A household shopping list.');
  assert.ok(result.missing.some(m=>m.why.includes('product and its users')));
  assert.equal(validateProjectSummary({projectSummary:{sentences:['Only one.'],missing:null}}),null);
  assert.equal(validateProjectSummary({projectSummary:{sentences:['A map of the supplied source.','People read it.'],missing:null}}),null);
});
test('agent-free maps show their own description and retain only summaries with matching evidence',async t=>{
  const options=fixture(t);
  const first=await nameProject({...options,runCall:answer});
  const previous={summary:first.summary,parts:[{id:'shop',...description}],files:[{path:'shop/list.mjs',part:'shop',...description}]};
  const kept=await nameProject({...options,agent:null,previous,previousHashes:{'shop/list.mjs':'v1'},runCall:()=>assert.fail()});
  assert.equal(kept.summary,first.summary);
  writeFileSync(join(options.root,'package.json'),JSON.stringify({description:'Changed project description.'}));
  const result=await nameProject({...options,agent:null,previous,runCall:()=>assert.fail()});
  assert.equal(result.summary,'Changed project description.');
  assert.ok(result.missing.some(m=>/product and its users/.test(m.why)));
});
test('summary input is bounded, masked, and never follows project descriptions outside the root',t=>{
  const {root}=fixture(t);
  writeFileSync(join(root,'README.md'),'# Basket\n\naccessToken="fictional-login-value-12345"\n'+ 'x'.repeat(40000));
  const context=projectContext(root);
  assert.ok(context.readme.length<=6000);
  assert.doesNotMatch(context.readme,/fictional-login-value/);
  assert.ok(projectSummaryPrompt({project:'basket',context,parts:Object.fromEntries(Array.from({length:200},(_,i)=>[i,description]))}).length<25000);
  rmSync(join(root,'README.md'));symlinkSync('/etc/passwd',join(root,'README.md'));
  assert.equal(projectContext(root).readme,'');
});
test('the engine stores the grounded summary and Claude/Codex/Kimi envelopes preserve it',async t=>{
  const options=fixture(t);
  const env={...process.env,AGENT_BUS_DIR:join(options.root,'bus')};
  const result=await makeMap({...options,withAgent:'codex',yes:true,env,runCall:answer});
  assert.equal(result.map.summary,summary.projectSummary.sentences.join(' '));
  for(const envelope of [{result:JSON.stringify(summary)},{type:'item.completed',item:{type:'agent_message',text:JSON.stringify(summary)}},{role:'assistant',content:JSON.stringify(summary)}]) assert.deepEqual(parseNamingAnswer(JSON.stringify(envelope)),summary);
});
