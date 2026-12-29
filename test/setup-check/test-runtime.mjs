import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, symlinkSync, cpSync, unlinkSync, readlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join, resolve, dirname } from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { prepareInstall, serviceAction, command } from '../../lib/setup-check/runtime.mjs';
import { checkSetup, changeSetup } from '../../lib/setup-check/index.mjs';
const root=resolve(import.meta.dirname,'../..'); const scratch=join(root,'.agent-bus-out');mkdirSync(scratch,{recursive:true});
function fixture(t) {
 const home=mkdtempSync(join(scratch,'setup-runtime-'));t.after(()=>rmSync(home,{recursive:true,force:true}));
 return {home,bus:join(home,'.agent-bus'),herdr:join(home,'.local/bin/herdr'),wake:join(home,'Library/LaunchAgents/com.trantor.wake-nudge.plist'),platform:'darwin',arch:'arm64'};
}
test('herdr downloads verify manifest checksum before writing a file',async t=>{
 const f=fixture(t);const bytes=Buffer.from('fixture binary');const checksum=createHash('sha256').update(bytes).digest('hex');
 const download=async(url,o)=>o?.binary ? bytes : {assets:{'macos-aarch64':'https://example.invalid/herdr'},sha256:{'macos-aarch64':checksum}};
 const plan=await prepareInstall('herdr',{...f,download}); assert.equal(plan.length,1);assert.equal(plan[0].mode,0o755);assert.deepEqual(plan[0].value,bytes);assert.equal(existsSync(f.herdr),false);
 await assert.rejects(prepareInstall('herdr',{...f,download:async(url,o)=>o?.binary ? Buffer.from('wrong') : download(url,o)}),/checksum/);
});
test('removing herdr refuses running chats and unknown service output',async t=>{
 const f=fixture(t);const calls=[];
 await assert.rejects(serviceAction('undo-herdr',{...f,command:async(bin,args)=>{calls.push([bin,args]);return JSON.stringify({result:{agents:[{id:'busy'}]}});}}),/Running chats/);
 assert.equal(calls.length,1);assert.deepEqual(calls[0][1],['agent','list']);
 await assert.rejects(serviceAction('undo-herdr',{...f,command:async()=>'{}'}),/Nothing was removed/);
 await serviceAction('undo-herdr',{...f,command:async()=>'{"result":{"agents":[]}}'});
});
test('CLI scans an isolated home in under five seconds and never invokes an install',t=>{
 const f=fixture(t); const bin=join(f.home,'bin');mkdirSync(bin);const calls=join(f.home,'calls');
 for(const name of ['claude','codex','herdr'])writeFileSync(join(bin,name),`#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\n[ "$1" = --version ] || exit 5\nprintf '2.1.357\\n'\n`,{mode:0o755});
 const env={HOME:f.home,PATH:bin+':/usr/bin:/bin',AGENT_BUS_DIR:f.bus,TRANTOR_NO_KEYCHAIN:'1'};
 const run=args=>spawnSync(process.execPath,[join(root,'bin/doctor.mjs'),...args],{cwd:f.home,env,encoding:'utf8',timeout:5000});
 const start=Date.now();const r=run(['--setup','--json']);assert.ok(Date.now()-start<5000);assert.equal(r.status,1,r.stderr); const data=JSON.parse(r.stdout);assert.equal(data.version,1);assert.ok(data.rows.some(r=>r.id==='plugin'));
 assert.ok(readFileSync(calls,'utf8').trim().split('\n').every(line=>line==='--version'));
 const fix=run(['--fix','chats','--json']);assert.equal(fix.status,0,fix.stderr);assert.equal(JSON.parse(fix.stdout).state,'ok');
 const undo=run(['--undo','chats','--json']);assert.equal(undo.status,0,undo.stderr);assert.equal(JSON.parse(undo.stdout).state,'missing');
 assert.equal(existsSync(join(f.home,'.claude/settings.json')),false);
 const choice=run(['--fix','tools','--json']);assert.equal(choice.status,1);assert.match(JSON.parse(choice.stdout).problem.text,/--allow tools/);
});
test('real Claude plugin commands install directly in an isolated target home and undo preserves personal values', {skip:!process.env.SETUP_CLAUDE_PROOF,timeout:120000},async t=>{
 const f=fixture(t);const source=join(f.home,'market.git');mkdirSync(join(source,'.claude-plugin'),{recursive:true});mkdirSync(join(source,'plugin/.claude-plugin'),{recursive:true});
 writeFileSync(join(source,'.claude-plugin/marketplace.json'),JSON.stringify({name:'trantor',owner:{name:'Fixture'},plugins:[{name:'trantor',source:'./plugin'}]}));
 writeFileSync(join(source,'plugin/.claude-plugin/plugin.json'),JSON.stringify({name:'trantor',version:'1.0.0'}));
 mkdirSync(join(source,'plugin/shared'));writeFileSync(join(source,'plugin/shared/note'),'fixture');symlinkSync('shared',join(source,'plugin/linked'));
 const env={HOME:f.home,PATH:'/usr/bin:/bin'};
 for(const args of [['init'],['add','.'],['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','-m','fixture']]) {
  const r=spawnSync('git',args,{cwd:source,env,encoding:'utf8',timeout:5000});assert.equal(r.status,0,r.stderr);
 }
 mkdirSync(join(f.home,'.claude'));const original='{ "theme" : "dark" }\n';writeFileSync(join(f.home,'.claude/settings.json'),original);
 const options={...f,found:{claude:'2.1.357',codex:null,herdr:'1',node:'22',trantor:'1'},wakeStatus:async()=>false,command:async(bin,args,opts)=>{
  assert.equal(opts.home,f.home);
  args=args.map(a=>a==='sashabogi/trantor' ? source : a);
  const result=spawnSync('/usr/local/bin/claude',args,{env:{HOME:opts.home,PATH:'/usr/local/bin:/usr/bin:/bin',...opts.env},cwd:opts.home,encoding:'utf8',timeout:20000});
  assert.equal(result.status,0,result.stderr+'\n'+result.stdout);return result.stdout;
 }};
 const result=await changeSetup('fix','plugin',options);assert.equal(result.state,'ok',JSON.stringify(result));
 const registry=JSON.parse(readFileSync(join(f.home,'.claude/plugins/installed_plugins.json'),'utf8'));assert.ok(registry.plugins['trantor@trantor'][0].installPath.startsWith(join(f.home,'.claude/plugins')));
 assert.equal(readFileSync(join(registry.plugins['trantor@trantor'][0].installPath,'linked/note'),'utf8'),'fixture');
 assert.equal((await changeSetup('undo','plugin',options)).state,'missing');assert.equal(JSON.parse(readFileSync(join(f.home,'.claude/settings.json'),'utf8')).theme,'dark');
 assert.equal((await checkSetup(options)).rows.find(r=>r.id==='plugin').undo,false);
});
function npmFixture(t,id) {
 const f=fixture(t);const agent=id.slice(6);const pkg=agent==='claude' ? '@anthropic-ai/claude-code' : '@openai/codex';
 const found={claude:null,codex:null,node:'22',trantor:'1',herdr:'1'};const calls=[];let installed=false,version='1.2.3';
 const modules=join(f.home,'.local/lib/node_modules'),packageDir=join(modules,pkg),launcher=join(f.home,'.local/bin',agent);
 const options={...f,found,command:async(bin,args,opts)=>{
  assert.equal(bin,'npm');assert.equal(opts.home,f.home);calls.push(args);
  if(args[0]==='root')return modules;
  if(args[0]==='list')return JSON.stringify({dependencies:installed ? {[pkg]:{version}} : {}});
  assert.ok(args.includes('-g'));assert.equal(args[args.indexOf('--prefix')+1],join(f.home,'.local'));
  const receipt=JSON.parse(readFileSync(join(f.bus,'setup-writes.json'),'utf8'))[id];assert.equal(receipt.native.kind,'npm');
  if(args[0]==='install') {
   mkdirSync(join(packageDir,'bin'),{recursive:true});mkdirSync(dirname(launcher),{recursive:true});
   writeFileSync(join(packageDir,'package.json'),JSON.stringify({name:pkg,version,bin:{[agent]:'bin/cli.js'}}));
   writeFileSync(join(packageDir,'bin/cli.js'),'// fixture');symlinkSync(join(packageDir,'bin/cli.js'),launcher);
  } else {unlinkSync(launcher);rmSync(packageDir,{recursive:true});}
  installed=args[0]==='install';found[agent]=installed ? version : null;return '';
 }};
 return {...f,options,pkg,calls,launcher,packageDir,update:()=>{version='2.0.0';found[agent]=version;const file=join(packageDir,'package.json');const data=JSON.parse(readFileSync(file,'utf8'));data.version=version;writeFileSync(file,JSON.stringify(data));},removePackage:()=>{installed=false;rmSync(packageDir,{recursive:true});}};
}
test('agent installs use official npm commands and undo survives version updates for both agents',async t=>{
 for(const id of ['agent-claude','agent-codex']) {
  const f=npmFixture(t,id);
  assert.equal((await changeSetup('fix',id,f.options)).state,'ok');
  f.update();
  if(id==='agent-claude') {
   const ledger=join(f.bus,'setup-writes.json');const data=JSON.parse(readFileSync(ledger,'utf8'));
   delete data[id].native.packagePath;writeFileSync(ledger,JSON.stringify(data)); // Receipt from before the ownership-path field.
  }
  assert.equal((await changeSetup('undo',id,f.options)).state,'missing');
  assert.ok(f.calls.some(a=>a[0]==='install' && a.includes(f.pkg+'@latest')));
  assert.ok(f.calls.some(a=>a[0]==='uninstall' && a.includes(f.pkg)));
  assert.equal(existsSync(join(f.home,'.local/share/trantor/setup')),false);
 }
});
test('npm undo leaves a launcher replaced by a native installer alone',async t=>{
 for(const id of ['agent-claude','agent-codex']) {
  const f=npmFixture(t,id);await changeSetup('fix',id,f.options);
  const target=join(f.home,'native-agent');writeFileSync(target,'native installation');unlinkSync(f.launcher);symlinkSync(target,f.launcher);
  const result=await changeSetup('undo',id,f.options);
  assert.equal(result.state,'own');assert.match(result.problem.text,/launcher|link/);
  assert.equal(readlinkSync(f.launcher),target);assert.equal(readFileSync(target,'utf8'),'native installation');
  assert.equal(f.calls.some(a=>a[0]==='uninstall'),false);
 }
});
test('npm undo refuses when the recorded package has gone from its prefix',async t=>{
 const f=npmFixture(t,'agent-codex');await changeSetup('fix','agent-codex',f.options);f.removePackage();
 const result=await changeSetup('undo','agent-codex',f.options);assert.equal(result.state,'own');
 assert.equal(f.calls.some(a=>a[0]==='uninstall'),false);
 assert.equal(JSON.parse(readFileSync(join(f.bus,'setup-writes.json'),'utf8'))['agent-codex'].native.package,f.pkg);
});
function nativeFixture(t,{marketplace=false,failInstall=false}={}) {
 const f=fixture(t);const settings=join(f.home,'.claude/settings.json');mkdirSync(join(f.home,'.claude'));writeFileSync(settings,'{ "theme" : "dark" }\n');
 const before=readFileSync(settings,'utf8');const calls=[];let market=marketplace,installed=false,version='1.0.0',scope='user',others=[];
 const options={...f,found:{claude:'2.1.357',codex:null,node:'22',trantor:'1',herdr:'1'},wakeStatus:async()=>false,command:async(bin,args,opts)=>{
  assert.equal(opts.home,f.home);assert.equal(opts.env.CLAUDE_CONFIG_DIR,join(f.home,'.claude'));calls.push(args);
  if(args[1]==='marketplace' && args[2]==='list')return JSON.stringify(market ? [{name:'trantor'}] : []);
  if(args[1]==='list')return JSON.stringify([...(installed ? [{id:'trantor@trantor',scope,version,enabled:JSON.parse(readFileSync(settings,'utf8')).enabledPlugins?.['trantor@trantor']===true}] : []),...others]);
  const receipt=JSON.parse(readFileSync(join(f.bus,'setup-writes.json'),'utf8')).plugin;
  assert.equal(readFileSync(receipt.native.backup,'utf8'),before);
  if(args[1]==='marketplace') {market=args[2]==='add';return '';}
  if(args[1]==='install' && failInstall)throw Error('fixture install failed');
  installed=args[1]==='install';
  const data=JSON.parse(readFileSync(settings,'utf8'));data.enabledPlugins ||= {};
  if(installed)data.enabledPlugins['trantor@trantor']=true;else delete data.enabledPlugins['trantor@trantor'];
  writeFileSync(settings,JSON.stringify(data,null,2));
  const path=join(f.home,'.claude/plugins/fixture');mkdirSync(join(path,'.claude-plugin'),{recursive:true});writeFileSync(join(path,'.claude-plugin/plugin.json'),'{}');
  writeFileSync(join(f.home,'.claude/plugins/installed_plugins.json'),JSON.stringify({plugins:installed ? {'trantor@trantor':[{scope:'user',installPath:path}]} : {}}));return '';
 }};
 return {...f,options,calls,settings,setVersion:v=>{version=v;},setScope:v=>{scope=v;},removePlugin:()=>{installed=false;},addOther:()=>{others.push({id:'other@trantor',scope:'user',enabled:true});},hasMarket:()=>market};
}
test('native plugin commands journal and back up before mutation, preserve personal edits on undo',async t=>{
 const f=nativeFixture(t);assert.equal((await changeSetup('fix','plugin',f.options)).state,'ok');
 assert.ok(f.calls.some(a=>a.join(' ')==='plugin marketplace add sashabogi/trantor'));
 assert.ok(f.calls.some(a=>a.join(' ')==='plugin install trantor@trantor --scope user'));
 const data=JSON.parse(readFileSync(f.settings,'utf8'));data.theme='light';writeFileSync(f.settings,JSON.stringify(data));
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'missing');
 assert.equal(JSON.parse(readFileSync(f.settings,'utf8')).theme,'light');assert.equal(f.hasMarket(),false);
 assert.ok(f.calls.some(a=>a.join(' ')==='plugin uninstall trantor@trantor --scope user'));
});
test('native plugin undo keeps an existing marketplace and accepts a version update',async t=>{
 const f=nativeFixture(t,{marketplace:true});await changeSetup('fix','plugin',f.options);
 f.setVersion('2.0.0');const result=await changeSetup('undo','plugin',f.options);assert.equal(result.state,'missing');
 assert.equal(f.calls.some(a=>a[1]==='uninstall'),true);assert.equal(f.hasMarket(),true);
 assert.equal(f.calls.some(a=>a[1]==='marketplace' && a[2]==='remove'),false);
});
test('native plugin undo refuses a personal disable, removal, scope move or shared marketplace',async t=>{
 for(const change of ['disabled','gone','scope','shared']) {
  const f=nativeFixture(t);await changeSetup('fix','plugin',f.options);
  if(change==='disabled') {f.setVersion('2.0.0');const data=JSON.parse(readFileSync(f.settings,'utf8'));data.enabledPlugins['trantor@trantor']=false;writeFileSync(f.settings,JSON.stringify(data));}
  if(change==='gone')f.removePlugin();
  if(change==='scope')f.setScope('project');
  if(change==='shared')f.addOther();
  const before=readFileSync(f.settings,'utf8');const result=await changeSetup('undo','plugin',f.options);
  assert.equal(result.state,'own',change);assert.equal(readFileSync(f.settings,'utf8'),before);
  assert.equal(f.calls.some(a=>a[1]==='uninstall'),false,change);
  assert.equal(f.calls.some(a=>a[1]==='marketplace' && a[2]==='remove'),false,change);
 }
});
test('a failed native plugin install retains undo for only the marketplace we added',async t=>{
 const f=nativeFixture(t,{failInstall:true});assert.equal((await changeSetup('fix','plugin',f.options)).state,'failed');
 assert.equal((await checkSetup(f.options)).rows.find(r=>r.id==='plugin').undo,true);
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'missing');assert.equal(f.hasMarket(),false);
 assert.equal(f.calls.some(a=>a[1]==='uninstall'),false);
});
test('wake installer and service adapter use only injected enrollment and launchctl',async t=>{
 const f=fixture(t);let enrolled=0;const calls=[];
 const plan=await prepareInstall('wake',{...f,hub:'http://127.0.0.1:1',enrollWake:async()=>{enrolled++;}});
 assert.equal(enrolled,1);assert.equal(plan.length,3);assert.match(plan[0].value,/wake-nudge/);assert.equal(existsSync(f.wake),false);
 await serviceAction('start',{...f,command:async(bin,args)=>{calls.push(args);if(args[0]==='print')throw Error('not loaded');return '';}});
 assert.deepEqual(calls.map(a=>a[0]),['print','bootstrap']);
 calls.length=0;
 await serviceAction('start',{...f,command:async(bin,args)=>{calls.push(args);return 'state = waiting';}});
 assert.deepEqual(calls.map(a=>a[0]),['print','kickstart']);
});
test('owner-only write boundary stays in place while inspection remains available',t=>{
 const f=fixture(t);mkdirSync(f.bus,{recursive:true});writeFileSync(join(f.bus,'config.json'),'{"enrollBy":"caller"}');
 const r=spawnSync(process.execPath,[join(root,'bin/doctor.mjs'),'--fix','chats','--json'],{cwd:f.home,env:{HOME:f.home,AGENT_BUS_DIR:f.bus,PATH:'/usr/bin:/bin'},encoding:'utf8',timeout:5000});
 assert.equal(r.status,1);assert.match(JSON.parse(r.stdout).problem.text,/needs the owner/);assert.equal(existsSync(join(f.home,'.claude/settings.json')),false);
});

test('an owned plugin disabled across an update is re-enabled by Claude and remains undoable',async t=>{
 const f=nativeFixture(t);await checkSetup(f.options);await changeSetup('fix','plugin',f.options);await checkSetup(f.options);
 const data=JSON.parse(readFileSync(f.settings,'utf8'));data.enabledPlugins['trantor@trantor']=false;writeFileSync(f.settings,JSON.stringify(data));
 f.options.found.claude='2.1.358';
 let report=await checkSetup(f.options);assert.equal(report.rows.find(r=>r.id==='plugin').state,'missing');assert.equal(report.changed.find(r=>r.id==='plugin').by,'update');
 assert.equal((await checkSetup(f.options)).rows.find(r=>r.id==='plugin').state,'missing');
 assert.equal((await changeSetup('fix','plugin',f.options)).state,'ok');
 assert.equal(f.calls.filter(a=>a[1]==='install').length,2);
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'missing');assert.equal(f.hasMarket(),false);
});

test('a plugin snapshot without dependencies borrows the stable parser from the global prefix',t=>{
 const f=fixture(t);const snapshot=join(f.home,'plugin');const prefix=join(f.home,'prefix');
 mkdirSync(join(snapshot,'lib/setup-check'),{recursive:true});
 cpSync(join(root,'lib/dep.mjs'),join(snapshot,'lib/dep.mjs'));
 cpSync(join(root,'lib/setup-check/files.mjs'),join(snapshot,'lib/setup-check/files.mjs'));
 const globalPackage=join(prefix,'lib/node_modules/trantor/node_modules/jsonc-parser');
 cpSync(dirname(createRequire(import.meta.url).resolve('jsonc-parser/package.json')),globalPackage,{recursive:true});
 // The scratch directory is inside this checkout. Hide its ancestor node_modules, as a real
 // installed plugin snapshot has none. The copied global dependency remains fully real.
 const loader=join(f.home,'no-ancestor-deps.mjs');
 writeFileSync(loader,`export async function resolve(spec,context,next) {
  if(spec==='jsonc-parser' || spec.startsWith(${JSON.stringify(pathToFileURL(join(root,'node_modules')).href+'/')})) {
   throw Object.assign(new Error('No dependency in this plugin snapshot'),{code:'ERR_MODULE_NOT_FOUND'});
  }
  return next(spec,context);
 }`);
 const probe=join(snapshot,'probe.mjs');writeFileSync(probe,`import {jsonEdit} from './lib/setup-check/files.mjs';console.log(jsonEdit('{"keep":1}',['added'],true));`);
 assert.equal(existsSync(join(snapshot,'node_modules')),false);
 const result=spawnSync(process.execPath,['--experimental-loader',loader,probe],{cwd:snapshot,env:{HOME:f.home,PATH:'/usr/bin:/bin',npm_config_prefix:prefix},encoding:'utf8',timeout:5000});
 assert.equal(result.status,0,result.stderr);assert.deepEqual(JSON.parse(result.stdout),{keep:1,added:true});
});

test('agent preparation handles a fresh home and an empty real npm prefix without installing',async t=>{
 const f=fixture(t);
 let plan=await prepareInstall('agent-codex',f);assert.equal(plan.native.kind,'npm');assert.equal(existsSync(join(f.home,'.local')),false);
 mkdirSync(join(f.home,'.local'));
 plan=await prepareInstall('agent-claude',f);assert.equal(plan.native.package,'@anthropic-ai/claude-code');
 assert.equal(existsSync(join(f.home,'.local/bin/claude')),false);
});

test('real npm upgrade keeps its package-owned link undoable in an isolated prefix',{timeout:60000},async t=>{
 const f=fixture(t);const source=join(f.home,'source');mkdirSync(source);
 const pack=async version=>{
  writeFileSync(join(source,'package.json'),JSON.stringify({name:'@openai/codex',version,bin:{codex:'cli.js'}}));
  writeFileSync(join(source,'cli.js'),'#!/usr/bin/env node\nconsole.log("local fixture");\n');
  const output=await command('npm',['pack',source,'--json','--ignore-scripts','--pack-destination',f.home],{home:f.home,timeout:10000});
  return join(f.home,JSON.parse(output)[0].filename);
 };
 const first=await pack('1.0.0'),second=await pack('2.0.0');const prefix=join(f.home,'.local');
 const found={claude:null,codex:null,node:'22',trantor:'1',herdr:'1'};
 const options={...f,found,command:async(bin,args,opts)=>{
  if(args[0]==='install')args=[...args.map(a=>a==='@openai/codex@latest' ? first : a),'--offline','--ignore-scripts','--no-audit','--no-fund'];
  const output=await command(bin,args,opts);
  if(args[0]==='install')found.codex='1.0.0';
  if(args[0]==='uninstall')found.codex=null;
  return output;
 }};
 const installed=await changeSetup('fix','agent-codex',options);assert.equal(installed.state,'ok',JSON.stringify(installed));
 await command('npm',['install','-g','--prefix',prefix,second,'--offline','--ignore-scripts','--no-audit','--no-fund'],{home:f.home,timeout:10000});
 const metadata=JSON.parse(readFileSync(join(prefix,'lib/node_modules/@openai/codex/package.json'),'utf8'));assert.equal(metadata.version,'2.0.0');
 found.codex='2.0.0';
 const undone=await changeSetup('undo','agent-codex',options);assert.equal(undone.state,'missing',JSON.stringify(undone));
 assert.equal(existsSync(join(prefix,'bin/codex')),false);
});

test('plugin undo can resume or reinstall after partial marketplace cleanup',async t=>{
 for(const recovery of ['undo','fix']) {
 const f=nativeFixture(t);await changeSetup('fix','plugin',f.options);const run=f.options.command;let failOnce=true;
 f.options.command=async(bin,args,opts)=>{
  if(args[1]==='marketplace' && args[2]==='remove' && failOnce) {failOnce=false;throw Error('fixture marketplace failure');}
  return run(bin,args,opts);
 };
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'failed');
 assert.equal(JSON.parse(readFileSync(join(f.bus,'setup-writes.json'),'utf8')).plugin.native.uninstalled,true);
 if(recovery==='fix')assert.equal((await changeSetup('fix','plugin',f.options)).state,'ok');
 assert.equal((await changeSetup('undo','plugin',f.options)).state,'missing');
 assert.equal(f.calls.filter(a=>a[1]==='uninstall').length,recovery==='fix' ? 2 : 1);assert.equal(f.hasMarket(),false);
 }
});
