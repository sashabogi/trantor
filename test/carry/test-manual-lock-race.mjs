// #17754: forced unlock during an active restore is outside G2; detected removal must stop all writes.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync, readFileSync, rmSync} from 'node:fs';
import {cloned, started, saved, PROJECT} from './_world.mjs';
import {fault} from './_fault.mjs';
import {recoverCarry} from '../../lib/carry.mjs';

for (const action of ['restoreCarry']) for (const point of ['before-ref', 'during-ref', 'before-rename']) for (const replacement of [false, true]) {
  test(`${action}: active lock ${replacement ? 'replacement' : 'removal'} ${point} stops without cleanup or index overwrite`, async () => {
    const {laptop: a, desk: b} = cloned(started()), old = b.git('rev-parse', 'HEAD');
    a.put('README.txt', 'incoming commit\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming'); await saved(a);
    if (action === 'recoverCarry') assert.equal((await fault(b, {
      match: `name === 'renameSync' && String(args[1]).endsWith('/carry/demo-app.json') && JSON.parse(fs.readFileSync(args[0], 'utf8')).journal?.step === 'head'`,
    })).killed, true);
    const result = await fault(b, {action, setup: `
      const original = cp.spawnSync; let hit = false, notice = '';
      const warn = console.error; console.error = (...args) => { notice += args.join(' '); warn(...args); };
      cp.spawnSync = (cmd, args, options) => {
        const local = args.includes(root), point = ${JSON.stringify(point)};
        const stateFile = ${JSON.stringify(b.bus + '/carry/demo-app.json')};
        const journal = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')).journal : null;
        const selected = !hit && journal?.step === 'head' && local && (point === 'before-ref'
          ? args.includes('rev-parse') && args.at(-1) === 'refs/heads/main'
          : point === 'during-ref' ? args.includes('update-ref') && args.includes('--stdin')
          : args.includes('symbolic-ref') && args.at(-1) === 'refs/heads/main');
        const remove = () => {
          hit = true;
          if (!/carry is working.*do not delete.*index.lock/i.test(notice)) throw new Error('missing held-lock warning');
          fs.unlinkSync(root + '/.git/index.lock');
          fs.writeFileSync(root + '/z', 'owner stages only z');
          const staged = original('git', ['-C', root, 'add', 'z'], {env: process.env, timeout: 10000});
          if (staged.status !== 0) throw new Error('owner could not stage');
          if (${replacement}) fs.writeFileSync(root + '/.git/index.lock', 'foreign replacement');
        };
        if (selected && point === 'during-ref') remove();
        const output = original(cmd, args, options);
        if (selected && point !== 'during-ref') remove();
        return output;
      };
      process.on('beforeExit', () => { if (!hit) throw new Error('fault point was not reached'); });
    `});
    assert.equal(result.status, 'decision', result.message);
    assert.match(result.message, /lock was removed or replaced while the restore was running/);
    assert.match(result.message, /trantor carry recover demo-app/);
    assert.equal(result.verified, undefined);
    const statePath = b.bus + '/carry/' + PROJECT + '.json', state = JSON.parse(readFileSync(statePath));
    assert.equal(state.journal.step, 'head', 'stop must leave the journal for an offline recovery');
    assert.equal(existsSync(state.journal.prepared), true, 'stop must not clean up private files');
    assert.equal(existsSync(state.journal.temp), true);
    assert.equal(state.restoredAt, undefined, 'stop must not write a restore result');
    assert.equal(b.git('rev-parse', 'HEAD'), point === 'before-ref' ? old : a.git('rev-parse', 'HEAD'));
    assert.equal(b.git('show', ':README.txt'), 'hello', 'carry must not overwrite the owner index after removal');
    assert.equal(b.git('show', ':z'), 'owner stages only z');
    assert.equal(b.read('README.txt'), 'incoming commit\n');
    if (replacement) assert.equal(b.read('.git/index.lock'), 'foreign replacement');
    else assert.equal(b.has('.git/index.lock'), false);
    const recovered = await recoverCarry({project: PROJECT, env: b.env});
    assert.equal(recovered.status, replacement ? 'skipped' : 'fresh', recovered.message);
    if (replacement) {
      assert.equal(b.read('.git/index.lock'), 'foreign replacement'); rmSync(b.at('.git/index.lock'));
      assert.equal((await recoverCarry({project: PROJECT, env: b.env})).status, 'fresh');
    }
    assert.equal((await recoverCarry({project: PROJECT, env: b.env})).status, 'ok');
    if (point === 'before-ref') {
      b.git('commit', '-qm', 'only z');
      assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
    }
  });
}
