// #14214 adversarial review: execute the production shell, drain, and reap without running a hub.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createContext, runInContext } from 'node:vm';
import { test } from 'node:test';
import { drillEnv } from '../drill-env.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const source = fs.readFileSync(join(root, 'bin/crew-runner.mjs'), 'utf8');
function section(start, end) {
  const a = source.indexOf(start), b = source.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `production section exists: ${start}`);
  return source.slice(a, b);
}
const innerSource = section('  const inner = opts.state', '  // #5684:');
const shellSource = section('  const shell = `set -o pipefail', '  const spawnEnv =');
const drainSource = section('  if (!cut && !runTurn.memoryFailure) {\n    const drainStart', '  killWatchdog();');
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function running(pid) {
  const row = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
  return row.status === 0 && !row.stdout.trim().startsWith('Z');
}

async function turn(t, { tail = '', leak = false, detached = false, state = false } = {}) {
  const work = fs.mkdtempSync(join(root, '.agent-bus-out/review-14214-'));
  const pidFile = join(work, 'child.pid');
  let result;
  t.after(async () => {
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL'); } catch {}
    }
    if (result?.pid) {
      try { process.kill(-result.pid, 'SIGKILL'); } catch {}
    }
    await delay(100);
    fs.rmSync(work, { recursive: true, force: true });
  });
  const child = `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`;
  const fixture = join(work, 'cli.cjs');
  fs.writeFileSync(fixture, `
const { spawn } = require('child_process');
const fs = require('fs');
(async () => {
  if (${leak}) {
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(child)}], {
      detached: ${detached}, stdio: ['ignore', 'inherit', 'inherit']
    });
    child.unref();
    while (!fs.existsSync(${JSON.stringify(pidFile)})) await new Promise(r => setTimeout(r, 10));
  }
  process.stdout.write(${JSON.stringify(tail)});
})();
`);
  const logs = [];
  const context = createContext({
    runTurn: {},
    opts: { state }, cmd: `${quote(process.execPath)} ${quote(fixture)}`,
    SCRUB: `${process.execPath} ${join(root, 'lib/redact.mjs')}`,
    ERRF: join(work, 'err'), ENVF: join(work, 'envelope'), DRAINF: join(work, 'drained'),
    TURN_DIR: work, box: '\nboxpid=', backstop: '', cut: false,
    spawnSync, process, setTimeout, existsSync: fs.existsSync, unlinkSync: fs.unlinkSync,
    log: message => logs.push(message),
  });
  fs.writeFileSync(context.ERRF, '');
  runInContext(innerSource + shellSource + '\nglobalThis.launch = { shell, spawnOpts };', context);
  assert.equal(context.launch.spawnOpts.detached, true);
  assert.deepEqual(Array.from(context.launch.spawnOpts.stdio), ['ignore', 'inherit', 'inherit']);
  result = spawnSync('/bin/bash', ['-c', context.launch.shell], {
    ...context.launch.spawnOpts, env: drillEnv(), timeout: 10000,
  });
  assert.equal(result.status, 0);
  context.r = result;
  await runInContext(`(async () => { ${drainSource} })()`, context);
  const pid = fs.existsSync(pidFile) ? Number(fs.readFileSync(pidFile, 'utf8')) : null;
  return { output: fs.readFileSync(context.ERRF, 'utf8'), pid, logs,
    envelope: state ? fs.readFileSync(context.ENVF, 'utf8') : null, group: result.pid };
}

test('fast exit flushes an unterminated stdout sid without leaked descriptors (#14214)', async t => {
  const hint = 'To resume this session: kimi -r review-session';
  const result = await turn(t, { tail: hint });
  assert.equal(result.output, hint);
});

test('leaked stdout descriptor must not discard the CLI final sid (#14214)', async t => {
  const hint = 'To resume this session: kimi -r review-session';
  const result = await turn(t, { tail: hint, leak: true });
  assert.equal(result.output, hint, 'bounded drain kills redactor with its partial line still in carry');
});

test('a new-session descendant is left for the resource janitor (#14214)', async t => {
  const result = await turn(t, { tail: 'finished\n', leak: true, detached: true });
  const pgid = Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(result.pid)], { encoding: 'utf8' }).stdout.trim());
  assert.notEqual(pgid, result.group, 'detached child has escaped the turn group');
  assert.equal(running(result.pid), true, 'own-session service is deliberately outside turn-group cleanup');
});

test('state envelope survives reap and unrelated group remains alive (#14214)', async t => {
  const sibling = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  t.after(() => sibling.kill('SIGKILL'));
  const envelope = '{"result":"complete"}';
  const result = await turn(t, { tail: envelope, leak: true, state: true });
  assert.equal(result.envelope, envelope);
  assert.equal(running(sibling.pid), true);
  const deadline = Date.now() + 2000;
  while (running(result.pid) && Date.now() < deadline) await delay(20);
  assert.equal(running(result.pid), false, 'same-group background child is killed on state steps too');
  assert.ok(result.logs.some(line => line.includes(String(result.pid))), 'ps listing names the reaped child');
});
