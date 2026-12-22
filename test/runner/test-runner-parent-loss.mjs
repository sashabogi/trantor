import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import http from 'node:http';
import { drillEnv } from '../drill-env.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const helper = pathToFileURL(resolve('test/lib/runner-process.mjs')).href;

async function exercise(t, { realRunner = false, helperLaunch = true, killParent = true } = {}) {
  const root = mkdtempSync(resolve('.agent-bus-out/parent-loss-'));
  execFileSync('git', ['init', '-q', root]);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'herdr'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeFileSync(join(bin, 'opencode'), '#!/bin/sh\necho "Fixture kickoff complete, waiting for a direct assigned contract."\n', { mode: 0o755 });
  const timeout = join(root, 'timeout.mjs');
  // Independent last resort: even a red regression must not leave an orphan.
  writeFileSync(timeout, 'setTimeout(() => process.exit(0), 8000).unref();');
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
const args = ${JSON.stringify(['--import', pathToFileURL(timeout).href, ...args])};
const child = ${helperLaunch ? 'spawnRunner(args, { stdio: "inherit" })' : 'spawn(process.execPath, args, { stdio: "inherit" })'};
console.log('PARENT_READY');
setInterval(() => {}, 100);
`);
  const parent = spawn(process.execPath, [parentFile], { stdio: ['ignore', 'pipe', 'pipe'], env: drillEnv({ HOME: root,
    PATH: `${bin}:${process.env.PATH}`, RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: 'glm-hold',
    RELAY_AGENT: 'glm', CREW_MODEL: 'zai-coding-plan/glm-5.4', CREW_KICKOFF: 'say hi', TRANTOR_NO_DESKTOP_NOTIFY: '1' }) });
  let output = '', closed = false;
  parent.stdout.on('data', part => { output += part; });
  parent.stderr.on('data', part => { output += part; });
  const ended = new Promise(resolve => parent.on('close', () => { closed = true; resolve(); }));
  t.after(async () => {
    if (parent.exitCode === null && parent.signalCode === null) parent.kill('SIGKILL');
    await ended;
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const deadline = Date.now() + 3000;
  while (!output.includes(realRunner ? '[runner]' : 'CHILD_READY') && Date.now() < deadline) await pause(50);
  assert.ok(output.includes('PARENT_READY'), output);
  if (killParent) parent.kill('SIGKILL');
  await pause(2000);
  assert.equal(closed, killParent && helperLaunch, output.slice(-2000));
}

test('test runner exits when its parent is SIGKILLed while isolated hub stays live', { timeout: 15000 }, t => exercise(t, { realRunner: true }));
test('test runner remains alive while its parent owns it', { timeout: 15000 }, t => exercise(t, { killParent: false, realRunner: true }));
test('ordinary launch is unaffected by parent-loss rule', { timeout: 15000 }, t => exercise(t, { helperLaunch: false, realRunner: true }));
