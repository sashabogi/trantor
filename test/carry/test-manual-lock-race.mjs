// #17754 G2: the permitted manual-unlock exception begins after HEAD moves.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {cloned, started, saved} from './_world.mjs';
import {fault} from './_fault.mjs';

test('G2: removing the lock before HEAD moves must not let the next commit revert incoming work', async () => {
  const {laptop: a, desk: b} = cloned(started());
  a.put('README.txt', 'incoming commit\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming'); await saved(a);
  await fault(b, {setup: `
    const original = cp.spawnSync; let hit = false;
    cp.spawnSync = (cmd, args, options) => {
      const movingHead = !hit && args.includes(root) && args.includes('update-ref') && args.includes('--stdin');
      if (movingHead) {
        hit = true;
        fs.unlinkSync(root + '/.git/index.lock');
        fs.writeFileSync(root + '/z', 'owner stages only z');
        const staged = original('git', ['-C', root, 'add', 'z'], {env: process.env, timeout: 10000});
        if (staged.status !== 0) throw new Error('owner could not stage');
      }
      const result = original(cmd, args, options);
      if (movingHead) {
        const committed = original('git', ['-C', root, 'commit', '-qm', 'only z'], {env: process.env, timeout: 10000});
        if (committed.status !== 0) throw new Error('owner commit refused');
      }
      return result;
    };
  `});
  assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
  assert.equal(b.git('show', 'HEAD:README.txt'), 'incoming commit');
});
