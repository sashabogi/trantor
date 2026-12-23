// #17754: kill the actual Git executable at each observed call, then recover without checkout writes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rmSync} from 'node:fs';
import {started, cloned, saved, visible, PROJECT} from './_world.mjs';
import {fault} from './_fault.mjs';
import {recoverCarry} from '../../lib/carry.mjs';
const calls = "name === 'spawnSync' && (args[0] === 'git' || args[0].endsWith('/git'))";
const files = b => Object.fromEntries(Object.entries(visible(b)).filter(([path]) => !path.startsWith('.git')));
async function fixture() {
  const w = cloned(started()), a = w.laptop;
  a.put('README.txt', 'incoming commit\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming');
  rmSync(a.at('src'), {recursive: true}); a.put('src', 'folder became a file'); a.put('new', 'incoming draft');
  await saved(a); return w.desk;
}
test('review4: kill Git at every restore call; recovery preserves all files and owner-only commits',
  {timeout: 1200000, skip: process.platform !== 'linux' && 'ptrace drill requires Linux'}, async t => {
    const trace = await fault(await fixture(), {match: calls, effect: 'trace'});
    assert.equal(trace.status, 'restored', trace.message);
    for (let occurrence = 1; occurrence <= trace.trace.length; occurrence++) {
      const b = await fixture();
      const stopped = await fault(b, {match: calls, occurrence, effect: 'gitkill'});
      assert.equal(stopped.gitKilled, true, 'real Git kill at call ' + occurrence);
      b.put('README.txt', 'owner after Git stopped');
      const before = files(b);
      const result = await recoverCarry({project: PROJECT, env: b.env});
      assert.ok(['fresh', 'decision', 'ok'].includes(result.status), result.message);
      assert.deepEqual(files(b), before, 'G8 at Git call ' + occurrence);
      assert.equal(b.has('.git/index.lock'), false, 'owned lock after call ' + occurrence);
      b.git('fsck', '--no-dangling'); b.put('z', 'only staged'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
      assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
      if (occurrence % 20 === 0) console.log('real Git kill calls checked: ' + occurrence);
    }
    t.diagnostic(trace.trace.length + ' actual Git executable kills');
  });

test('review4: kill Git at every recovery call; a later recovery still changes no checkout file',
  {timeout: 1200000, skip: process.platform !== 'linux' && 'ptrace drill requires Linux'}, async t => {
    const interrupted = async () => {
      const b = await fixture();
      const match = "name === 'spawnSync' && args[1].includes('symbolic-ref') && args[1].includes(root) && args[1].includes('refs/heads/main')";
      assert.equal((await fault(b, {match})).killed, true); return b;
    };
    const trace = await fault(await interrupted(), {action: 'recoverCarry', match: calls, effect: 'trace'});
    assert.equal(trace.status, 'fresh', trace.message);
    for (let occurrence = 1; occurrence <= trace.trace.length; occurrence++) {
      const b = await interrupted(), before = files(b);
      const stopped = await fault(b, {action: 'recoverCarry', match: calls, occurrence, effect: 'gitkill'});
      assert.equal(stopped.gitKilled, true, 'real recovery Git kill at call ' + occurrence);
      assert.deepEqual(files(b), before);
      await recoverCarry({project: PROJECT, env: b.env});
      assert.deepEqual(files(b), before); assert.equal(b.has('.git/index.lock'), false);
      b.put('z', 'only staged'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
      assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
      b.git('fsck', '--no-dangling');
      if (occurrence % 20 === 0) console.log('real recovery Git kill calls checked: ' + occurrence);
    }
    t.diagnostic(trace.trace.length + ' actual recovery Git executable kills');
  });
