import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { groupCommand } from '../../lib/group-command.mjs';
import { agyProbe } from '../../lib/agy-cli.mjs';
import { command } from '../../lib/discovery/common.mjs';
import { discover } from '../../lib/discovery/agy.mjs';

// A stand-in agy: starts a helper, writes down its pid, answers and exits without stopping it.
function standIn(t, body) {
  const dir = mkdtempSync(join(tmpdir(), 'group-command-'));
  const pids = join(dir, 'pids');
  writeFileSync(pids, '');
  writeFileSync(join(dir, 'agy'), `#!/bin/bash\n${body}\n`);
  chmodSync(join(dir, 'agy'), 0o755);
  const helpers = () => readFileSync(pids, 'utf8').split('\n').filter(Boolean).map(Number);
  t.after(() => {
    for (const pid of helpers()) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
    rmSync(dir, { recursive: true, force: true });
  });
  return { helpers, env: { PATH: `${dir}:/usr/bin:/bin`, PIDS: pids } };
}
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function gone(pids) {
  for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise(r => { setTimeout(r, 50); });
  return !pids.some(alive);
}
const HELPER = 'sleep 300 >/dev/null 2>&1 & echo $! >> "$PIDS"';

test('the usage check leaves no helper of agy running', async t => {
  const fake = standIn(t, `${HELPER}\necho '{}'`);
  const row = await agyProbe(fake.env);
  assert.equal(row.signedIn, true);
  assert.equal(fake.helpers().length, 2);
  assert.ok(await gone(fake.helpers()));
});
test('the model list leaves no helper of agy running', async t => {
  const fake = standIn(t, `${HELPER}\necho 'gemini-4-neon-high    Gemini Neon (High)'`);
  const row = await discover({ now: 0, env: fake.env, timeoutMs: 8000, command });
  assert.equal(row.models[0].id, 'gemini-4-neon-high');
  assert.equal(fake.helpers().length, 1);
  assert.ok(await gone(fake.helpers()));
});
test('a helper that ignores the polite signal and holds the pipe is ended, the answer is kept', async t => {
  const fake = standIn(t, `(trap '' TERM; while :; do sleep 1; done) & echo $! >> "$PIDS"\necho answer\nexit 3`);
  const result = await groupCommand('agy', [], { env: fake.env });
  assert.equal(result.status, 3);
  assert.equal(result.stdout, 'answer\n');
  assert.equal(result.error, null);
  assert.ok(await gone(fake.helpers()));
});
test('a command over its time is ended with its helpers', async t => {
  const fake = standIn(t, `${HELPER}\nsleep 300`);
  const result = await groupCommand('agy', [], { env: fake.env, timeout: 1500 });
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.ok(await gone(fake.helpers()));
});
test('a missing command keeps its reason', async () => {
  const result = await groupCommand('agy', [], { env: { PATH: '/nonexistent' } });
  assert.equal(result.error.code, 'ENOENT');
  assert.equal((await agyProbe({ PATH: '/nonexistent' })).reason, 'not_installed');
});
