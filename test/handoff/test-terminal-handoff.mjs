import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// needs the real herdr, which GitHub's runners don't have
if (spawnSync('herdr', ['--version'], { timeout: 10000 }).error?.code === 'ENOENT') {
  console.log('SKIP terminal handoff: herdr is not installed');
  process.exit(0);
}
const authored = process.argv.includes('--authored');
const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.agent-bus-out');
mkdirSync(scratch, { recursive: true });
const home = mkdtempSync(join(scratch, 'th-'));
const bin = join(home, "bin"); mkdirSync(bin);
const bus = join(home, '.agent-bus'), project = join(home, 'sample');
for (const dir of [bus, project]) mkdirSync(dir);
// a Mac's login shell puts the system folders first again, and then the real claude would start
writeFileSync(join(home, '.bash_profile'), `export PATH='${bin}':"$PATH"\n`);
const env = {
  HOME: home, PATH: `${bin}:${process.env.PATH}`, SHELL: '/bin/bash', TERM: 'xterm-256color',
  AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, RELAY_URL: 'http://127.0.0.1:9',
  HERDR_SOCKET_PATH: join(home, 'h.sock'), HERDR_CONFIG_PATH: join(home, 'herdr.toml'),
  CLAUDE_PROJECT_DIR: project, RELAY_CONTEXT_WINDOW: '200000', RELAY_HEARTBEAT_MS: '0',
  TRANTOR_NO_SCROOGE: '1', TRANTOR_NO_UPDATE_CHECK: '1', TRANTOR_NO_FOCUS: '1',
  TRANTOR_BATON_REOPEN: `${process.execPath} ${join(root, 'bin/crew.mjs')} open`, TRANTOR_SECRETS_BACKEND: 'file',
};
const run = (cmd, args, extra = {}) => {
  const result = spawnSync(cmd, args, { cwd: project, env, encoding: 'utf8', timeout: 10000, ...extra });
  assert.equal(result.status, 0, result.stderr || result.error?.message);
  return result.stdout;
};
async function until(fn, label, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (fn()) return;
  throw new Error(`Timed out: ${label}`);
}
const quote = value => `'${String(value).replaceAll("'", "'\\''")}'`;
let server;
try {
  run('git', ['init', '-q']);
  mkdirSync(join(project, 'graft')); writeFileSync(join(project, 'graft/.graph'), 'fixture');
  for (const name of ['summarize.stamp', 'narrate.stamp']) writeFileSync(join(bus, name), String(Date.now()));
  writeFileSync(join(bus, 'autonomy.json'), JSON.stringify({ version: 1, defaults: { baton: 'auto' }, projects: {} }));
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ contextWarnFraction: 0.3 }));
  const transcript = join(home, 'old.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Checkpoint saved. Continue the fixture task.' }], usage: { input_tokens: 190000, output_tokens: 100 } } }) + '\n');
  server = spawn('herdr', ['server'], { cwd: project, env, stdio: 'ignore' });
  await until(() => existsSync(env.HERDR_SOCKET_PATH), 'private herdr socket');
  const created = JSON.parse(run('herdr', ['workspace', 'create', '--cwd', project, '--label', 'trantor:sample', '--no-focus'])).result;
  const pane = created.root_pane.pane_id, workspace = created.workspace.workspace_id;
  env.HERDR_PANE_ID = pane;
  writeFileSync(join(bus, 'crew-windows.txt'), `sample\therdrws\t__ws__\t${workspace}\nsample\torch\t__orch__\t${pane}\n`);
  writeFileSync(join(bus, 'orch-sessions.txt'), `sample\told\tclaude\t${transcript}\n`);
  const hookInput = { session_id: 'old', cwd: project, transcript_path: transcript };
  const model = join(bin, 'claude');
  writeFileSync(model, `#!${process.execPath}
import { spawnSync } from 'node:child_process';
import { writeFileSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import { readFirstPaths, writeHandoff } from '${root}/hooks/lib/handoff.mjs';
const run = (cmd, args, input) => spawnSync(cmd, args, {input: input && JSON.stringify(input), encoding:'utf8', timeout:15000});
if (process.argv.includes('--version')) { console.log('2.1.299'); process.exit(0); }
const id = process.argv[process.argv.indexOf('--session-id') + 1];
if (!id || process.argv.includes('--resume')) throw new Error('Successor must start fresh');
const old = id === 'old';
const input = {...${JSON.stringify(hookInput)}, session_id: id, source:'startup'};
if (!old) { input.transcript_path = ${JSON.stringify(home)} + '/fresh.jsonl'; writeFileSync(input.transcript_path, ''); }
const hook = name => {
  const r = run(process.execPath, [${JSON.stringify(join(root, 'hooks'))} + '/' + name], input);
  writeFileSync(${JSON.stringify(home)} + '/' + (old ? 'old-' : 'new-') + name + '.output', r.stdout);
  if (r.status !== 0) throw new Error(r.stderr);
};
if (old) {
  hook('heartbeat.mjs');
  if (${authored}) writeHandoff({projectDir:input.cwd,projectName:'sample',sessionId:id,transcript:input.transcript_path,trigger:'manual-baton',summary:'TASK: fixture. STATE: checkpoint saved. NEXT: continue the fixture. Authored at this boundary.',force:true});
  hook('stop-inbox.mjs');
  appendFileSync(input.transcript_path, JSON.stringify({type:'system',subtype:'turn_duration'}) + '\\n');
  writeFileSync(${JSON.stringify(join(home, 'old-ready'))}, String(process.pid));
} else {
  hook('sessionstart.mjs');
  run('herdr', ['pane','report-agent',process.env.HERDR_PANE_ID,'--source','fixture','--agent','claude','--state','idle']);
  writeFileSync(${JSON.stringify(join(home, 'fresh-ready'))}, JSON.stringify({id,pid:process.pid}));
  process.stdin.on('data', text => {
    writeFileSync(${JSON.stringify(join(home, 'kickoff'))}, String(text));
    const dir = ${JSON.stringify(join(bus, 'handoffs'))};
    const record = readdirSync(dir).filter(f => /^sample-/.test(f) && f.endsWith('.json')).map(f => JSON.parse(readFileSync(dir + '/' + f, 'utf8'))).find(r => r.claim?.session_id === id);
    for (const file of readFirstPaths(record.summary, {projectDir:input.cwd})) {
      readFileSync(file, 'utf8');
      appendFileSync(input.transcript_path, JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',name:'Read',input:{file_path:file}}]}}) + '\\n');
    }
    appendFileSync(input.transcript_path, JSON.stringify({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'The fixture task is checkpointed. I will continue it.'}],stop_reason:'end_turn'}}) + '\\n');
    hook('stop-inbox.mjs');
    run('herdr', ['pane','report-agent',process.env.HERDR_PANE_ID,'--source','fixture','--agent','claude','--state','working']);
  });
}
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  // No indexer or provider is invoked by the real open command.
  writeFileSync(join(bin, 'graft'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  run('herdr', ['pane', 'run', pane, `${quote(model)} --session-id old`]);
  await until(() => existsSync(join(home, 'old-ready')), 'scripted model Stop');
  const records = () => existsSync(join(bus, 'handoffs')) ? readdirSync(join(bus, 'handoffs')).filter(f => f.endsWith('.json')) : [];
  await until(() => records().length, 'handoff record');
  if (process.argv.includes('--reproduce')) {
    await sleep(2000);
    assert.equal(existsSync(join(bus, 'logs/baton-pane-sample.log')), false);
    assert.equal(JSON.parse(readFileSync(join(bus, 'handoffs', records()[0]), 'utf8')).consumed, false);
    console.log('REPRODUCED: real Stop writes a record, clears the arm, and never starts a pane driver; original scripted model remains alive.');
  } else {
    await until(() => existsSync(join(home, 'fresh-ready')), 'fresh session', 30000);
    const fresh = JSON.parse(readFileSync(join(home, 'fresh-ready'), 'utf8'));
    assert.notEqual(fresh.id, 'old');
    assert.notEqual(fresh.pid, Number(readFileSync(join(home, 'old-ready'), 'utf8')));
    await until(() => existsSync(join(home, 'kickoff')), 'successor kickoff', 15000);
    assert.match(readFileSync(join(home, 'kickoff'), 'utf8'), /taken over via handoff/);
    await until(() => JSON.parse(readFileSync(join(bus, 'handoffs', records()[0]), 'utf8')).consumed, 'recap confirms takeover');
    const record = JSON.parse(readFileSync(join(bus, 'handoffs', records()[0]), 'utf8'));
    assert.equal(record.consumedBy.session_id, fresh.id);
    const start = JSON.parse(readFileSync(join(home, 'new-sessionstart.mjs.output'), 'utf8'));
    if (authored) {
      assert.match(record.summary, /Authored at this boundary/);
      assert.doesNotMatch(record.summary, /DEGRADED HANDOFF/);
      assert.doesNotMatch(start.systemMessage || '', /summary is thin/);
    } else assert.match(start.systemMessage, /summary is thin because no summarizer/);
    assert.match(JSON.parse(readFileSync(join(home, 'old-heartbeat.mjs.output'), 'utf8')).systemMessage, /fresh session will take over/);
    await until(() => /kickoff result:/.test(readFileSync(join(bus, 'logs/baton-pane-sample.log'), 'utf8')), 'pane driver completion');
    record.consumed = false; record.session_id = fresh.id; delete record.claim;
    writeFileSync(join(bus, 'handoffs', records()[0]), JSON.stringify(record));
    const opened = spawnSync(process.execPath, [join(root, 'bin/crew.mjs'), 'open'], {cwd:project,env,encoding:'utf8',timeout:10000});
    assert.equal(opened.status, 0, opened.stderr);
    assert.match(opened.stderr, /already hosted: reattached/);
    assert.match(opened.stderr, /handoff is waiting/);
    assert.doesNotMatch(opened.stderr, /starting fresh/);
    assert.match(readFileSync(join(bus, 'orch-sessions.txt'), 'utf8'), new RegExp(fresh.id));
    console.log('PASS: open with a living predecessor reports the pending handoff and reattaches without claiming a fresh start.');
    console.log(`PASS: real Stop → record → private pane replacement → fresh SessionStart claim → kickoff → recap; ${authored ? 'fresh authored summary preserved' : 'thin-summary notice visible'}.`);
  }
} finally {
  if (server && server.exitCode === null) {
    // This server and every pane behind its private socket belong to this test.
    run('herdr', ['server', 'stop']);
    await Promise.race([once(server, 'exit'), sleep(3000)]);
    if (server.exitCode === null) server.kill('SIGKILL');
  }
  rmSync(home, { recursive: true, force: true });
}
