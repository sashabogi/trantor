import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, statSync, symlinkSync, lstatSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { jsonEdit } from '../../lib/setup-check/files.mjs';
import { checkSetup, changeSetup, renderSetup } from '../../lib/setup-check/index.mjs';

const scratch = resolve(import.meta.dirname, '../../.agent-bus-out'); mkdirSync(scratch, { recursive: true });
function fixture(t, found = { claude: '2.1.357', codex: '1', herdr: null, node: '22', trantor: '1' }) {
 const home = mkdtempSync(join(scratch, 'setup-')); t.after(() => rmSync(home, {recursive:true,force:true}));
 const put = (p, s) => { const path=join(home,p); mkdirSync(resolve(path,'..'),{recursive:true}); writeFileSync(path,s,{mode:0o640}); return path; };
 const get = p => readFileSync(join(home,p),'utf8');
 const options = {home, platform:'darwin', found, wakeStatus:async()=>false};
 return {home,put,get,options};
}
const row = (report,id) => report.rows.find(r=>r.id===id);
test('first look is read-only apart from private facts; rows follow installed agents', async t => {
 const f=fixture(t); const raw='{ "theme" : "dark" }\n'; f.put('.claude/settings.json',raw);
 const report=await checkSetup(f.options); assert.deepEqual(report.changed,[]);
 assert.deepEqual(report.rows.filter(r=>r.group==='needed').map(r=>r.id),['plugin','wake','herdr']);
 assert.equal(row(report,'chats').state,'missing'); assert.equal(row(report,'handoff').value,'ask'); assert.equal(row(report,'wakeFree'),undefined);
 assert.equal(f.get('.claude/settings.json'),raw); assert.equal(statSync(join(f.home,'.agent-bus/setup-check.json')).mode&0o777,0o600);
 assert.ok(!f.get('.agent-bus/setup-check.json').includes('theme'));
 const codex=await checkSetup({...f.options,found:{...f.options.found,claude:null}});
 assert.ok(!row(codex,'chats')); assert.ok(row(codex,'codex')); assert.ok(!row(codex,'wake'));
 const none=await checkSetup({...f.options,found:{...f.options.found,claude:null,codex:null}});
 assert.deepEqual(none.rows.filter(r=>r.group==='agent').map(r=>r.id),['agent-claude','agent-codex']);
});
test('all five states and explicit personal settings are preserved',async t=>{
 const f=fixture(t); f.put('.claude/settings.json','{"cleanupPeriodDays":90,"crossSessionInbound":"refuse","enabledPlugins":{"trantor@trantor":false}}');
 f.put('.agent-bus/autonomy.json','{"projects":{"demo":{"harness":"bypass"}}}');
 let r=await checkSetup(f.options); assert.equal(row(r,'chats').state,'own'); assert.equal(row(r,'plugin').state,'own'); assert.equal(row(r,'wakeFree').state,'own');
 assert.equal((await changeSetup('fix','chats',f.options)).state,'own');
 f.put('.claude/settings.json','{bad'); r=await checkSetup(f.options); assert.equal(row(r,'chats').state,'failed');
 assert.equal((await changeSetup('allow','tools',f.options)).state,'failed'); assert.equal(f.get('.claude/settings.json'),'{bad');
 r=await checkSetup({...f.options,found:{...f.options.found,herdr:'1'},wakeStatus:async()=>{throw Error('unavailable');}});
 assert.equal(row(r,'herdr').state,'ok'); assert.equal(row(r,'wake').state,'unknown');
});
test('fix and undo preserve bytes, mode and symlink; later unrelated edits survive',async t=>{
 const f=fixture(t); const raw='{\n\t"theme" : "dark", "permissions": { "allow": ["Read"] }\n}\n';
 const target=f.put('settings-real.json',raw); mkdirSync(join(f.home,'.claude')); symlinkSync(target,join(f.home,'.claude/settings.json'));
 assert.equal((await changeSetup('fix','chats',f.options)).state,'ok');
 assert.ok(lstatSync(join(f.home,'.claude/settings.json')).isSymbolicLink()); assert.equal(statSync(target).mode&0o777,0o640);
 assert.equal((await changeSetup('undo','chats',f.options)).state,'missing'); assert.equal(readFileSync(target,'utf8'),raw);
 await changeSetup('allow','tools',f.options); const changed=readFileSync(target,'utf8');
 writeFileSync(target,changed.replace('"dark"','"light"').replace('["Read",','["Write", "Read",'));
 assert.equal((await changeSetup('undo','tools',f.options)).state,'missing');
 assert.deepEqual(JSON.parse(readFileSync(target,'utf8')).permissions.allow,['Write','Read']); assert.match(readFileSync(target,'utf8'),/"theme" : "light"/);
});
test('choices require allow; needed never grants choices; invalid handoff value changes nothing',async t=>{
 const f=fixture(t); assert.match((await changeSetup('fix','tools',f.options)).problem.text,/--allow tools/);
 assert.equal(existsSync(join(f.home,'.claude/settings.json')),false);
 assert.equal((await changeSetup('allow','chats',f.options)).state,'failed');
 const seen=[]; const r=await changeSetup('fix','needed',{...f.options,prepare:async id=>{seen.push(id);throw Error('fixture unavailable');}});
 assert.deepEqual(seen,['plugin','wake','herdr']); assert.equal(r.results.length,3); assert.ok(!seen.includes('tools'));
 assert.equal((await changeSetup('fix','handoff',{...f.options,value:'wrong'})).state,'failed');
 assert.equal(existsSync(join(f.home,'.agent-bus/autonomy.json')),false);
});
test('undo refuses edits to our value; snapshots attribute only known causes',async t=>{
 const f=fixture(t); await checkSetup(f.options); await changeSetup('fix','chats',f.options); await checkSetup(f.options);
 f.put('.claude/settings.json','{"cleanupPeriodDays":90}');
 let r=await checkSetup(f.options); assert.equal(r.changed.find(x=>x.id==='chats').by,'you');
 assert.equal((await changeSetup('undo','chats',f.options)).state,'own'); assert.equal(f.get('.claude/settings.json'),'{"cleanupPeriodDays":90}');
 f.put('.claude/settings.json','{"cleanupPeriodDays":60}');
 r=await checkSetup({...f.options,found:{...f.options.found,claude:'2.1.358'}}); assert.equal(r.changed.find(x=>x.id==='chats').by,'update');
});
test('Codex fix scopes its brief, preserves existing TOML/comments and reverses just our blocks',async t=>{
 const f=fixture(t); const toml='# personal\nmodel = "example"\n'; const md='My own rules.\n'; f.put('.codex/config.toml',toml); f.put('.codex/AGENTS.md',md);
 assert.equal((await changeSetup('fix','codex',f.options)).state,'ok');
 assert.match(f.get('.codex/AGENTS.md'),/only when the current project root contains \.trantor\/project.json/);
 assert.ok(f.get('.codex/config.toml').startsWith(toml));
 assert.equal((await changeSetup('undo','codex',f.options)).state,'missing');
 assert.equal(f.get('.codex/config.toml'),toml); assert.equal(f.get('.codex/AGENTS.md'),md);
});
test('failed writes expose a problem without claiming installed; text uses shared words',async t=>{
 const f=fixture(t); const r=await changeSetup('fix','plugin',{...f.options,prepare:async()=>{throw Error('download failed');}});
 assert.equal(r.state,'failed'); assert.match(r.problem.text,/download failed/);
 const text=renderSetup(await checkSetup(f.options)); assert.match(text,/Trantor’s add-on for Claude/); assert.match(text,/--allow tools/); assert.match(text,/--fix needed/);
});
test('nested choices leave no empty parents after undo with unrelated edits',async t=>{
 const f=fixture(t); f.put('.claude/settings.json','{"theme":"dark"}\n');
 await changeSetup('allow','tools',f.options);
 f.put('.claude/settings.json',f.get('.claude/settings.json').replace('dark','light'));
 await changeSetup('undo','tools',f.options); assert.equal(f.get('.claude/settings.json'),'{"theme":"light"}\n');
});
test('several handoff selections undo to the original bytes',async t=>{
 const f=fixture(t); const before='{ "defaults" : { "commit" : false } }\n'; f.put('.agent-bus/autonomy.json',before);
 assert.equal((await changeSetup('fix','handoff',{...f.options,value:'auto'})).state,'ok');
 assert.equal((await changeSetup('fix','handoff',{...f.options,value:'ask'})).state,'ok');
 await changeSetup('undo','handoff',f.options); assert.equal(f.get('.agent-bus/autonomy.json'),before);
});
test('needed installs are independently reversible and preserve existing plugin registry bytes',async t=>{
 const f=fixture(t); const before='{ "version" : 2, "plugins" : { "other@other": [] } }\n';
 f.put('.claude/plugins/installed_plugins.json',before); let active=false;
 const prepare=async(id,p)=>{
  if(id==='plugin') return [
   {path:join(f.home,'.claude/plugins/trantor/.claude-plugin/plugin.json'),kind:'file',value:'{"name":"trantor"}'},
   {path:p.pluginRegistry,kind:'json',keys:['version'],value:2},
   {path:p.pluginRegistry,kind:'json',keys:['plugins','trantor@trantor'],value:[{scope:'user',installPath:join(f.home,'.claude/plugins/trantor')}]},
   {path:p.settings,kind:'json',keys:['enabledPlugins','trantor@trantor'],value:true}];
  if(id==='wake') return [{path:p.wake,kind:'file',value:'fixture plist'}];
  f.options.found.herdr='1'; return [{path:p.herdr,kind:'file',mode:0o755,value:'fixture binary'}];
 };
 const options={...f.options,prepare,wakeStatus:async()=>active,serviceAction:async action=>{if(action==='start')active=true; if(action==='undo-wake')active=false; if(action==='undo-herdr')f.options.found.herdr=null;}};
 const results=await changeSetup('fix','needed',options); assert.deepEqual(results.results.map(r=>r.state),['ok','ok','ok']);
 for(const id of ['plugin','wake','herdr']) assert.equal((await changeSetup('undo',id,options)).state,'missing');
 assert.equal(f.get('.claude/plugins/installed_plugins.json'),before); assert.equal(existsSync(join(f.home,'.claude/settings.json')),false);
 assert.equal(existsSync(join(f.home,'.local/bin/herdr')),false);
});
test('fresh plugin registry supports multiple edits to one file and undo',async t=>{
 const f=fixture(t); const installPath=join(f.home,'plugin'); f.put('plugin/.claude-plugin/plugin.json','{}');
 const r=await changeSetup('fix','plugin',{...f.options,prepare:async(id,p)=>[
 {path:p.pluginRegistry,kind:'json',keys:['version'],value:2},
 {path:p.pluginRegistry,kind:'json',keys:['plugins','trantor@trantor'],value:[{scope:'user',installPath}]},
 {path:p.settings,kind:'json',keys:['enabledPlugins','trantor@trantor'],value:true}]});
 assert.equal(r.state,'ok',JSON.stringify(r)); assert.equal(JSON.parse(f.get('.claude/plugins/installed_plugins.json')).version,2);
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'missing'); assert.equal(existsSync(join(f.home,'.claude/plugins/installed_plugins.json')),false);
});
test('bad settings and dangling symlinks are never replaced; backups precede writes',async t=>{
 const f=fixture(t); mkdirSync(join(f.home,'.claude')); symlinkSync(join(f.home,'gone'),join(f.home,'.claude/settings.json'));
 assert.equal((await changeSetup('fix','chats',f.options)).state,'failed'); assert.ok(lstatSync(join(f.home,'.claude/settings.json')).isSymbolicLink());
 const f2=fixture(t); const original='{ "cleanupPeriodDays": 30 }'; f2.put('.claude/settings.json',original);
 // An explicit default is still a personal setting, so it is never silently replaced.
 assert.equal((await changeSetup('fix','chats',f2.options)).state,'own'); assert.equal(f2.get('.claude/settings.json'),original);
 const f3=fixture(t); f3.put('.claude/settings.json','{"theme":"dark"}'); await changeSetup('fix','chats',f3.options);
 const entry=JSON.parse(f3.get('.agent-bus/setup-writes.json')).chats.entries[0]; assert.equal(readFileSync(entry.backup,'utf8'),'{"theme":"dark"}'); assert.equal(statSync(entry.backup).mode&0o777,0o600);
});
test('service start failure retains undo without claiming working',async t=>{
 const f=fixture(t); const r=await changeSetup('fix','wake',{...f.options,prepare:async(id,p)=>[{path:p.wake,kind:'file',value:'fixture plist'}],serviceAction:async()=>{throw Error('service denied');}});
 assert.equal(r.state,'failed'); assert.match(r.problem.text,/service denied/);
 assert.equal(row(await checkSetup(f.options),'wake').undo,true);
 assert.equal((await changeSetup('undo','wake',{...f.options,serviceAction:async()=>{}})).state,'missing');
});
test('unknown snapshot causes have no attribution and contain no unexpected setting values',async t=>{
 const f=fixture(t); await checkSetup(f.options); f.put('.claude/settings.json','{"cleanupPeriodDays":45,"crossSessionInbound":"not-a-mode"}');
 const r=await checkSetup(f.options); assert.equal(r.changed.find(c=>c.id==='chats').by,undefined); assert.ok(!f.get('.agent-bus/setup-check.json').includes('not-a-mode'));
});
test('array-shaped settings parents and duplicate keys are not edited',async t=>{
 const f=fixture(t);for(const raw of ['{"permissions":[]}','{"permissions":{"allow":[]},"permissions":{"allow":[]}}']) {
  f.put('.claude/settings.json',raw);assert.equal((await changeSetup('allow','tools',f.options)).state,'failed');assert.equal(f.get('.claude/settings.json'),raw);
 }
});
test('our handoff choice remains ok on later looks; personal choice is not overwritten',async t=>{
 const f=fixture(t);await changeSetup('fix','handoff',{...f.options,value:'auto'});assert.equal(row(await checkSetup(f.options),'handoff').state,'ok');
 const other=fixture(t);other.put('.agent-bus/autonomy.json','{"defaults":{"baton":"auto"}}');assert.equal((await changeSetup('fix','handoff',{...other.options,value:'ask'})).state,'own');assert.equal(JSON.parse(other.get('.agent-bus/autonomy.json')).defaults.baton,'auto');
});
test('invalid TOML and invalid owned setting types stop fixes before any write',async t=>{
 const f=fixture(t);f.put('.codex/config.toml','[bad');assert.equal((await changeSetup('fix','codex',f.options)).state,'failed');assert.equal(f.get('.codex/config.toml'),'[bad');assert.equal(existsSync(join(f.home,'.codex/AGENTS.md')),false);
 for(const raw of ['{"cleanupPeriodDays":"365"}','{"cleanupPeriodDays":0}']) {f.put('.claude/settings.json',raw);assert.equal((await changeSetup('fix','chats',f.options)).state,'failed');assert.equal(f.get('.claude/settings.json'),raw);}
});
test('undo rechecks file contents after stopping a service',async t=>{
 const f=fixture(t);await changeSetup('fix','wake',{...f.options,prepare:async(id,p)=>[{path:p.wake,kind:'file',value:'fixture plist'}],serviceAction:async()=>{}});
 const r=await changeSetup('undo','wake',{...f.options,serviceAction:async()=>f.put('Library/LaunchAgents/com.trantor.wake-nudge.plist','personal edit')});
 assert.equal(r.state,'failed');assert.match(r.problem.text,/changed during undo/);assert.equal(f.get('Library/LaunchAgents/com.trantor.wake-nudge.plist'),'personal edit');
});

test('parser edits retain unrelated bytes and remove the final array element completely',()=>{
 for(const text of ['{ "keep" : "\\u0061", "items": [ "one", "two"] }\r\n','{ "keep" : "\\u0061", "items": [ 1, 2] }\r\n']) {
  const result=jsonEdit(text,['items',1],undefined);
  assert.deepEqual(JSON.parse(result).items,[JSON.parse(text).items[0]]);
  assert.equal(result,text.replace(/, ("two"|2)/,''));
 }
 assert.throws(()=>jsonEdit('{"a":1,"\\u0061":2}',['a'],3),/Duplicate/);
});

test('new settings match one-space indentation without reformatting neighbouring lines',()=>{
 const original='{\n "theme" : "dark",\n "keep" : [ 1,  2 ]\n}\n';
 const result=jsonEdit(original,['cleanupPeriodDays'],365);
 assert.equal(result,'{\n "theme" : "dark",\n "keep" : [ 1,  2 ],\n "cleanupPeriodDays": 365\n}\n');
 assert.throws(()=>jsonEdit('{\n "theme": "dark",\n}',['cleanupPeriodDays'],365));
});
