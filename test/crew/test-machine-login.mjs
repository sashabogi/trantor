import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
const root = new URL('../../', import.meta.url).pathname;
const source = readFileSync(join(root, 'desktop/src-tauri/src/machine_flow.rs'), 'utf8');
// Execute the remote Node program embedded in the Rust command, using only a fake login.
const template = /let script = format!\(r#"([\s\S]*?)"#\);/.exec(source)?.[1];
assert(template, 'remote login must own a deadline');
function fixture(t, body, timeout = 600000) {
  const out = join(root, '.agent-bus-out'); mkdirSync(out, { recursive: true });
  const dir = mkdtempSync(join(out, 'remote-login-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'fake.cjs'), result = join(dir, 'credentials');
  writeFileSync(script, `const fs=require('node:fs'); const result=${JSON.stringify(result)}; ${body}`);
  const command = `${process.execPath} ${script}`;
  const program = template.replaceAll('{{', '{').replaceAll('}}', '}').replace('{login}', command).replace('600000', String(timeout));
  const child = spawn(process.execPath, ['-e', program], { stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; }); child.stderr.on('data', data => { output += data; });
  const ended = new Promise(resolve => child.once('close', code => resolve(code)));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGHUP'); await ended; });
  return { child, ended, result, output: () => output };
}
test('remote login persists six seconds beyond the browser step and then exits', { timeout: 12000 }, async t => {
  const w = fixture(t, "console.log('Browser step complete'); setTimeout(()=>fs.writeFileSync(result,'{}'),6000)");
  assert.equal(await w.ended, 0);
  assert(existsSync(w.result)); assert.match(w.output(), /Browser step complete/);
});
test('remote login failure retains its error and exit code', { timeout: 5000 }, async t => {
  const w = fixture(t, "console.error('The fake provider refused sign-in.'); process.exit(3)");
  assert.equal(await w.ended, 3); assert.match(w.output(), /fake provider refused/);
});
test('remote login deadline reaps a never ending command', { timeout: 5000 }, async t => {
  const w = fixture(t, "setInterval(()=>{},1000)", 200);
  assert.equal(await w.ended, 1); assert.match(w.output(), /ten minutes/);
});
test('a closing SSH session stops the remote command', { timeout: 5000 }, async t => {
  const w = fixture(t, "console.log('READY'); setInterval(()=>{},1000)");
  await new Promise(resolve => w.child.stdout.on('data', data => { if (String(data).includes('READY')) resolve(); }));
  w.child.kill('SIGHUP');
  assert.equal(await w.ended, 1);
});
