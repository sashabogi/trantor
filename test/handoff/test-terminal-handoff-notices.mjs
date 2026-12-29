import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const home = mkdtempSync(join(root, '.agent-bus-out/tn-'));
const bus = join(home, 'b'), project = join(home, 'sample');
for (const dir of [bus, project, join(home, '.agent-bus')]) mkdirSync(dir);
const env = {
  HOME: home, PATH: process.env.PATH, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus,
  RELAY_URL: 'http://127.0.0.1:9', RELAY_PROJECT: 'sample', CLAUDE_PROJECT_DIR: project,
  RELAY_CONTEXT_WINDOW: '200000', RELAY_HEARTBEAT_MS: '0', TRANTOR_NO_SCROOGE: '1',
  TRANTOR_NO_HANDOFF_SPAWN: '1', TRANTOR_NO_BATON_SPAWN: '1', TRANTOR_SECRETS_BACKEND: 'file',
};
for (const name of ['summarize.stamp', 'narrate.stamp']) writeFileSync(join(home, '.agent-bus', name), String(Date.now()));
const transcript = join(home, 't.jsonl');
const usage = tokens => writeFileSync(transcript, JSON.stringify({type:'assistant', message:{usage:{input_tokens:tokens},content:[{type:'text',text:'checkpoint'}]}}) + '\n');
const input = { session_id: 'notices', cwd: project, transcript_path: transcript };
const run = (script, args = [], stdin = input, extra = {}) => new Promise((resolveRun, reject) => {
  const child = spawn(process.execPath, [join(root, script), ...args], { cwd: project, env: {...env, ...extra}, stdio:[stdin === null ? 'ignore' : 'pipe','pipe','pipe'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  let out = '', err = '';
  child.stdout.on('data', d => out += d); child.stderr.on('data', d => err += d);
  child.once('error', reject);
  child.once('close', code => { clearTimeout(timer); code === 0 ? resolveRun(out) : reject(new Error(err || `exit ${code}`)); });
  child.stdin?.end(JSON.stringify(stdin));
});
const beat = async () => JSON.parse(await run('hooks/heartbeat.mjs'));
let app, passed = 0;
try {
  usage(190000);
  assert.match((await beat()).systemMessage, /run \/trantor:handoff/);
  assert.equal((await beat()).systemMessage, undefined); passed += 2;
  usage(1000); await beat(); usage(190000);
  assert.match((await beat()).systemMessage, /run \/trantor:handoff/); passed++;
  usage(1000); await beat(); usage(190000);
  app = createServer(socket => socket.end()); app.listen(join(bus, 'browser.sock')); await once(app, 'listening');
  assert.equal((await beat()).systemMessage, undefined); passed++;
  await new Promise(resolveClose => app.close(resolveClose)); app = null;
  assert.match((await beat()).systemMessage, /run \/trantor:handoff/); passed++;
  const listed = await run('bin/autonomy.mjs', ['show']);
  assert.match(listed.replace(/\x1b\[[\d;]*m/g, ''), /baton\s+ask/); passed++;

  const sessions = join(home, '.claude/sessions');
  const transcripts = join(home, '.claude/projects', project.replaceAll('/', '-'));
  mkdirSync(sessions, {recursive:true}); mkdirSync(transcripts, {recursive:true});
  writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({pid:process.pid,sessionId:'app-arm'}));
  writeFileSync(join(transcripts, 'app-arm.jsonl'), '{}\n' + JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:'/fixture'}}]}}) + '\n');
  const armed = await run('bin/baton.mjs', ['--write-only'], null);
  assert.match(armed, /handoff armed/); passed++;
  assert.equal(JSON.parse(readFileSync(join(bus, 'handoff-armed-app-arm.json'), 'utf8')).writeOnly, true); passed++;

  Object.assign(process.env, env);
  const { terminalBaton, desktopPresent, thinSummaryLine } = await import('../../hooks/lib/terminal-handoff.mjs');
  assert.equal(await desktopPresent(bus), false); passed++;
  assert.equal(await terminalBaton(project, '/absent', {writeOnly:true,env:{HERDR_PANE_ID:'fixture'}}), false); passed++;
  assert.equal(await terminalBaton(project, '/absent', {env:{HERDR_PANE_ID:'fixture',TRANTOR_NO_HANDOFF_SPAWN:'1'}}), false); passed++;
  assert.equal(await terminalBaton(project, '/absent', {env:{HERDR_PANE_ID:'fixture',TRANTOR_NO_BATON_SPAWN:'1'}}), false); passed++;
  assert.equal(await terminalBaton(project, '/absent', {conf:{batonSpawn:false},env:{HERDR_PANE_ID:'fixture'}}), false); passed++;
  assert.equal(await terminalBaton(project, '/absent', {env:{}}), false); passed++;
  // A crew seat's pane is its runner's: replacing it would kill the seat in the middle of its card.
  assert.equal(await terminalBaton(project, '/absent', {env:{HERDR_PANE_ID:'fixture',TRANTOR_SEAT:'sample'}}), false); passed++;
  usage(1000); await beat(); usage(190000);
  assert.equal(JSON.parse(await run('hooks/heartbeat.mjs', [], input, {TRANTOR_SEAT:'sample'})).systemMessage, undefined); passed++;
  app = createServer(socket => socket.end()); app.listen(join(bus, 'browser.sock')); await once(app, 'listening');
  assert.equal(await terminalBaton(project, '/absent', {env:{HERDR_PANE_ID:'fixture'}}), false); passed++;
  assert.equal(await desktopPresent(bus), true); passed++;
  assert.equal(existsSync(join(bus, 'logs/baton-pane-sample.log')), false); passed++;
  assert.equal(thinSummaryLine({summary:'TASK: authored summary'}), ''); passed++;
  assert.match(thinSummaryLine({summary:'DEGRADED HANDOFF\n*Reason: the summarizer returned nothing. It may omit work'}), /thin because the summarizer returned nothing;/); passed++;
  assert.equal(thinSummaryLine({summary:'DEGRADED HANDOFF\n*Reason: failed\nnext line'}).split('\n').length, 1); passed++;
  const appTests = await run('test/handoff/test-pane-baton-spawn.mjs', [], {});
  assert.match(appTests, /ALL PASS \(10\)/);
  console.log(`${passed} passed, 0 failed; unchanged app pane tests: 10 passed`);
} finally {
  if (app) await new Promise(resolveClose => app.close(resolveClose));
  rmSync(home, {recursive:true,force:true});
}
