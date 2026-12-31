import '../isolate-bus.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { drillEnv } from '../drill-env.mjs';
import { buildDiskReport, formatHuman } from '../../lib/disk.mjs';
import { DiskProgress, DiskScanYield } from '../../lib/disk-progress.mjs';

function fixture(t, files = 24) {
  const home = fs.mkdtempSync(join(tmpdir(), 'big-files-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const target = join(home, '.agent-bus/worktrees/sample/seat/target');
  const slow = join(home, '.colima');
  fs.mkdirSync(target, { recursive: true }); fs.mkdirSync(slow);
  fs.writeFileSync(join(target, 'result.o'), 'output');
  for (let i = 0; i < files; i++) fs.writeFileSync(join(slow, `${i}.o`), 'data');
  const large = join(slow, 'large.img');
  fs.writeFileSync(large, ''); fs.truncateSync(large, 2 * 1024 ** 3);
  return { home, target, slow, large };
}
const options = home => ({ home, now: Date.now() + 3 * 86400000,
  referenceText: new Map([['sample', '']]), nativeLinux: false, cwds: () => [],
  exec: () => ({ status: 0, stdout: '' }) });

test('a slow bigFiles root publishes the validated plan immediately and resumes to completion', t => {
  const { home, target, slow, large } = fixture(t);
  let ticks = 1, report;
  const visits = new Map();
  const io = { ...fs, lstatSync: path => {
    if (path.startsWith(slow + '/')) { ticks += 25; visits.set(path, (visits.get(path) || 0) + 1); }
    return fs.lstatSync(path);
  } };
  for (let run = 0; run < 30; run++) {
    const checkpoint = new DiskProgress({ fs, home, now: () => ticks, sliceMs: 50 });
    try { report = buildDiskReport({ ...options(home), fs: io, checkpoint }); }
    catch (error) { assert.ok(error instanceof DiskScanYield); report = checkpoint.partial(); }
    assert.ok(report.plan.some(row => row.path === target), 'the first run finishing the other steps must publish the plan');
    assert.ok(report.progress.finishedSteps.includes('validation'));
    if (!report.partial) break;
    assert.equal(report.bigFilesPending, true);
    assert.match(formatHuman(report), /still looking for large files/);
    assert.match(formatHuman(report), /safe tier would delete/);
    const cached = JSON.parse(fs.readFileSync(join(home, '.agent-bus/disk-report.json')));
    assert.deepEqual(cached.plan, report.plan, 'a yielded sweep must not overwrite the plan with an empty partial report');
  }
  assert.equal(report.partial, undefined, 'the optional sweep eventually finishes');
  assert.ok(report.bigFiles.some(row => row.path === large));
  assert.ok([...visits.values()].every(count => count === 1), 'completed entries are not rescanned');
});

test('every slow filesystem run yields within its slice plus ten seconds', t => {
  const { home, slow } = fixture(t, 300);
  let ticks = 1;
  const io = { ...fs, lstatSync: path => { if (path.startsWith(slow + '/')) ticks += 75; return fs.lstatSync(path); } };
  let finished = false;
  for (let run = 0; run < 40 && !finished; run++) {
    const start = ticks, checkpoint = new DiskProgress({ fs, home, now: () => ticks, sliceMs: 1000 });
    try { checkpoint.measure(io, slow); finished = true; }
    catch (error) { assert.ok(error instanceof DiskScanYield); }
    assert.ok(ticks - start <= 11000, `run ${run} took ${ticks - start}ms for a 1000ms slice`);
  }
  assert.equal(finished, true);
});

test('wall-clock slow reads return near the limit and resume the next entry', t => {
  const { home, slow } = fixture(t, 300);
  const wait = new Int32Array(new SharedArrayBuffer(4)), visits = new Map();
  const io = { ...fs, lstatSync: path => {
    if (path.startsWith(slow + '/')) {
      Atomics.wait(wait, 0, 0, 60);
      visits.set(path, (visits.get(path) || 0) + 1);
    }
    return fs.lstatSync(path);
  } };
  for (let run = 0; run < 3; run++) {
    const start = performance.now(), checkpoint = new DiskProgress({ fs, home, sliceMs: 100 });
    assert.throws(() => checkpoint.measure(io, slow), DiskScanYield);
    const elapsed = performance.now() - start;
    assert.ok(elapsed <= 10100, `run ${run}: ${elapsed.toFixed(1)}ms`);
    t.diagnostic(`wall-clock run ${run}: ${elapsed.toFixed(1)}ms for 100ms slice`);
  }
  assert.ok(visits.size >= 3);
  assert.ok([...visits.values()].every(count => count === 1));
});

test('refresh-cache CLI keeps the plan and unfinished cursor across separate processes', t => {
  const { home, target, slow } = fixture(t, 300);
  const checkpoint = new DiskProgress({ fs, home });
  buildDiskReport({ ...options(home), fs, checkpoint });
  delete checkpoint.state.stages.bigFiles;
  delete checkpoint.state.sizes[`${slow}:false`];
  delete checkpoint.state.report;
  checkpoint.save();
  const preload = join(home, 'slow-fs.mjs');
  fs.writeFileSync(preload, `import fs from 'node:fs';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
let delay = 0;
const now = Date.now, stat = fs.lstatSync;
Date.now = () => now() + delay;
fs.lstatSync = (path, ...args) => {
  if (String(path).startsWith(${JSON.stringify(slow + '/')})) delay += 1000;
  return stat(path, ...args);
};
childProcess.spawnSync = () => ({ status: 0, stdout: '', stderr: '' });
syncBuiltinESMExports();
`);
  const cli = new URL('../../bin/disk.mjs', import.meta.url).pathname;
  const env = drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), RELAY_DATA_DIR: join(home, '.agent-bus'),
    PATH: '/nonexistent', TRANTOR_NO_KEYCHAIN: '1', TRANTOR_SECRETS_BACKEND: 'file' });
  let completed = false, previousFiles = 0;
  for (let run = 0; run < 6; run++) {
    const child = spawnSync(process.execPath, ['--import', preload, cli, '--refresh-cache'], { env, encoding: 'utf8', timeout: 10000 });
    assert.equal(child.status, 0, child.stderr);
    const state = JSON.parse(fs.readFileSync(checkpoint.path));
    const report = JSON.parse(fs.readFileSync(join(home, '.agent-bus/disk-report.json')));
    assert.ok(report.plan.some(row => row.path === target));
    assert.equal(fs.existsSync(join(home, '.agent-bus/disk-scan.lock')), false);
    if (state.complete) { assert.ok(!report.partial); completed = true; break; }
    assert.equal(report.bigFilesPending, true);
    assert.ok(state.active.result.files > previousFiles, 'each process resumes instead of resetting the sweep');
    previousFiles = state.active.result.files;
  }
  assert.equal(completed, true);
  assert.ok(fs.existsSync(target), 'preview never removes output');
});
