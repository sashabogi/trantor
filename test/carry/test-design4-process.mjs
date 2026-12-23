// #17754: an exec'd Git writer stays identifiable after carry dies; recovery must wait before returning.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate) {
  const end = Date.now() + 15000;
  while (!predicate()) { if (Date.now() > end) throw new Error('fixture did not reach its Git barrier'); await delay(10); }
}
async function fixture() {
  const w = started(), a = w.laptop;
  a.git('config', 'filter.slow.clean', 'cat'); a.git('config', 'filter.slow.smudge', 'cat');
  a.put('.gitattributes', '*.slow filter=slow\n'); a.put('x.slow', 'base\n');
  a.git('add', '.'); a.git('commit', '-qm', 'filter base'); a.git('push', '-q'); cloned(w);
  const b = w.desk, ready = join(b.home, 'ready'), release = join(b.home, 'release'), script = join(b.home, 'slow.cjs');
  fs.writeFileSync(script, `const fs = require('node:fs'); let input = [];
    process.stdin.on('data', data => input.push(data)); process.stdin.on('end', () => {
      if (!process.env.GIT_WORK_TREE && !fs.existsSync(${JSON.stringify(ready)})) {
        fs.writeFileSync(${JSON.stringify(ready)}, 'ready');
        while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
      process.stdout.write(Buffer.concat(input));
    });`);
  b.git('config', 'filter.slow.clean', 'cat'); b.git('config', 'filter.slow.smudge', `${process.execPath} ${script}`);
  a.put('x.slow', 'incoming\n'); a.git('add', '.'); a.git('commit', '-qm', 'incoming'); await saved(a);
  const start = action => {
    const cli = new URL('../../bin/carry.mjs', import.meta.url).pathname;
    const child = spawn(process.execPath, [cli, action, PROJECT, '--quiet', '--json'], {env: b.env});
    let out = '', err = '', exited = false;
    child.stdout.on('data', data => { out += data; }); child.stderr.on('data', data => { err += data; });
    child.on('exit', () => { exited = true; });
    const done = once(child, 'close');
    return {child, done, exited: () => exited, result: () => JSON.parse(out).projects[0], diagnostics: () => err + out};
  };
  return {b, ready, release, start};
}
for (const killed of ['carry', 'git']) test(`review4 3: killing ${killed} cannot leave a writer behind recovery`, {timeout: 30000}, async () => {
  const {b, ready, release, start} = await fixture();
  const running = start('restore'); let recovery;
  try {
    await waitFor(() => fs.existsSync(ready));
    if (killed === 'carry') {
      const exited = once(running.child, 'exit'); running.child.kill('SIGKILL'); await exited;
      recovery = start('recover');
      await delay(3000);
      assert.equal(recovery.exited(), false, recovery.diagnostics());
    } else {
      const pointer = JSON.parse(fs.readFileSync(join(b.bus, 'carry', PROJECT + '.json'))).journal;
      assert.ok(pointer.file, 'Git ownership must be in a journal in the Git directory');
      const journal = JSON.parse(fs.readFileSync(pointer.file));
      assert.ok(journal.child?.pid && journal.child.start, 'Git PID and start must be durable before execution');
      process.kill(journal.child.pid, 'SIGKILL');
    }
    fs.writeFileSync(release, 'go'); await running.done;
    if (!recovery) recovery = start('recover');
    await recovery.done;
    b.put('x.slow', 'owner after recovery'); await delay(200);
    assert.equal(b.read('x.slow'), 'owner after recovery'); assert.equal(b.has('.git/index.lock'), false);
    b.put('z', 'only staged'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
    assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
    b.git('fsck', '--no-reflogs');
  } finally {
    fs.writeFileSync(release, 'go');
    await Promise.all([running.done, recovery?.done]);
  }
});

test('review4 3: recovery stops a stuck Git group and releases the owned index lock', {timeout: 30000}, async () => {
  const {b, ready, release, start} = await fixture();
  const running = start('restore'); let recovery;
  try {
    await waitFor(() => fs.existsSync(ready));
    const exited = once(running.child, 'exit'); running.child.kill('SIGKILL'); await exited;
    recovery = start('recover'); await recovery.done;
    assert.equal(recovery.result().status, 'fresh', recovery.diagnostics());
    assert.equal(b.has('.git/index.lock'), false);
    await running.done;
    b.put('x.slow', 'owner after stopped Git'); await delay(200);
    assert.equal(b.read('x.slow'), 'owner after stopped Git');
    b.put('z', 'only staged'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
    assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
  } finally {
    fs.writeFileSync(release, 'go'); await Promise.all([running.done, recovery?.done]);
  }
});

test('review6 F3: state retains the live Git identity when both journal files are damaged', {timeout: 30000}, async () => {
  const {b, ready, release, start} = await fixture();
  const running = start('restore'); let recovery;
  try {
    await waitFor(() => fs.existsSync(ready));
    const pointer = JSON.parse(fs.readFileSync(join(b.bus, 'carry', PROJECT + '.json'))).journal;
    const journal = JSON.parse(fs.readFileSync(pointer.file));
    assert.deepEqual(pointer.child, journal.child, 'state must identify the Git process before it can write checkout files');
    const exited = once(running.child, 'exit'); running.child.kill('SIGKILL'); await exited;
    fs.writeFileSync(pointer.file, ''); fs.writeFileSync(pointer.file + '.copy', '');
    recovery = start('recover');
    await delay(1000);
    assert.equal(recovery.exited(), false, recovery.diagnostics());
    fs.writeFileSync(release, 'go');
    await recovery.done;
    assert.equal(recovery.result().status, 'fresh', recovery.diagnostics());
    assert.equal(b.has('.git/index.lock'), false);
    b.put('x.slow', 'owner after recovery'); await delay(200);
    assert.equal(b.read('x.slow'), 'owner after recovery');
  } finally {
    fs.writeFileSync(release, 'go');
    await Promise.all([running.done, recovery?.done]);
  }
});
