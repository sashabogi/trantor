// #17754: bounded launch cost and durable identity at the writer's first instruction.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';
import {gitProcess} from '../../lib/carry/process.mjs';
import {gitBinary} from '../../lib/carry/git.mjs';
import {writeJournal, processStart} from '../../lib/carry/journal.mjs';
import {writeState, readState} from '../../lib/carry/store.mjs';

test('tiny restore tracks only checkout, ref and object import writers', async t => {
  const {laptop: a, desk: b} = cloned(started());
  a.put('README.txt', 'incoming\n'); a.git('add', '.'); a.git('commit', '-qm', 'incoming'); await saved(a);
  const run = gitProcess.spawnSync, writers = [], all = [], begin = performance.now();
  gitProcess.spawnSync = (command, args, options) => {
    all.push(command);
    if (options.journal) writers.push(args);
    return run(command, args, options);
  };
  try {
    assert.equal((await b.restore()).status, 'restored');
    assert.equal(b.read('README.txt'), 'incoming\n');
    assert.deepEqual(writers.map(args => args.find(arg => ['fetch', 'read-tree', 'update-ref', 'symbolic-ref'].includes(arg))),
      ['fetch', 'read-tree', 'update-ref', 'symbolic-ref']);
    assert.equal(new Set(all).size, 1, 'every Git call uses the same resolved executable');
    assert.ok(all[0].startsWith('/'));
    t.diagnostic(`${all.length} Git calls, ${writers.length} tracked writers, ${Math.round(performance.now() - begin)} ms`);
  } finally { gitProcess.spawnSync = run; }
});

function journalFixture() {
  const {laptop: a} = started();
  const j = {file: a.at('.git/carry-fixture.json'), project: PROJECT, gitDir: a.at('.git'), inode: 'fixture', incoming: {workCommit: 'x'}};
  fs.mkdirSync(join(a.bus, 'carry'), {recursive: true});
  writeJournal(j); writeState(a.env, PROJECT, {journal: j});
  return {a, j, options: {env: a.env, journal: j.file, timeout: 10000, maxBuffer: 1024 * 1024}};
}
test('the writer sees matching durable identities in both journals and state before writing', () => {
  const {a, j, options} = journalFixture();
  const source = `const fs=require('node:fs'); const read=p=>JSON.parse(fs.readFileSync(p));
    const j=read(process.argv[1]); const copy=read(process.argv[1]+'.copy');
    const state=read(process.argv[2]);
    if(j.child.pid!==process.pid || JSON.stringify(j.child)!==JSON.stringify(copy.child)
      || JSON.stringify(j.child)!==JSON.stringify(state.journal.child)) process.exit(2);
    fs.writeFileSync(process.argv[3], 'written'); process.stdout.write('ready');`;
  const result = gitProcess.spawnSync(process.execPath, ['-e', source, j.file, join(a.bus, 'carry', PROJECT + '.json'), a.at('writer')], options);
  assert.equal(result.status, 0, String(result.stderr));
  assert.equal(String(result.stdout), 'ready');
  assert.equal(a.read('writer'), 'written');
  assert.equal(processStart(readState(a.env, PROJECT).journal.child.pid), null);
});
for (const boundary of ['journal', 'copy', 'state']) test(`a failed durable ${boundary} write never releases the writer`, () => {
  const {a, options} = journalFixture(), write = fs.writeFileSync;
  fs.writeFileSync = (file, data, ...args) => {
    const path = String(file), selected = boundary === 'journal' ? path.includes('carry-fixture.json.') && path.endsWith('.tmp')
      : boundary === 'copy' ? path.endsWith('.copy') : path.includes(PROJECT + '.json.');
    if (selected) throw Object.assign(new Error('simulated full disk'), {code: 'ENOSPC'});
    return write(file, data, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => gitProcess.spawnSync(process.execPath,
      ['-e', 'require("node:fs").writeFileSync(process.argv[1],"bad")', a.at('writer')], options), /full disk/);
    assert.equal(a.has('writer'), false);
  } finally { fs.writeFileSync = write; syncBuiltinESMExports(); }
});

test('Darwin resolves the Apple shim once and keeps a custom PATH Git', () => {
  const spawn = cp.spawnSync, calls = [], env = {...process.env, PATH: '/usr/bin:/bin', DEVELOPER_DIR: '/fixture/sdk'};
  cp.spawnSync = (command, args) => { calls.push([command, args]); return {status: 0, stdout: '/fixture/tools/git\n'}; };
  syncBuiltinESMExports();
  try {
    assert.equal(gitBinary(env, 'darwin'), '/fixture/tools/git');
    assert.equal(gitBinary({...env}, 'darwin'), '/fixture/tools/git');
    assert.deepEqual(calls, [['/usr/bin/xcrun', ['--find', 'git']]]);
    const {laptop: a} = started(), dir = join(a.home, 'bin');
    fs.mkdirSync(dir); fs.writeFileSync(join(dir, 'git'), '#!/bin/sh\nexit 0\n', {mode: 0o755});
    assert.equal(gitBinary({...env, PATH: dir + ':' + env.PATH}, 'darwin'), join(dir, 'git'));
    assert.equal(calls.length, 1);
  } finally { cp.spawnSync = spawn; syncBuiltinESMExports(); }
});

for (const after of [false, true]) test(`parent death ${after ? 'after' : 'before'} recording a gated checkout writer cannot start it`, async () => {
  const {fault} = await import('./_fault.mjs');
  const {recoverCarry} = await import('../../lib/carry.mjs');
  const {laptop: a, desk: b} = cloned(started());
  a.put('README.txt', 'incoming commit\n'); a.git('add', '.'); a.git('commit', '-qm', 'incoming'); await saved(a);
  const match = "name === 'writeFileSync' && String(args[0]).includes('carry-') && String(args[0]).endsWith('.tmp')"
    + " && JSON.parse(args[1]).moving && JSON.parse(args[1]).child";
  const stopped = await fault(b, {match, after});
  assert.equal(stopped.killed, true);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(b.read('README.txt'), 'hello\n', 'EOF at the gate must never execute checkout');
  const result = await recoverCarry({project: PROJECT, env: b.env});
  assert.equal(result.status, 'fresh', result.message);
  assert.equal(b.read('README.txt'), 'hello\n');
  assert.equal(b.has('.git/index.lock'), false);
  b.git('fsck', '--no-dangling');
});
