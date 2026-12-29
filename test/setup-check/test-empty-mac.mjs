import '../isolate-bus.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { command, serviceAction } from '../../lib/setup-check/runtime.mjs';
import { checkSetup, changeSetup, renderSetup } from '../../lib/setup-check/index.mjs';
import { setupWakeIdentity } from '../../lib/setup-wake.mjs';
const scratch = resolve(import.meta.dirname, '../../.agent-bus-out');
function fixture(t) {
  const home = mkdtempSync(join(scratch, 'empty-mac-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, platform: 'darwin', found: { claude: '1', codex: null, herdr: null, node: '26', trantor: '1' }, wakeStatus: async () => false };
}
const serverAbsent = { id: 'cli:agent:list', error: { code: 'server_not_running', message: 'Server is not running' } };
test('undo removes the installed keeper when real command exits 1 with server_not_running', async t => {
  const f = fixture(t), herdr = join(f.home, '.local/bin/herdr');
  const binary = `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(serverAbsent)}'\nexit 1\n`;
  const options = { ...f, prepare: async () => [{ path: herdr, kind: 'file', value: binary, mode: 0o755 }] };
  await changeSetup('fix', 'herdr', options);
  assert.ok(existsSync(herdr));
  const result = await changeSetup('undo', 'herdr', options);
  assert.equal(result.state, 'missing', JSON.stringify(result));
  assert.equal(existsSync(herdr), false);
});
test('other failed keeper commands still refuse removal', async t => {
  const f = fixture(t), stub = join(f.home, 'herdr');
  for (const output of ['not json', JSON.stringify({ error: { code: 'permission_denied' } }), '{"result":{"agents":[]}}']) {
    writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' '${output}'\nexit 1\n`, { mode: 0o755 });
    await assert.rejects(serviceAction('undo-herdr', { ...f, herdr: stub }), /Could not check/);
  }
  writeFileSync(stub, '#!/bin/sh\nexit 2\n', { mode: 0o755 });
  await assert.rejects(command(stub, ['agent', 'list'], { home: f.home }), error => error.code === 2);
});
const identity = { name: 'wake:studio-mac', pubkey: 'fixture' };
const enrollment = request => ({ hub: 'http://127.0.0.1:1', name: identity.name, get: () => null, create: () => identity,
  owner: async () => { throw new Error('owner unavailable'); }, request });
test('wake without a local hub explains setup, never invitations', async () => {
  await assert.rejects(setupWakeIdentity(enrollment(async () => { throw new Error('connection refused'); })), error => {
    assert.match(error.message, /hub.*not running.*Mac/i);
    assert.match(error.message, /trantor setup/);
    assert.doesNotMatch(error.message, /invite|enroll/);
    return true;
  });
});
test('an answering hub that refuses enrollment still gives invite instructions', async () => {
  await assert.rejects(setupWakeIdentity(enrollment(async () => ({ ok: false, status: 401 }))), /trantor invite/);
});
test('missing wake service has only installation advice; installed failure has Login Items advice', async t => {
  const f = fixture(t);
  let report = await checkSetup(f);
  let row = report.rows.find(r => r.id === 'wake');
  assert.equal(row.state, 'missing');
  assert.doesNotMatch(renderSetup(report), /Login Items|Switch on trantor-wake-nudge/);
  assert.match(renderSetup(report), /trantor doctor --fix wake/);
  const service = join(f.home, 'Library/LaunchAgents/com.trantor.wake-nudge.plist');
  mkdirSync(resolve(service, '..'), { recursive: true }); writeFileSync(service, 'fixture');
  report = await checkSetup(f); row = report.rows.find(r => r.id === 'wake');
  assert.equal(row.state, 'failed'); assert.match(row.problem.steps.join('\n'), /Login Items/);
});
test('needed repairs put the session keeper before the wake service', async t => {
  const f = fixture(t), order = [];
  await changeSetup('fix', 'needed', { ...f, prepare: async id => { order.push(id); throw new Error('fixture unavailable'); } });
  assert.ok(order.indexOf('herdr') < order.indexOf('wake'), order.join(', '));
});
test('a killed setup process leaves a reclaimable lock with its PID', { timeout: 10000 }, async t => {
  const f = fixture(t), module = new URL('../../lib/setup-check/index.mjs', import.meta.url).href;
  const script = `import {changeSetup} from ${JSON.stringify(module)};
    await changeSetup('fix','herdr',{...${JSON.stringify(f)},wakeStatus:async()=>false,prepare:async()=>{
      process.send('locked'); await new Promise(()=>{setInterval(()=>{},1000);});
    }});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  await once(child, 'message');
  const lock = join(f.home, '.agent-bus/setup-check.lock'), receipt = readFileSync(lock, 'utf8');
  const ended = once(child, 'exit'); child.kill('SIGKILL'); await ended;
  const result = await changeSetup('fix', 'chats', f);
  assert.equal(result.state, 'ok', JSON.stringify(result));
  assert.equal(JSON.parse(receipt).pid, child.pid);
  assert.equal(existsSync(lock), false);
});
test('a live setup holds its lock and concurrent changes leave it alone', async t => {
  const f = fixture(t);
  let entered, release;
  const ready = new Promise(resolve => { entered = resolve; });
  const wait = new Promise(resolve => { release = resolve; });
  const first = changeSetup('fix', 'herdr', { ...f, prepare: async () => { entered(); await wait; return []; } });
  try {
    await ready;
    const result = await changeSetup('fix', 'chats', f);
    assert.match(result.problem.text, /Another setup change is running/);
    assert.equal(existsSync(join(f.home, '.claude/settings.json')), false);
    assert.equal(JSON.parse(readFileSync(join(f.home, '.agent-bus/setup-check.lock'), 'utf8')).pid, process.pid);
  } finally { release(); await first; }
  assert.equal(existsSync(join(f.home, '.agent-bus/setup-check.lock')), false);
});

test('an old empty lock from the previous setup version can be reclaimed', async t => {
  const f = fixture(t), bus = join(f.home, '.agent-bus');
  mkdirSync(bus);
  const lock = join(bus, 'setup-check.lock');
  writeFileSync(lock, '');
  const old = new Date(Date.now() - 5000); utimesSync(lock, old, old);
  assert.equal((await changeSetup('fix', 'chats', f)).state, 'ok');
  assert.equal(existsSync(lock), false);
});
test('an unavailable remote hub or a server failure does not request an invitation', async () => {
  const options = enrollment(async () => { throw new Error('offline'); });
  await assert.rejects(setupWakeIdentity({ ...options, hub: 'https://hub.example.invalid' }), error => {
    assert.match(error.message, /could not be reached/); assert.doesNotMatch(error.message, /invite/); return true;
  });
  await assert.rejects(setupWakeIdentity(enrollment(async () => ({ ok: false, status: 503 }))), error => {
    assert.match(error.message, /503/); assert.doesNotMatch(error.message, /invite/); return true;
  });
});
test('an empty setup lists Node and Trantor before the session keeper', async t => {
  const f = fixture(t);
  const report = await checkSetup({ ...f, found: { claude: null, codex: null, herdr: null, node: null, trantor: null } });
  assert.deepEqual(report.rows.filter(r => r.group === 'needed').map(r => r.id), ['node', 'trantor', 'herdr']);
});
