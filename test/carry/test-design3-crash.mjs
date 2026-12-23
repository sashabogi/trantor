// #17754: interrupted Git operations retain both snapshots and never expose an old index under a new HEAD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { started, cloned, saved, visible } from './_world.mjs';
import { fault } from './_fault.mjs';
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
  for (let occurrence = 1; occurrence <= trace.trace.length; occurrence++) {
    for (const after of [false, true]) {
      const w = await fixture(), b = w.desk;
      assert.equal((await fault(b, { match: moves, occurrence, after })).killed, true);
      await check(b, await recoverUnchanged(b));
    }
    if (occurrence % 20 === 0) t.diagnostic(`checked ${occurrence} Git calls`);
  }
});
test('review3 5: second kill at every recovery Git call, including folder-to-file transitions', { timeout: 1800000 }, async t => {
  const probe = await fixture(); await fault(probe.desk, { match: applying });
  const trace = await fault(probe.desk, { action: 'recoverCarry', match: moves, effect: 'trace' });
  assert.equal(trace.status, 'fresh', trace.message);
  t.diagnostic(`${trace.trace.length} second-kill Git boundaries`);
  for (let occurrence = 1; occurrence <= trace.trace.length; occurrence++) {
    const w = await fixture(); await fault(w.desk, { match: applying });
    assert.equal((await fault(w.desk, { action: 'recoverCarry', match: moves, occurrence })).killed, true);
    await check(w.desk, await recoverUnchanged(w.desk));
    if (occurrence % 20 === 0) t.diagnostic(`checked ${occurrence} recovery calls`);
  }
});
for (const change of ['edit', 'delete-private-index', 'foreign-lock', 'owner-commit']) {
  test(`review3 5 6: interruption followed by ${change} ends once and retains owner state`, async () => {
    const w = await fixture(), b = w.desk;
    assert.equal((await fault(b, { match: applying })).killed, true);
    if (change === 'edit') b.put('README.txt', 'late owner bytes\n');
    if (change === 'delete-private-index') {
      const state = JSON.parse(readFileSync(b.bus + '/carry/demo-app.json'));
      rmSync(state.journal.temp, { force: true });
    }
    if (change === 'foreign-lock' || change === 'owner-commit') rmSync(b.at('.git/index.lock'));
    if (change === 'foreign-lock') writeFileSync(b.at('.git/index.lock'), 'foreign');
    if (change === 'owner-commit') { b.put('z', 'own\n'); b.git('add', 'z'); b.git('commit', '-qm', 'owner'); assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z'); }
    const result = await recoverCarry({ project: 'demo-app', env: b.env });
    assert.ok(['decision', 'fresh', 'skipped'].includes(result.status), result.message);
    if (change === 'foreign-lock') { assert.equal(readFileSync(b.at('.git/index.lock'), 'utf8'), 'foreign'); rmSync(b.at('.git/index.lock')); }
    if (change === 'edit') assert.equal(b.read('README.txt'), 'late owner bytes\n');
    assert.equal(existsSync(b.at('.git/index.lock')), false);
    const again = await recoverCarry({ project: 'demo-app', env: b.env });
    assert.equal(again.status, change === 'foreign-lock' ? 'fresh' : 'ok', again.message);
    if (change === 'foreign-lock') assert.equal((await recoverCarry({project: 'demo-app', env: b.env})).status, 'ok');
  });
}
