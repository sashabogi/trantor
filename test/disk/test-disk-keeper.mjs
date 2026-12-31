import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { pathActivity } from '../../lib/disk-processes.mjs';
import { workRunsText } from '../../lib/work-runs.mjs';

test('one build protects its cwd, open files and target, not another project', () => {
  const calls = [];
  const d = { cwds: () => ['/work/a'], exec: (file, args) => {
    calls.push([file, args]);
    return { status: 0, stdout: file === 'ps' ? '42 xcodebuild -derivedDataPath /cache/a' : args.includes('-p') ? 'p42\nn/work/a\nn/cache/a/build.o' : 'p42\nn/work/a\nn/cache/a/build.o\np50\nn/work/c/target/open' };
  } };
  assert.match(pathActivity(d, '/work/a/target'), /build running/);
  assert.match(pathActivity(d, '/cache/a'), /process|build/);
  assert.match(pathActivity(d, '/work/c/target'), /process/);
  assert.equal(pathActivity(d, '/work/b/target'), '');
  assert.equal(pathActivity(d, '/work/ab/target'), '');
  assert.equal(calls.filter(([f]) => f === 'ps').length, 1);
  assert.ok(calls.every(([, args]) => !args.includes('+D')));
});
test('unknown activity keeps output', () => {
  assert.match(pathActivity({ cwds: () => [], exec: () => ({ status: 2 }) }, '/work/a'), /unknown/);
});
test('start names the first plan on a free machine before a busy default', () => {
  const now = Date.now();
  const input = { machines: ['busy-box', 'free-box'].map(machine => ({ machine, platform: 'darwin', ts: now, cores: 10, cpuPct: machine === 'busy-box' ? 90 : 10, diskFree: 40, diskTotal: 100 })), budgets: { providers: [{ machine: 'elsewhere', provider: 'kimi', ok: true, remainingPct: 80 }] } };
  const text = workRunsText(input, { now, config: { seatMachine: 'busy-box' } });
  assert.match(text, /Start: trantor up --machine free-box kimi/);
  assert.match(text, /free-box \(Mac, Xcode, 10 cores\)/);
});

test('background report cache carries the five biggest project owners', async t => {
  const { readDiskCache, writeDiskCache, biggestDiskOwners } = await import('../../lib/disk-cache.mjs');
  const home = fs.mkdtempSync(new URL('../../.agent-bus-out/keeper-', import.meta.url).pathname);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  assert.equal(readDiskCache(home), null);
  writeDiskCache(home, { generated: new Date().toISOString(), folders: Array.from({ length: 7 }, (_, i) => ({ project: `project-${i}`, bytes: i * 100 })) });
  assert.equal(biggestDiskOwners(home).length, 5);
  assert.deepEqual(biggestDiskOwners(home)[0], { project: 'project-6', bytes: 600 });
});

import { trimSeatOutputs } from '../../lib/disk.mjs';
function fixture(t, { dirty = false, live = [], ignore = true } = {}) {
  const home = fs.mkdtempSync(new URL('../../.agent-bus-out/keeper-', import.meta.url).pathname);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, '.agent-bus/worktrees/sample/seat');
  for (const name of ['target', 'dist', 'node_modules', 'result.xcresult']) {
    fs.mkdirSync(join(worktree, name), { recursive: true });
    fs.writeFileSync(join(worktree, name, 'item'), 'output');
  }
  fs.writeFileSync(join(worktree, 'source.mjs'), 'unsaved source');
  const removed = [];
  return { home, worktree, project: 'sample', seat: 'seat', retiring: true, cwds: () => live,
    fs, referenceText: new Map([['sample', ''], ['trantor', '']]), log: () => {}, remove: path => { removed.push(path); fs.rmSync(path, { recursive: true }); }, removed,
    exec: (file, args) => ({ status: file === 'git' && args.includes('check-ignore') && !ignore ? 1 : 0,
      stdout: file === 'git' && args.includes('status') && dirty ? '?? source.mjs' : '' }) };
}
test('finished seat cleans regenerable ignored output, keeps review results and next-contract packages', async t => {
  const d = fixture(t);
  const results = await trimSeatOutputs({ ...d, keepNodeModules: true });
  assert.equal(results.filter(r => r.ok).length, 2);
  assert.ok(fs.existsSync(join(d.worktree, 'source.mjs')));
  assert.ok(fs.existsSync(join(d.worktree, 'result.xcresult')));
  assert.ok(fs.existsSync(join(d.worktree, 'node_modules')));
});
test('dirty, unignored and actively used output survive task cleanup', async t => {
  for (const opts of [{ dirty: true }, { ignore: false }]) {
    const d = fixture(t, opts); await trimSeatOutputs(d); assert.equal(d.removed.length, 0);
  }
  const d = fixture(t); d.cwds = () => [join(d.worktree, 'target')];
  await trimSeatOutputs(d);
  assert.ok(fs.existsSync(join(d.worktree, 'target')));
});
test('cleanup boundary excludes ordinary and unanswered card turns', async () => {
  const { cardOverForSeat } = await import('../../lib/seat-output-cleanup.mjs');
  assert.equal(cardOverForSeat(null, 'seat:sample'), false);
  assert.equal(cardOverForSeat({ status: 'doing', assignee: 'seat:sample' }, 'seat:sample'), false);
  assert.equal(cardOverForSeat({ status: 'testing', assignee: 'seat:sample' }, 'seat:sample'), true);
  assert.equal(cardOverForSeat({ status: 'doing', assignee: 'other:sample' }, 'seat:sample'), true);
});

test('Mac available space includes purgeable; fallback and snapshot listing never delete', async () => {
  const { availableDisk, snapshotCount, diskPressure, outputIdle } = await import('../../lib/disk-space.mjs');
  const io = { statfsSync: () => ({ bavail: 4, blocks: 100, bsize: 1 }) };
  const calls = [];
  // The system's own helper by its full path: a program of the same name earlier in PATH is never started.
  const run = (file, args) => { calls.push([file, args]); return file === '/usr/bin/osascript' ? '24' : 'com.apple.TimeMachine.one\ncom.apple.TimeMachine.two\n'; };
  assert.deepEqual(availableDisk('/Users/test', { io, platform: 'darwin', run }), { free: 24, total: 100, physicalFree: 4, purgeable: 20 });
  assert.equal(availableDisk('/Users/test', { io, platform: 'darwin', run: () => { throw Error('timeout'); } }).free, 4);
  assert.equal(snapshotCount({ platform: 'darwin', run }), 2);
  assert.ok(calls.every(([, args]) => !args.some(a => /delete|thin/.test(a))));
  assert.equal(diskPressure({ free: 14, total: 100 }), 'low');
  assert.equal(diskPressure({ free: 6, total: 100 }), 'critical');
  assert.equal(outputIdle({ pressure: 'low' }, 86400000), 7200000);
  assert.equal(outputIdle({ pressure: 'critical' }, 86400000), 0);
});
test('guardian pressure cleanup is bounded, dry-run safe, and continues toward 20 percent', async () => {
  const { diskKeeper } = await import('../../lib/guardian/disk.mjs');
  let free = 14, time = 0, calls = 0;
  const keeper = diskKeeper({ read: () => ({ free, total: 100 }), now: () => time, start: async () => { calls++; } });
  await keeper({ dryRun: true }); assert.equal(calls, 0);
  await keeper(); assert.equal(calls, 1);
  free = 17; time += 300001; await keeper(); assert.equal(calls, 2);
  free = 21; time += 300001; await keeper(); assert.equal(calls, 2);
});

test('simulator release shuts down only this job, shared claims and person devices survive', async t => {
  const { recordSimulator, finishCardSimulators, sharedSimulator, readSimRegistry } = await import('../../lib/disk-sims.mjs');
  const d = fixture(t), calls = [];
  const id = '11111111-1111-4111-8111-111111111111';
  const human = '22222222-2222-4222-8222-222222222222';
  const dep = { fs, home: d.home, now: Date.now(), exec: (file, args) => {
    calls.push(args); return { status: 0, stdout: JSON.stringify({ devices: { runtime: [{ udid: id, state: 'Booted' }, { udid: human, state: 'Booted' }] } }) };
  } };
  const job = { project: 'sample', seat: 'seat', card: 1, deviceType: 'phone', runtime: 'os' };
  recordSimulator(dep, { ...job, udid: id, createdByAgent: true });
  recordSimulator(dep, { ...job, udid: human });
  recordSimulator(dep, { ...job, seat: 'other', card: 2, udid: id });
  assert.equal(sharedSimulator(dep, job).udid, id);
  assert.equal(sharedSimulator(dep, { ...job, project: 'different' }), null);
  finishCardSimulators(dep, job);
  assert.equal(calls.length, 0);
  finishCardSimulators(dep, { ...job, seat: 'other', card: 2 });
  assert.deepEqual(calls.filter(args => args.includes('shutdown')), [['simctl', 'shutdown', id]]);
  assert.equal(readSimRegistry(fs, d.home)[id].claims.length, 0);
  assert.equal(readSimRegistry(fs, d.home)[human].createdByAgent, false);
});

test('review bundles inside build output survive until the review window expires', async t => {
  const d = fixture(t);
  fs.mkdirSync(join(d.worktree, 'target', 'proof.xcresult'));
  fs.writeFileSync(join(d.worktree, 'target', 'proof.xcresult', 'record'), 'proof');
  await trimSeatOutputs(d);
  assert.ok(fs.existsSync(join(d.worktree, 'target', 'proof.xcresult')));
});
test('all plans appear by remaining room, with a local-only Gemini location', () => {
  const now = Date.now();
  const input = { machines: ['studio-mac', 'linuxbox'].map(machine => ({ machine, platform: machine === 'studio-mac' ? 'darwin' : 'linux', ts: now, cpuPct: 10, diskFree: 40, diskTotal: 100 })),
    budgets: { providers: [{ machine: 'studio-mac', provider: 'gemini', ok: true, windows: [{ name: '5h', usedPct: 0 }, { name: 'week', usedPct: 7 }] },
      ...['kimi', 'codex', 'claude', 'zai', 'qwen'].map((provider, i) => ({ machine: 'linuxbox', provider, ok: true, remainingPct: 80 - i * 10 }))] } };
  const text = workRunsText(input, { now, localNames: ['studio-mac'] });
  assert.match(text, /Plans: gemini.*only on this Mac so far/);
  for (const name of ['kimi', 'codex', 'claude', 'glm', 'qwen']) assert.match(text, new RegExp(name));
  assert.match(text, /Start: trantor up --machine linuxbox kimi/);
});
test('sim boot chooses the project device before creating another', async t => {
  const { spawnSync } = await import('node:child_process');
  const { recordSimulator } = await import('../../lib/disk-sims.mjs');
  const d = fixture(t), bin = join(d.home, 'bin'), log = join(d.home, 'commands');
  fs.mkdirSync(bin);
  fs.writeFileSync(join(bin, 'python3'), '#!/bin/sh\nshift\nshift\nexec "$@"\n', { mode: 0o755 });
  const id = '33333333-3333-4333-8333-333333333333', person = '44444444-4444-4444-8444-444444444444';
  recordSimulator({ fs, home: d.home }, { udid: id, name: 'project phone', project: 'sample', seat: 'old', card: 2,
    createdByAgent: true, deviceType: 'phone-type', runtime: 'os-runtime' });
  const devices = { devices: { 'os-runtime': [{ udid: person, name: 'Phone', deviceTypeIdentifier: 'phone-type', state: 'Shutdown' }, { udid: id, name: 'project phone', deviceTypeIdentifier: 'phone-type', state: 'Shutdown' }] } };
  fs.writeFileSync(join(bin, 'xcrun'), `#!/usr/bin/env node\nimport * as fs from 'node:fs'; fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+'\\n'); if(process.argv[3]==='list') console.log(${JSON.stringify(JSON.stringify(devices))});\n`, { mode: 0o755 });
  const result = spawnSync(process.execPath, [new URL('../../bin/sim.mjs', import.meta.url).pathname, 'boot', 'Phone'], {
    cwd: d.worktree, timeout: 10000, encoding: 'utf8', env: { ...process.env, HOME: d.home, PATH: `${bin}:${process.env.PATH}`, RELAY_PROJECT: 'sample', RELAY_SESSION: 'seat:sample', TRANTOR_CARD: '4', TRANTOR_SIM_REGISTRY: join(d.home, 'sim.json') } });
  assert.equal(result.status, 0, result.stderr);
  const commands = fs.readFileSync(log, 'utf8');
  assert.doesNotMatch(commands, /create/);
  assert.match(commands, new RegExp(`boot.*${id}`));
  assert.doesNotMatch(commands, new RegExp(`boot.*${person}`));
});

test('a new round revokes the finished-seat cleanup license', async t => {
  const { cleanFinishedSeat, startSeatOutputRound } = await import('../../lib/seat-output-cleanup.mjs');
  const d = fixture(t);
  await cleanFinishedSeat({ ...d, io: fs, card: 4, nextContract: true, clean: async () => [] });
  const marker = join(d.home, '.agent-bus', 'finished-seats', 'sample-seat.json');
  assert.ok(fs.existsSync(marker));
  startSeatOutputRound(d);
  assert.equal(fs.existsSync(marker), false);
});
test('apple create gate reuses the same project/type/runtime and records its claim', async t => {
  const { spawnSync } = await import('node:child_process');
  const { recordSimulator, readSimRegistry } = await import('../../lib/disk-sims.mjs');
  const d = fixture(t), id = '55555555-5555-4555-8555-555555555555';
  recordSimulator({ fs, home: d.home }, { udid: id, name: 'shared', project: 'sample', seat: 'old', card: 1,
    createdByAgent: true, deviceType: 'phone', runtime: 'os' });
  const script = `import importlib.util, json, os\nspec=importlib.util.spec_from_file_location('gate', ${JSON.stringify(new URL('../../bin/apple_gate.py', import.meta.url).pathname)})\ngate=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(gate)\nclass Lock:\n def fileno(self): return 1\ngate.hold=lambda: Lock()\ngate.os.set_inheritable=lambda *a: None\ngate.subprocess.check_output=lambda *a, **k: json.dumps({'devices': {'os': [{'udid': '${id}'}]}})\ngate.subprocess.run=lambda *a, **k: (_ for _ in ()).throw(Exception('must reuse, not create'))\nassert gate.main('xcrun', ['simctl','create','new name','phone','os']) == 0\n`;
  const result = spawnSync('python3', ['-B', '-c', script], { timeout: 10000, encoding: 'utf8', env: { ...process.env, HOME: d.home, RELAY_PROJECT: 'sample', RELAY_SESSION: 'seat:sample', TRANTOR_CARD: '4', TRANTOR_APPLE_PARENT: '' } });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), id);
  assert.ok(readSimRegistry(fs, d.home)[id].claims.some(c => c.seat === 'seat' && c.card === 4));
});

test('scan and removal recheck live output, preserve git and reap expired review results', async t => {
  const { buildDiskReport, runClean } = await import('../../lib/disk.mjs');
  const { cleanFinishedSeat } = await import('../../lib/seat-output-cleanup.mjs');
  const d = fixture(t);
  await cleanFinishedSeat({ ...d, io: fs, card: 7, nextContract: true, clean: async () => [] });
  const now = Date.now() + 2 * 86400000;
  const options = { ...d, now, cwds: () => [d.worktree], cardStates: new Map() };
  const report = buildDiskReport(options);
  assert.ok(report.plan.some(row => row.path === join(d.worktree, 'result.xcresult')), JSON.stringify(report.kept));
  assert.ok(report.plan.some(row => row.path === join(d.worktree, 'target')));
  options.cwds = () => [join(d.worktree, 'target')];
  const results = await runClean(report, options);
  assert.ok(results.some(row => row.path === join(d.worktree, 'target') && !row.ok));
  assert.ok(results.some(row => row.path === join(d.worktree, 'result.xcresult') && row.ok));
  assert.ok(fs.existsSync(join(d.worktree, 'source.mjs')));
  assert.ok(fs.existsSync(join(d.worktree, 'node_modules')));
});

test('pressure retains marked run copies with unknown fetch status', async t => {
  const { buildDiskReport, runClean } = await import('../../lib/disk.mjs');
  const { holdFileLock } = await import('../../lib/file-lock.mjs');
  const d = fixture(t), runs = join(d.home, '.agent-bus', 'runs');
  const a = join(runs, 'copy-a'), b = join(runs, 'copy-b');
  for (const path of [a, b]) {
    fs.mkdirSync(join(path, 'tree'), { recursive: true });
    fs.writeFileSync(join(path, '.trantor-run.json'), JSON.stringify({ trantorRun: 1, project: 'sample', usedAt: Date.now() - 10000 }));
    fs.writeFileSync(join(path, 'tree', 'synced.mjs'), 'copied input');
  }
  const options = { ...d, fs: { ...fs, statfsSync: () => ({ bavail: 10, blocks: 100, bsize: 1 }) }, cardStates: new Map() };
  const report = buildDiskReport(options);
  assert.equal(report.pressure, 'low');
  assert.equal(report.plan.filter(p => p.type === 'run-results').length, 0);
  const release = await holdFileLock(a, { waitMs: 0 });
  try {
    const results = await runClean(report, options);
    assert.ok(results.every(r => r.path !== a && r.path !== b));
    assert.ok(fs.existsSync(b));
    assert.ok(fs.existsSync(a));
  } finally { release(); }
});
