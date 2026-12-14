import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { startTestHub } from '../lib/test-hub.mjs';
import { drillEnv, reapOnExit } from '../drill-env.mjs';

const output = resolve('.agent-bus-out');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(join(output, 'quota-transfer-'));
const bus = join(root, '.agent-bus'), bin = join(root, 'bin'), invoked = join(root, 'invoked');
mkdirSync(bus); mkdirSync(bin);
writeFileSync(join(bus, 'config.json'), JSON.stringify({ healthHeartbeat: false }));
for (const name of ['herdr', 'cmux', 'docker']) writeFileSync(join(bin, name), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
writeFileSync(join(bin, 'codex'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${invoked}'\necho 'Implemented the requested contract and verified its output successfully.'\n`, { mode: 0o755 });
const hub = await startTestHub({ dir: join(root, 'hub'), env: { RELAY_AUTH: 'off' } });
const post = async (path, body) => {
  const r = await fetch(hub.base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await r.json(); assert.ok(r.ok, JSON.stringify(data)); return data;
};
const get = async path => (await fetch(hub.base + path)).json();
let logs = '';
const runner = reapOnExit(spawn(process.execPath, ['bin/crew-runner.mjs', 'codex-2', root, '--await-contract'], {
  env: drillEnv({ HOME: root, AGENT_BUS_DIR: bus, PATH: `${bin}:${process.env.PATH}`, RELAY_URL: hub.base,
    RELAY_PROJECT: 'drill', CREW_AGENT: 'codex', CREW_PERSONA: 'codex-2', RUNNER_TEST_SANDBOX: '1',
    TRANTOR_NO_DESKTOP_NOTIFY: '1', RUNNER_RULES: 'Complete the supplied contract.' }), stdio: ['ignore', 'pipe', 'pipe'],
}));
runner.stdout.on('data', x => { logs += x; }); runner.stderr.on('data', x => { logs += x; });
const exited = new Promise(resolveExit => runner.once('exit', resolveExit));
const delay = ms => new Promise(done => setTimeout(done, ms));
try {
  let ready = false;
  for (let i = 0; i < 150; i++) {
    ready = (await get('/peers?project=drill')).peers.some(p => p.session === 'codex-2:drill' && p.phase === 'idle');
    if (ready) break;
    await delay(50);
  }
  assert.ok(ready, logs);
  assert.equal(existsSync(invoked), false, 'await-contract registers idle without a paid kickoff');
  await post('/register', { session: 'kimi-1:drill', project: 'drill', kind: 'agent', status: 'parked (exhausted)' });
  const sent = await post('/send', { from: 'orch:drill', to: 'kimi-1:drill', project: 'drill', text: 'contract: print quota-transfer-drill complete' });
  // The target advances beyond the old contract before it is transferred.
  const before = await get('/inbox?session=codex-2:drill&since=0');
  await post('/send', { from: 'orch:drill', to: 'all', project: 'drill', kind: 'status', text: 'context only' });
  await delay(100);
  const moved = await post('/contracts/transfer', { from: 'kimi-1:drill', to: 'codex-2:drill', project: 'drill', readySession: 'codex-2:drill', redeliver: true });
  assert.deepEqual(moved.moved, [sent.id]);
  assert.equal(moved.messages[0].id, sent.id);
  assert.ok(moved.messages[0].transferSeq > before.cursor);
  for (let i = 0; i < 150 && !existsSync(invoked); i++) await delay(50);
  assert.ok(existsSync(invoked), logs);
  assert.match(readFileSync(invoked, 'utf8'), /quota-transfer-drill/);
  console.log('quota live transfer: 6 checks passed (idle startup, no kickoff, original id, watermark, delivery, contract prompt)');
} finally {
  if (runner.exitCode === null && runner.signalCode === null) runner.kill('SIGKILL');
  await exited;
  await hub.stop();
  rmSync(root, { recursive: true, force: true });
}
