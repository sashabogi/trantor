// #17754: interrupted Git operations retain both snapshots and never expose an old index under a new HEAD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { started, cloned, saved, visible } from './_world.mjs';
import { fault, steps } from './_fault.mjs';
import { recoverCarry } from '../../lib/carry.mjs';
const moves = `name === 'spawnSync' && (args[0] === 'git' || args[0].endsWith('/git'))`;
const applying = `name === 'spawnSync' && args[1]?.includes('read-tree') && args[1]?.includes('-u')`;
async function fixture() {
  const w = cloned(started()), a = w.laptop;
  a.put('README.txt', 'incoming commit\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming');
  rmSync(a.at('src'), { recursive: true }); a.put('src', 'folder became a file\n');
  a.put('new.txt', 'incoming draft\n'); await saved(a); return w;
}
const files = b => Object.fromEntries(Object.entries(visible(b)).filter(([path]) => !path.startsWith('.git')));
async function recoverUnchanged(b) {
  const before = files(b);
  const row = await recoverCarry({project: 'demo-app', env: b.env});
  assert.deepEqual(files(b), before, 'G8: recovery must not change any byte, mode or link');
  return row;
}
async function check(b, result) {
  assert.ok(['fresh', 'decision', 'ok'].includes(result.status), JSON.stringify(result));
  assert.equal(existsSync(b.at('.git/index.lock')), false);
  assert.equal(b.git('fsck', '--no-dangling'), '');
  b.put('z', 'only owner stage\n'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
  assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
}
test('review3 5: kill before and after every restore Git call; every offline retry permits a correct commit', { timeout: 1800000 }, async t => {
  const probe = await fixture(), trace = await fault(probe.desk, { match: moves, effect: 'trace' });
  assert.equal(trace.status, 'restored', trace.message);
  t.diagnostic(`${trace.trace.length} Git boundaries, before and after`);
  for (const occurrence of steps(trace.trace.length)) {
    for (const after of [false, true]) {
      const w = await fixture(), b = w.desk;
      assert.equal((await fault(b, { match: moves, occurrence, after })).killed, true);
      await check(b, await recoverUnchanged(b));
    }
    if (occurrence % 20 === 0) t.diagnostic(`checked ${occurrence} Git calls`);
  }
});
