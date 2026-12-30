import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
test('plain Linux auto writes the handoff and tells the person how to start the successor', { skip: process.platform !== 'linux', timeout: 30000 }, async () => {
  const home = mkdtempSync(join(root, '.agent-bus-out/manual-handoff-'));
  const bus = join(home, '.agent-bus'), project = join(home, 'project'), bin = join(home, 'bin');
  for (const path of [bus, project, bin]) mkdirSync(path);
  const env = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, AGENT_BUS_DIR: bus, RELAY_URL: 'http://127.0.0.1:9',
    RELAY_PROJECT: 'project', CLAUDE_PROJECT_DIR: project, RELAY_HEARTBEAT_MS: '0', TRANTOR_NO_SCROOGE: '1', TRANTOR_SECRETS_BACKEND: 'file' };
  for (const name of ['claude', 'herdr']) writeFileSync(join(bin, name), `#!${process.execPath}\nimport { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(join(home, 'started'))}, ${JSON.stringify(name)});\nprocess.exit(1);\n`, { mode: 0o755 });
  writeFileSync(join(bus, 'config.json'), JSON.stringify({ contextWarnFrac: 0.03, contextWindow: 200000 }));
  writeFileSync(join(bus, 'autonomy.json'), JSON.stringify({ defaults: { baton: 'auto' } }));
  for (const stamp of ['summarize', 'narrate']) writeFileSync(join(bus, `${stamp}.stamp`), String(Date.now()));
  const transcript = join(home, 'transcript.jsonl');
  writeFileSync(transcript, JSON.stringify({ type: 'assistant', message: { usage: { input_tokens: 32000 }, content: [{ type: 'text', text: 'The checkpoint is ready.' }] } }) + '\n');
  const input = { session_id: 'plain-linux', cwd: project, transcript_path: transcript };
  const run = hook => new Promise((done, reject) => {
    const child = spawn(process.execPath, [join(root, 'hooks', hook)], { cwd: project, env });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
    let out = '', err = ''; child.stdout.on('data', b => out += b); child.stderr.on('data', b => err += b);
    child.on('error', reject); child.on('close', code => { clearTimeout(timer); code === 0 ? done(JSON.parse(out)) : reject(Error(err)); });
    child.stdin.end(JSON.stringify(input));
  });
  const workers = () => execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n')
    .filter(row => row.includes('hooks/handoff-now.mjs') && row.includes(project)).map(row => Number(row.trim().split(/\s+/)[0]));
  try {
    const notice = (await run('heartbeat.mjs')).systemMessage;
    // Run Stop even on the base so the regression also shows the saved, unclaimed record.
    await run('stop-inbox.mjs');
    const deadline = Date.now() + 10000;
    const records = () => existsSync(join(bus, 'handoffs')) ? readdirSync(join(bus, 'handoffs')).filter(n => n.endsWith('.json')) : [];
    while ((!records().length || workers().length) && Date.now() < deadline) await delay(30);
    assert.equal(workers().length, 0, 'detached handoff worker exited');
    assert.equal(records().length, 1);
    const record = JSON.parse(readFileSync(join(bus, 'handoffs', records()[0])));
    assert.equal(record.consumed, false); assert.equal(record.session_id, input.session_id);
    assert.equal(existsSync(join(home, 'started')), false, 'no terminal or model was started');
    assert.match(notice, /handoff will be saved after this turn/);
    assert.match(notice, /exit this session and run `claude` in this project/);
    assert.doesNotMatch(notice, /fresh session will take over/);
    assert.equal((await run('heartbeat.mjs')).systemMessage, undefined);
  } finally { for (const pid of workers()) try { process.kill(pid, 'SIGKILL'); } catch {} rmSync(home, { recursive: true, force: true }); }
});
test('warning keeps Mac and hosted-pane wording and respects Linux spawn opt-outs', async () => {
  const home = mkdtempSync(join(root, '.agent-bus-out/manual-notice-'));
  try {
    const { terminalWarning } = await import('../../hooks/lib/terminal-handoff.mjs');
    let id = 0;
    const notice = extra => terminalWarning({ sessionId: String(++id), bus: home, frac: 0.8, threshold: 0.7, auto: true, env: {}, ...extra });
    assert.match(await notice({ platform: 'darwin' }), /fresh session will take over/);
    assert.match(await notice({ platform: 'linux', env: { HERDR_PANE_ID: 'w1:p1' } }), /fresh session will take over/);
    for (const extra of [{ conf: { batonSpawn: false } }, { env: { HERDR_PANE_ID: 'w1:p1', TRANTOR_NO_HANDOFF_SPAWN: '1' } }, { env: { HERDR_PANE_ID: 'w1:p1', TRANTOR_NO_BATON_SPAWN: '1' } }]) {
      assert.match(await notice({ platform: 'linux', ...extra }), /exit this session and run `claude`/);
    }
    assert.match(await notice({ platform: 'linux', auto: false }), /run \/trantor:handoff/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
