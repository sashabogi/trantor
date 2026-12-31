import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { buildDiskReport, DAY, runClean } from '../../lib/disk.mjs';
import { pathActivity } from '../../lib/disk-processes.mjs';
import { hasAncestor, pathSet } from '../../lib/disk-paths.mjs';
import { DiskProgress } from '../../lib/disk-progress.mjs';

function savedReport(count) {
  const plan = Array.from({ length: count }, (_, i) => ({ type: 'scratch-entry', path: `/fixture/output/${i}/piece.o`, bytes: 1 }));
  const kept = Array.from({ length: count }, (_, i) => ({ path: `/fixture/personal/proof-${i}.txt`, bytes: 2, ageMs: i, reason: 'KEPT: person review required' }));
  const empty = () => ({ plan: [], kept: [], folders: [] });
  const stages = { seats: { ...empty(), seats: [], root: '/fixture' }, stale: { ...empty(), stale: [] }, nested: empty(),
    sharedCache: empty(), junk: { ...empty(), plan }, owned: empty(), external: { ...empty(), kept }, sessions: { ...empty(), rows: [] },
    runs: empty(), sims: empty(), docker: {}, hf: { models: [] }, claudeWorktrees: { rows: [] }, bigFiles: [], validation: { plan, kept: [] } };
  return buildDiskReport({ home: '/fixture', scratchRoots: [], exec: () => ({ status: 0, stdout: '' }),
    fs: { statfsSync: () => ({ bsize: 1, blocks: 100, bavail: 40 }), statSync: () => ({ size: 0 }) },
    checkpoint: { stage: name => stages[name], state: { stages }, publish() {}, partial: () => ({ progress: {} }) } });
}
if (process.argv.includes('--load-report')) {
  const start = performance.now(), report = savedReport(30000);
  console.log(JSON.stringify({ ms: performance.now() - start, planned: report.plan.length, kept: report.kept.length,
    keptBytes: report.kept.reduce((n, row) => n + row.bytes, 0) }));
  process.exit(0);
}

test('a resumed report with 30000 kept and 30000 planned files assembles within five seconds', t => {
  const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname, '--load-report'], { encoding: 'utf8', timeout: 8000 });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  const result = JSON.parse(child.stdout);
  assert.ok(result.ms < 5000, JSON.stringify(result));
  assert.equal(result.planned, 30000);
  assert.equal(result.kept, 1);
  assert.equal(result.keptBytes, 60000);
  t.diagnostic(JSON.stringify(result));
});

function fixture(t) {
  const out = new URL('../../.agent-bus-out/', import.meta.url); fs.mkdirSync(out, { recursive: true });
  const home = fs.mkdtempSync(join(out.pathname, 'report-scale-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, '.agent-bus/worktrees/sample/seat');
  fs.mkdirSync(worktree, { recursive: true });
  return { home, worktree, now: Date.now(), scratchRoots: [], fs: { ...fs, statfsSync: () => ({ bsize: 1024 ** 3, blocks: 500, bavail: 200 }) },
    exec: () => ({ status: 0, stdout: '' }), cwds: () => [], referenceText: new Map([['sample', '']]), log() {} };
}
function age(root, time) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) age(path, time); else fs.utimesSync(path, time, time);
  }
  fs.utimesSync(root, time, time);
}
for (const relative of ['18811/mac/out/Intermediates.noindex', 'chat-delta-target']) {
  test(`${relative} is one candidate and personal files hold the whole folder`, async t => {
    const d = fixture(t), folder = join(d.worktree, '.agent-bus-out', relative);
    for (const part of ['deps', 'incremental']) {
      fs.mkdirSync(join(folder, part), { recursive: true });
      for (let i = 0; i < 6; i++) fs.writeFileSync(join(folder, part, `${i}.o`), 'cache');
    }
    age(folder, new Date(d.now - 4 * DAY));
    const report = buildDiskReport(d);
    assert.deepEqual(report.plan.map(row => row.path), [folder]);
    fs.writeFileSync(join(folder, 'film.mp4'), 'personal result');
    age(folder, new Date(d.now - 4 * DAY));
    const protectedReport = buildDiskReport(d);
    assert.deepEqual(protectedReport.plan, []);
    assert.equal(protectedReport.kept.filter(row => row.path === folder && /personal file/.test(row.reason)).length, 1);
    assert.equal((await runClean(report, d))[0].ok, false);
    assert.equal(fs.readFileSync(join(folder, 'film.mp4'), 'utf8'), 'personal result');
    fs.rmSync(join(folder, 'film.mp4'));
    age(folder, new Date(d.now - 4 * DAY));
    d.referenceText.set('sample', `${relative}/deps/0.o`);
    assert.deepEqual(buildDiskReport(d).plan, [], 'a named descendant retains the whole folder');
    d.referenceText.set('sample', '');
    const clean = await runClean(buildDiskReport(d), d);
    assert.equal(clean.length, 1);
    assert.equal(clean[0].ok, true, JSON.stringify(clean));
    assert.equal(fs.existsSync(folder), false);
    assert.equal(fs.existsSync(d.worktree), true);
  });
}

test('partial measurement reporting handles 30000 independent folders within five seconds', t => {
  const d = fixture(t), progress = new DiskProgress({ fs, home: d.home });
  for (let i = 0; i < 30000; i++) progress.state.sizes[`/fixture/${i}:false`] = { bytes: 1, files: 1, maxMtime: 0 };
  const start = performance.now(), report = progress.partial();
  assert.ok(performance.now() - start < 5000);
  assert.equal(report.folders.length, 30000);
  assert.equal(report.progress.measured, 30000);
});


test('path indexes preserve ancestor, sibling-prefix and root boundaries', () => {
  const paths = pathSet(['/fixture/out/a', '/fixture/out/a/../ab']);
  assert.ok(hasAncestor(paths, '/fixture/out/a/child'));
  assert.ok(hasAncestor(paths, '/fixture/out/ab/child'));
  assert.equal(hasAncestor(paths, '/fixture/out/abc/child'), false);
  assert.equal(hasAncestor(paths, '/fixture/out/a', false), false);
  assert.equal(hasAncestor(pathSet(['/']), '/', false), false);
  assert.ok(hasAncestor(pathSet(['/']), '/fixture'));
});
test('validation activity checks index a large open-file snapshot once', t => {
  const activity = { paths: Array.from({ length: 30000 }, (_, i) => `/fixture/live/${i}/open.o`), buildPaths: ['/fixture/build'] };
  const d = { activity }, start = performance.now();
  for (let i = 0; i < 30000; i++) assert.equal(pathActivity(d, `/fixture/idle/${i}`), '');
  assert.ok(performance.now() - start < 5000);
  assert.match(pathActivity(d, '/fixture/live/1'), /live process/);
  assert.equal(pathActivity(d, '/fixture/live/1a'), '');
  assert.match(pathActivity(d, '/fixture/build/target'), /build running/);
  assert.match(pathActivity(d, '/fixture'), /live process/);
  t.diagnostic(`30000 activity checks: ${(performance.now() - start).toFixed(1)}ms`);
});
test('old per-file inventories are refreshed once without losing measured folders', t => {
  const d = fixture(t), p = new DiskProgress({ fs, home: d.home });
  p.state.sizes['/fixture/target:false'] = { bytes: 42, files: 3, maxMtime: 1 };
  p.stage('sharedCache', () => ({ retained: true }));
  for (const name of ['seats', 'nested', 'junk', 'external', 'validation']) p.stage(name, () => ({ old: true }));
  p.step('junk:/fixture:seat', () => ({ old: true }));
  p.step('validate:old', () => ({ old: true }));
  delete p.state.outputLayout; p.save();
  const next = new DiskProgress({ fs, home: d.home });
  assert.deepEqual(next.state.sizes, p.state.sizes);
  assert.deepEqual(next.stage('sharedCache', () => assert.fail('remeasured cache')), { retained: true });
  for (const name of ['seats', 'nested', 'junk', 'external', 'validation']) assert.deepEqual(next.stage(name, () => ({ fresh: true })), { fresh: true });
  assert.deepEqual(next.state.steps, {});
  next.save();
  const resumed = new DiskProgress({ fs, home: d.home });
  assert.deepEqual(resumed.stage('junk', () => assert.fail('repeated migration')), { fresh: true });
});
