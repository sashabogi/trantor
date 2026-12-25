#!/usr/bin/env node
// #17965: the guardian measures what a process really holds, and ends what an ended run left.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Guardian } from '../../lib/guardian/rules.mjs';
import { linuxProcesses, markerEnvironment } from '../../lib/guardian/processes.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOUR = 3_600_000, MB = 1024 ** 2;
const row = (pid, ppid, env = {}, more = {}) =>
  ({ pid, ppid, start: `s${pid}`, startedAt: 0, rss: 50 * MB, command: 'node', env, ...more });
const seat = marks => ({ RELAY_SESSION: 'seat-a:example', TRANTOR_RUN_MARKS: marks });
const guardian = () => new Guardian({ now: () => HOUR, signal: () => {}, inspect: () => null });
const picked = async (rows, subject = guardian()) => (await subject.sample(rows)).selected
  .filter(tree => tree.reasons.includes('orphan of an ended run')).map(tree => tree.root.pid);

test('a small orphan of an ended seat turn counts after 10 minutes', async () => {
  assert.deepEqual(await picked([row(20, 1, seat('aa'))]), [20]);
  assert.deepEqual(await picked([row(20, 1, seat('aa'), { startedAt: HOUR - 599_000 })]), []);
});

test('a test run has no session, and its orphan still counts', async () => {
  assert.deepEqual(await picked([row(20, 1, { TRANTOR_RUN_MARKS: 'aa' })]), [20]);
});

test('a detached process of a run that is still going is left alone', async () => {
  const runner = row(10, 1), turn = row(11, 10, seat('aa'));
  assert.deepEqual(await picked([runner, turn, row(20, 1, seat('aa'))]), []);
  // The run inside the turn has ended, the turn has not.
  assert.deepEqual(await picked([runner, turn, row(20, 1, seat('aa,bb'))]), [20]);
});

test('an orphan tree of an ended run does not keep that run alive', async () => {
  assert.deepEqual(await picked([row(20, 1, seat('aa')), row(21, 20, seat('aa'))]), [20]);
});

test('protected programs stay protected', async () => {
  assert.deepEqual(await picked([row(20, 1, seat('aa'), { command: 'claude' })]), []);
});

test('the run is remembered when a later sample no longer reads the environment', async () => {
  const subject = guardian();
  await picked([row(20, 1, seat('aa'))], subject);
  assert.deepEqual(await picked([row(20, 1)], subject), [20]);
  assert.equal(markerEnvironment('TRANTOR_RUN_MARKS=aa,bb\0').TRANTOR_RUN_MARKS, 'aa,bb');
});

test('Linux counts what was swapped out', t => {
  mkdirSync(join(ROOT, '.agent-bus-out'), { recursive: true });
  const proc = mkdtempSync(join(ROOT, '.agent-bus-out', 'proc-'));
  t.after(() => rmSync(proc, { recursive: true, force: true }));
  mkdirSync(join(proc, '42'));
  writeFileSync(join(proc, 'stat'), 'btime 1000\n');
  writeFileSync(join(proc, '42', 'stat'), `42 (node) S 1 ${'0 '.repeat(17)}500 0 10 0`);
  writeFileSync(join(proc, '42', 'status'), 'Name:\tnode\nVmSwap:\t    2048 kB\n');
  writeFileSync(join(proc, '42', 'cmdline'), 'node\0');
  writeFileSync(join(proc, '42', 'environ'), '');
  const [got] = linuxProcesses({ proc, uid: 0, command: (_, args) => args[0] === 'CLK_TCK' ? '100' : '4096' });
  assert.equal(got.rss, 10 * 4096 + 2048 * 1024);
});

test('macOS reports the physical footprint', { skip: process.platform !== 'darwin' }, () => {
  const helper = JSON.stringify(join(ROOT, 'lib/guardian/mac-processes.py'));
  execFileSync('python3', ['-I', '-c', `import importlib.util, os
spec=importlib.util.spec_from_file_location('guardian', ${helper})
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)
assert m.c.sizeof(m.RusageInfo)==96
lib=m.c.CDLL('/usr/lib/libproc.dylib')
assert m.footprint(lib, os.getpid()) > 1024 * 1024
assert m.footprint(lib, 0x7ffffff0) is None
`]);
});
