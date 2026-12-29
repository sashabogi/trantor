import { execFile } from 'node:child_process';
import { readFileSync, existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { join, resolve, dirname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { readJson } from './files.mjs';

const ROOT = fileURLToPath(new URL('../../',import.meta.url));
export function command(binary,args,{home,timeout=1500,env={}} = {}) {
  return new Promise((resolveResult,reject) => execFile(binary,args,{cwd:home,timeout,maxBuffer:1024*1024,env:{PATH:process.env.PATH,HOME:home,...env},encoding:'utf8'},(error,stdout,stderr)=>error ? reject(Object.assign(new Error(`${binary} ${args[0] || ''} failed (${error.code || error.signal || 'exit'}).`),{code:error.code,stdout,stderr})) : resolveResult(stdout)));
}
export async function probeFound({home}) {
  const version = async binary => { try { const raw=await command(binary,['--version'],{home,timeout:700}); return /\b\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?\b/.exec(raw)?.[0] || null; } catch { return null; } };
  const [claude,codex,herdr]=await Promise.all(['claude','codex','herdr'].map(name=>version(existsSync(join(home,'.local/bin',name)) ? join(home,'.local/bin',name) : name)));
  return {claude,codex,herdr,node:process.versions.node,trantor:JSON.parse(readFileSync(join(ROOT,'package.json'),'utf8')).version};
}
export async function wakeStatus({home}) {
  try { const out=await command('launchctl',['print',`gui/${process.getuid()}/com.trantor.wake-nudge`],{home,timeout:700}); return /state = running/.test(out); }
  catch (error) { if(error.code==='ENOENT') throw error; return false; }
}
async function download(url,{binary=false} = {}) {
  if (!url.startsWith('https://')) throw new Error('The download address is not HTTPS.');
  const response=await fetch(url,{signal:AbortSignal.timeout(90000)});
  if(!response.ok) throw new Error(`Download failed (${response.status}). Try again later.`);
  return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
}
const PLUGIN = 'trantor@trantor';
function claudeOptions(options) {
  return {home:options.home,env:{CLAUDE_CONFIG_DIR:join(options.home,'.claude'),CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1'},timeout:120000};
}
function claudeCommand(options) {
  return existsSync(join(options.home,'.local/bin/claude')) ? join(options.home,'.local/bin/claude') : 'claude';
}
async function pluginList(options, marketplace = false) {
  const args = marketplace ? ['plugin','marketplace','list','--json'] : ['plugin','list','--json'];
  const data = JSON.parse(await (options.command || command)(claudeCommand(options),args,{...claudeOptions(options),timeout:8000}));
  if (!Array.isArray(data)) throw new Error('Claude returned an unreadable plugin list. Nothing more was changed.');
  return data;
}
const pluginFact = item => item ? {version:item.version,enabled:item.enabled,scope:item.scope} : null;
const userPlugin = list => list.find(p=>p.id===PLUGIN && p.scope==='user');
function npmArgs(verb, record) {
  return [verb,'-g','--prefix',record.prefix,...(verb==='list' ? ['--json','--depth=0'] : [record.package+(verb==='install' ? '@latest' : '')])];
}
async function npmInstallation(record, options) {
  if(!existsSync(record.prefix)) return null;
  const modules=(await (options.command || command)('npm',['root','-g','--prefix',record.prefix],{home:options.home,timeout:10000})).trim();
  if(!modules) throw new Error('npm did not report its installation folder.');
  if(!existsSync(modules)) return null;
  const data=JSON.parse(await (options.command || command)('npm',npmArgs('list',record),{home:options.home,timeout:10000}));
  const version=data.dependencies?.[record.package]?.version;
  return version ? {version,path:join(modules,record.package)} : null;
}
function npmOwnership(record, installation) {
  const agent=record.package==='@anthropic-ai/claude-code' ? 'claude' : 'codex';
  const launcher=join(record.prefix,'bin',agent);
  const refused=()=>new Error('The npm package or launcher changed ownership since setup; the launcher link was left untouched.');
  try {
    const directory=realpathSync(installation.path),prefix=realpathSync(record.prefix);
    if(!directory.startsWith(prefix+sep) || (record.packagePath && record.packagePath!==directory)) throw refused();
    const metadata=readJson(join(installation.path,'package.json')).data;
    const bin=metadata.bin?.[agent];
    if(metadata.name!==record.package || !bin || !lstatSync(launcher).isSymbolicLink()) throw refused();
    const expected=resolve(installation.path,bin);
    if(!expected.startsWith(resolve(installation.path)+sep) || resolve(dirname(launcher),readlinkSync(launcher))!==expected) throw refused();
    if(realpathSync(launcher)!==realpathSync(expected)) throw refused();
    return directory;
  } catch { throw refused(); }
}
export async function prepareNative(id, options) {
  if(id==='plugin') {
    const [plugins,markets]=await Promise.all([pluginList(options),pluginList(options,true)]);
    const before=pluginFact(userPlugin(plugins));
    return {native:{kind:'plugin',pluginBefore:before,marketplaceBefore:markets.some(m=>m.name==='trantor')}};
  }
  const agent=id==='agent-claude' ? 'claude' : 'codex';
  const record={kind:'npm',package:agent==='claude' ? '@anthropic-ai/claude-code' : '@openai/codex',prefix:join(options.home,'.local')};
  // npm owns its layout and links. Never replace an existing installation that wasn't ours.
  try { lstatSync(join(record.prefix,'bin',agent)); throw new Error('An agent installation already exists there. It was left untouched.'); }
  catch(error) { if(error.code!=='ENOENT') throw error; }
  if(await npmInstallation(record,options)) throw new Error('The agent package already exists. It was left untouched.');
  return {native:record};
}
export async function nativeAction(action, record, options, save) {
  const run=options.command || command;
  if(record.kind==='npm') {
    const current=await npmInstallation(record,options);
    if(action==='undo') {
      if((record.version && !current && !record.uninstalled) || (record.uninstalled && current)) throw new Error('The npm package changed location or was removed since setup; its launcher was left untouched.');
      if(current) {
        npmOwnership(record,current);
        record.uninstallStarted=true;save();
        await run('npm',npmArgs('uninstall',record),{home:options.home,timeout:120000});
        record.uninstalled=true;save();
      }
      if(await npmInstallation(record,options)) throw new Error('npm still reports the agent installed. Try undo again.');
    } else {
      if(current && !record.started) throw new Error('An agent was installed during setup. It was left untouched.');
      record.started=true;save();
      await run('npm',npmArgs('install',record),{home:options.home,timeout:120000});
      const installed=await npmInstallation(record,options);
      record.version=installed?.version;record.uninstalled=false;save();
      if(!installed) throw new Error('npm did not report the installed agent.');
      record.packagePath=npmOwnership(record,installed);save();
    }
    return;
  }
  const claude=claudeCommand(options),opts=claudeOptions(options);
  const plugins=await pluginList(options);const current=userPlugin(plugins);
  const markets=await pluginList(options,true);const hasMarket=markets.some(m=>m.name==='trantor');
  if(action==='undo') {
    if(record.installed && ((!current && !record.uninstalled) || (record.uninstalled && current))) throw new Error('The add-on changed scope or was removed since setup; its settings and marketplace were left untouched.');
    if(record.installed && current && current.enabled!==record.installed.enabled) throw new Error('The add-on’s enabled setting changed since setup; it was left untouched.');
    if(!record.marketplaceBefore && record.marketplaceStarted && plugins.some(p=>p.id?.endsWith('@trantor') && (p.id!==PLUGIN || p.scope!=='user'))) throw new Error('Other add-ons now use this marketplace. They were left untouched.');
    if(!record.pluginBefore && record.installStarted && current) {
      record.uninstallStarted=true;save();
      await run(claude,['plugin','uninstall',PLUGIN,'--scope','user'],opts);
      record.uninstalled=true;save();
    }
    else if(record.pluginBefore?.enabled===false && record.installStarted && current?.enabled) await run(claude,['plugin','disable',PLUGIN,'--scope','user'],opts);
    if(!record.marketplaceBefore && record.marketplaceStarted && hasMarket) await run(claude,['plugin','marketplace','remove','trantor'],opts);
    const after=userPlugin(await pluginList(options));
    if(!record.pluginBefore && record.installStarted && after) throw new Error('Claude still reports the add-on installed. Try undo again.');
    if(record.pluginBefore?.enabled===false && after?.enabled) throw new Error('Claude still reports the add-on enabled. Try undo again.');
    if(!record.marketplaceBefore && record.marketplaceStarted && (await pluginList(options,true)).some(m=>m.name==='trantor')) throw new Error('Claude still reports the marketplace installed. Try undo again.');
  } else {
    if(!record.installStarted && JSON.stringify(pluginFact(current))!==JSON.stringify(record.pluginBefore)) throw new Error('The add-on changed during setup. It was left untouched.');
    if(!hasMarket) {record.marketplaceStarted=true;save();await run(claude,['plugin','marketplace','add','sashabogi/trantor'],opts);}
    record.installStarted=true;save();
    await run(claude,['plugin','install',PLUGIN,'--scope','user'],opts);
    let after=userPlugin(await pluginList(options));
    if(after && !after.enabled) {await run(claude,['plugin','enable',PLUGIN,'--scope','user'],opts);after=userPlugin(await pluginList(options));}
    record.installed=pluginFact(after);record.uninstalled=false;save();
    if(!after?.enabled) throw new Error('Claude did not report the add-on enabled.');
  }
}
export async function prepareInstall(id,options) {
  if(['plugin','agent-claude','agent-codex'].includes(id)) return prepareNative(id,options);
  if(id==='herdr') {
    const {platform=process.platform,arch=process.arch,herdr}=options;
    const target=`${platform==='darwin' ? 'macos' : platform}-${arch==='arm64' ? 'aarch64' : arch==='x64' ? 'x86_64' : arch}`;
    const get=options.download || download; const manifest=await get('https://herdr.dev/latest.json');
    const expected=manifest.sha256?.[target]; const url=manifest.assets?.[target];
    if(!url || !/^[a-f0-9]{64}$/i.test(expected || '')) throw new Error('No verified herdr download is available for this platform.');
    const bytes=await get(url,{binary:true});
    if(createHash('sha256').update(bytes).digest('hex')!==expected.toLowerCase()) throw new Error('The herdr download checksum did not match. Nothing was installed.');
    if(existsSync(herdr)) throw new Error('Your herdr file already exists. It was left untouched.');
    return [{path:herdr,kind:'file',value:bytes,mode:0o755}];
  }
  if(id==='wake') {
    if((options.platform || process.platform)!=='darwin') throw new Error('The wake service is available on macOS only.');
    const {keepalivePlist,wakeNudgeLauncherBody}=await import('../../bin/wake-nudge.mjs');
    const {setupWakeIdentity}=await import('../setup-wake.mjs');
    const {resolveHub}=await import('../project.mjs');
    readJson(join(options.bus,'wake-setup.json'));
    const hub=options.hub || resolveHub(''); await (options.enrollWake || setupWakeIdentity)({hub});
    const launcher=join(options.bus,'launchers/trantor-wake-nudge');
    if(existsSync(options.wake) || existsSync(launcher)) {
      // Retry only the service registration; existing service files belong to their installer.
      await (options.serviceAction || serviceAction)('start',options); return [];
    }
    return [{path:launcher,kind:'file',mode:0o755,value:`#!/bin/bash\n${wakeNudgeLauncherBody({hub})}\n`},
      {path:options.wake,kind:'file',value:keepalivePlist({bus:options.bus,home:options.home,launcher})},
      {path:join(options.bus,'wake-setup.json'),kind:'json',keys:['hub'],value:hub}];
  }
  const instructions={'agent-claude':'Install Claude Code from https://code.claude.com/docs/en/setup.','agent-codex':'Install Codex from https://developers.openai.com/codex/cli/.',node:'Install Node from https://nodejs.org.',trantor:'Run npm install -g trantor.'};
  throw new Error(instructions[id] || 'This row has no installer.');
}
export async function serviceAction(action,options) {
  const run=options.command || command;
  const service=`gui/${process.getuid()}/com.trantor.wake-nudge`;
  if(action==='start') {
    try { const status=await run('launchctl',['print',service],options); if(!/state = running/.test(status)) await run('launchctl',['kickstart',service],{...options,timeout:8000}); return; } catch { /* Not registered yet. */ }
    await run('launchctl',['bootstrap',`gui/${process.getuid()}`,options.wake],{...options,timeout:8000});
  } else if(action==='undo-wake') {
    try { await run('launchctl',['print',service],options); } catch { return; }
    await run('launchctl',['bootout',service],{...options,timeout:8000});
  } else if(action==='undo-herdr') {
    // Never stop someone else's sessions on their behalf: removal waits until they close them.
    let data;
    try { data=JSON.parse(await run(options.herdr,['agent','list'],options)); }
    catch (error) {
      let response;
      try { response = JSON.parse(error.stdout || error.stderr || ''); } catch { /* Not a structured herdr answer. */ }
      if (error.code === 1 && response?.error?.code === 'server_not_running') return;
      throw new Error('Could not check for running chats. Close herdr and try again; nothing was removed.');
    }
    if(!Array.isArray(data?.result?.agents)) throw new Error('Could not read herdr sessions. Nothing was removed.');
    if(data.result.agents.length) throw new Error('Running chats use herdr. Close them first, then run trantor doctor --undo herdr.');
  }
}
