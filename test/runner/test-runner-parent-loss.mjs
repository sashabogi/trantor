import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { drillEnv } from '../drill-env.mjs';
import { ended, eventually } from '../lib/waits.mjs';

const helper = pathToFileURL(resolve('test/lib/runner-process.mjs')).href;

async function exercise(t, { realRunner = false, helperLaunch = true, killParent = true } = {}) {
  mkdirSync(resolve('.agent-bus-out'), { recursive: true });
  const root = mkdtempSync(resolve('.agent-bus-out/parent-loss-'));
  execFileSync('git', ['init', '-q', root]);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'opencode'), '#!/bin/sh\necho "Fixture kickoff complete, waiting for a direct assigned contract."\n', { mode: 0o755 });
  // The watch prints what the child lives through. Its last line of defence ends a child that a red test leaves behind.
  const watch = join(root, 'watch.mjs');
  writeFileSync(watch, `const parent = process.ppid; let owned = 0, orphaned = 0;
console.log('CHILD_PID=' + process.pid + '.');
setInterval(() => {
  if (process.ppid === parent) { if (++owned === 3) console.log('CHILD_OWNED'); }
  else if (++orphaned === 3) console.log('CHILD_OUTLIVED_PARENT');
}, 300).unref();
setTimeout(() => process.exit(0), 120000).unref();`);
  const idle = join(root, 'idle.mjs');
  writeFileSync(idle, 'console.log("CHILD_READY"); setInterval(() => {}, 100);');
  const hub = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => { res.writeHead(200, { 'content-type': 'application/json' }); setTimeout(() => res.end(JSON.stringify({ ok: true, messages: [], lessons: [], events: [], contracts: [], cursor: 0 })), 100); });
  });
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const args = realRunner ? [resolve('bin/crew-runner.mjs'), 'glm', root] : [idle];
  const parentFile = join(root, 'parent.mjs');
  writeFileSync(parentFile, `import { spawnRunner } from ${JSON.stringify(helper)};
import { spawn, execFileSync } from 'node:child_process';
const args = ${JSON.stringify(['--import', pathToFileURL(watch).href, ...args])};
const child = ${helperLaunch ? 'spawnRunner(args, { stdio: "inherit" })' : 'spawn(process.execPath, args, { stdio: "inherit" })'};
console.log('PARENT_READY');
setInterval(() => {}, 100);
`);
  const parent = spawn(process.execPath, [parentFile], { stdio: ['ignore', 'pipe', 'pipe'], env: drillEnv({ HOME: root,
    PATH: `${bin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: 'glm-hold',
    RELAY_AGENT: 'glm', CREW_MODEL: 'zai-coding-plan/glm-5.4', CREW_KICKOFF: 'say hi', TRANTOR_NO_DESKTOP_NOTIFY: '1' }) });
  let output = '';
  parent.stdout.on('data', part => { output += part; });
  parent.stderr.on('data', part => { output += part; });
  const closed = new Promise(resolve => parent.on('close', resolve));
  t.after(async () => {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    await ended(parent);
    if (!helperLaunch) try { process.kill(Number(output.match(/CHILD_PID=(\d+)\./)?.[1]), 'SIGKILL'); } catch {}
    await closed;
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  await eventually(() => output.includes('PARENT_READY') && output.includes(realRunner ? '[runner]' : 'CHILD_READY'), 'the runner to start');
  if (!killParent) return eventually(() => output.includes('CHILD_OWNED'), 'the runner to pass its parent checks');
  parent.kill('SIGKILL');
  if (!helperLaunch) return eventually(() => output.includes('CHILD_OUTLIVED_PARENT'), 'the ordinary child to outlive its parent');
  await closed;
  assert.doesNotMatch(output, /CHILD_OUTLIVED_PARENT/);
}

test('test runner exits when its parent is SIGKILLed while isolated hub stays live', t => exercise(t, { realRunner: true }));
test('test runner remains alive while its parent owns it', t => exercise(t, { killParent: false, realRunner: true }));
test('ordinary launch is unaffected by parent-loss rule', t => exercise(t, { helperLaunch: false, realRunner: true }));
