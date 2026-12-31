import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { runClean } from '../../lib/disk.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(new URL('../../.agent-bus-out/review-', import.meta.url).pathname);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, '.agent-bus/worktrees/sample/seat');
  fs.mkdirSync(worktree, { recursive: true });
  return { home, fs: { ...fs, statfsSync: () => ({ bavail: 2, blocks: 100, bsize: 1 }) },
    worktree, now: Date.now() + 5000, pressure: 'critical', referenceText: new Map([['sample', '']]),
    cwds: () => [], exec: () => ({ status: 0, stdout: '' }), log: () => {} };
}
test('critical pressure and a saved plan never delete scratch media, scripts or whole run copies', async t => {
  const d = fixture(t);
  for (const name of ['film.mp4', 'picture.png', 'sound.wav', 'mesh.obj', 'mesh.spz', 'notes.md', 'render.py']) {
    const path = join(d.worktree, '.agent-bus-out', name);
    fs.mkdirSync(join(d.worktree, '.agent-bus-out'), { recursive: true });
    fs.writeFileSync(path, 'keep this');
    await runClean({ pressure: 'critical', plan: [{ type: 'scratch-entry', path, project: 'sample', seat: 'seat' }] }, d);
    assert.ok(fs.existsSync(path), `${name} must survive`);
  }
});

import { scratchContents, contentReason } from '../../lib/disk-content.mjs';
import { firstCleanupReady } from '../../lib/disk-first-clean.mjs';
import { DiskProgress, DiskScanYield } from '../../lib/disk-progress.mjs';
import { recordSimulator, readSimRegistry } from '../../lib/disk-sims.mjs';

test('scratch inventory keeps personal files and finds only reproducible output', t => {
  const d = fixture(t), root = join(d.worktree, '.scratch');
  fs.mkdirSync(join(root, 'film-project', 'target'), { recursive: true });
  fs.writeFileSync(join(root, 'film-project', 'film.mov'), 'personal');
  fs.mkdirSync(join(root, 'personal-target'));
  fs.writeFileSync(join(root, 'personal-target', 'render.py'), 'personal script');
  fs.writeFileSync(join(root, 'film-project', 'target', 'cache.o'), 'cache');
  for (const [name, size] of [['small.log', 1024 ** 2], ['large.log', 1024 ** 2 + 1], ['mesh.obj', 10]]) fs.writeFileSync(join(root, name), Buffer.alloc(size));
  const inventory = scratchContents(d, root);
  assert.deepEqual(inventory.safe.sort(), [join(root, 'film-project', 'target'), join(root, 'large.log'), join(root, 'personal-target')].sort());
  assert.equal(inventory.kept.filter(row => row.bytes != null && row.ageMs != null).length, 2);
  assert.equal(inventory.kept.find(row => row.path === root).files, 2);
  assert.match(contentReason(d, { path: join(root, 'personal-target'), project: 'sample' }), /personal file/);
});
test('card notes and Live references protect a named descendant, even inside build output', t => {
  const d = fixture(t), path = join(d.worktree, 'target');
  fs.mkdirSync(join(path, 'nested'), { recursive: true });
  fs.writeFileSync(join(path, 'nested', 'proof.o'), 'evidence');
  assert.equal(contentReason(d, { path, project: 'sample' }), '');
  d.referenceText.set('sample', 'Live version: target/nested/proof.o');
  assert.match(contentReason(d, { path, project: 'sample' }), /reference/);
  d.referenceText.clear();
  assert.match(contentReason(d, { path, project: 'sample' }), /unavailable/);
});
test('automatic first cleanup persists its plan, sends once and waits 24h; below 3% bypasses delay', async t => {
  const d = fixture(t); d.automatic = true;
  let sends = 0;
  d.notifyPlan = async () => { sends++; assert.ok(fs.existsSync(join(d.home, '.agent-bus/disk-first-clean.json'))); return true; };
  const report = { totalBytes: 100, freeBytes: 8, plan: [{ project: 'sample', path: '/build/target', bytes: 20 }] };
  assert.equal(await firstCleanupReady(d, report), false);
  d.now += 23 * 3600000;
  assert.equal(await firstCleanupReady(d, report), false);
  assert.equal(sends, 1);
  d.now += 3600000;
  assert.equal(await firstCleanupReady(d, report), true);
  const emergency = fixture(t); emergency.automatic = true; emergency.notifyPlan = async () => true;
  assert.equal(await firstCleanupReady(emergency, { ...report, freeBytes: 2 }), true);
});
test('unheard first-clean notice does not age into permission', async t => {
  const d = fixture(t); d.automatic = true; d.notifyPlan = async () => false;
  const report = { totalBytes: 100, freeBytes: 8, plan: [{ project: 'sample', path: '/build/target' }] };
  assert.equal(await firstCleanupReady(d, report), false);
  d.now += 3 * 86400000;
  assert.equal(await firstCleanupReady(d, report), false);
});
test('folder measurement resumes inside a large folder and exposes partial results', t => {
  const d = fixture(t), path = join(d.worktree, 'target');
  fs.mkdirSync(path);
  for (let i = 0; i < 900; i++) fs.writeFileSync(join(path, `${i}.o`), 'output');
  let ticks = 0;
  const first = new DiskProgress({ fs, home: d.home, now: () => ticks++, sliceMs: 6 });
  assert.throws(() => first.measure(fs, path), DiskScanYield);
  const partial = JSON.parse(fs.readFileSync(join(d.home, '.agent-bus/disk-report.json')));
  assert.equal(partial.partial, true);
  const saved = JSON.parse(fs.readFileSync(first.path));
  assert.ok(saved.active.result.files > 0);
  assert.ok(saved.active.result.files < 900);
  const next = new DiskProgress({ fs, home: d.home, now: () => ticks, sliceMs: 1000 });
  let reads = 0;
  const result = next.measure({ ...fs, lstatSync: p => { reads++; return fs.lstatSync(p); } }, path);
  assert.equal(result.files, 900);
  assert.ok(reads < 900, 'completed entries were not measured again');
});
test('simulator lock reclaims expired owners and busy lock warns without refusing creation', t => {
  const d = fixture(t), lock = join(d.home, '.agent-bus/simulators.write-lock');
  const id = '11111111-1111-4111-8111-111111111111';
  const row = { udid: id, project: 'sample', seat: 'seat', card: 1, createdByAgent: true };
  fs.mkdirSync(lock);
  fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() - 31000 }));
  assert.ok(recordSimulator({ fs, home: d.home }, row));
  assert.equal(fs.existsSync(lock), false);
  fs.mkdirSync(lock);
  fs.writeFileSync(join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.equal(recordSimulator({ fs, home: d.home }, row), null);
  assert.equal(readSimRegistry(fs, d.home)[id].createdByAgent, false);
  assert.equal(readSimRegistry(fs, d.home)[id].pendingClaim, true);
});

test('interrupted cleanup resumes its remaining folders and rechecks changed output', async t => {
  const { spawnSync } = await import('node:child_process');
  const { runDisk } = await import('../../lib/disk.mjs');
  const d = fixture(t), first = join(d.worktree, 'target'), second = join(d.worktree, 'dist');
  for (const path of [first, second]) { fs.mkdirSync(path); fs.writeFileSync(join(path, 'item.o'), 'output'); }
  const plan = [first, second].map(path => ({ type: 'build-junk', path, project: 'sample', seat: 'seat' }));
  const report = { pressure: 'critical', totalBytes: 100, freeBytes: 2, plan };
  const cleanupFile = join(d.home, '.agent-bus/disk-clean-progress.json');
  const script = `import * as fs from 'node:fs';
import { runClean } from ${JSON.stringify(new URL('../../lib/disk.mjs', import.meta.url).href)};
let calls = 0;
await runClean(${JSON.stringify(report)}, {
home: ${JSON.stringify(d.home)}, cleanupFile: ${JSON.stringify(cleanupFile)}, now: ${d.now},
fs: { ...fs, statfsSync: () => ({ bavail: 2, blocks: 100, bsize: 1 }) },
referenceText: new Map([['sample', '']]), cwds: () => [], exec: () => ({ status: 0, stdout: '' }), log: () => {},
remove: path => { if (++calls === 2) process.exit(75); fs.rmSync(path, { recursive: true }); }
});`;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 15000 });
  assert.equal(child.status, 75, child.stderr);
  assert.equal(fs.existsSync(first), false);
  assert.ok(fs.existsSync(second));
  assert.deepEqual(JSON.parse(fs.readFileSync(cleanupFile)).remaining.map(row => row.path), [second]);
  // A card acquired an interest while the cleaner was stopped.
  d.referenceText.set('sample', 'Card note: dist/item.o');
  const options = { ...d, args: ['--clean'], checkpoint: {}, cardStates: new Map() };
  await runDisk(options); // reclaims the dead cleanup lock without stealing a live lock
  const resumed = await runDisk(options);
  assert.ok(resumed.results.some(row => row.path === second && !row.ok && /reference|named/.test(row.error)));
  assert.ok(fs.existsSync(second));
  assert.equal(fs.existsSync(cleanupFile), false);
});

test('Python simulator gate recovers an ownerless old lock and warns on a live one', async t => {
  const { spawnSync } = await import('node:child_process');
  const d = fixture(t), lock = join(d.home, '.agent-bus/simulators.write-lock');
  fs.mkdirSync(lock);
  fs.utimesSync(lock, new Date(0), new Date(0));
  const id = '22222222-2222-4222-8222-222222222222';
  const script = `import importlib.util, json, os, time\nfrom pathlib import Path\nspec=importlib.util.spec_from_file_location('gate', ${JSON.stringify(new URL('../../bin/apple_gate.py', import.meta.url).pathname)})\ngate=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(gate)\ngate.record_created('${id}', 'shared', 'phone', 'os')\nlock=Path(os.environ['HOME'])/'.agent-bus'/'simulators.write-lock'\nassert not lock.exists()\nlock.mkdir()\n(lock/'owner.json').write_text(json.dumps({'pid': os.getpid(), 'at': int(time.time()*1000)}))\ngate.record_created('${id}', 'shared', 'phone', 'os')\nassert lock.exists()\n`;
  const result = spawnSync('python3', ['-B', '-c', script], { timeout: 10000, encoding: 'utf8', env: { ...process.env, HOME: d.home, RELAY_PROJECT: 'sample', RELAY_SESSION: 'seat:sample', TRANTOR_CARD: '1' } });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /Warning: simulator ownership pending/);
  assert.equal(readSimRegistry(fs, d.home)[id].pendingClaim, true);
});

test('reference inventory includes old Live versions and fails closed on unreadable cards', async () => {
  const { referencesFromHub } = await import('../../lib/disk-hub.mjs');
  const options = { hub: 'http://fixture.invalid', signers: ['fixture'], loadKey: () => ({ name: 'fixture', privkey: 'unused-fixture' }),
    request: async url => ({ ok: true, json: async () => url.includes('/tasks') ? { tasks: [{ notes: [{ text: 'report.log' }] }] }
      : { complete: true, items: [{ id: 'proof', versions: [{ path: 'old-proof.o' }] }] } }) };
  const text = await referencesFromHub('sample', options);
  assert.match(text, /report.log/); assert.match(text, /old-proof.o/);
  assert.equal(await referencesFromHub('sample', { ...options, request: async () => ({ ok: false, status: 503 }) }), null);
});

test('disk CLI completes a fixture scan and immediately serves its cache with protected artifact details', async t => {
  const { spawnSync } = await import('node:child_process');
  const d = fixture(t), bin = join(d.home, 'fake-bin');
  fs.mkdirSync(bin);
  for (const name of ['git', 'docker', 'opencode', 'xcrun', 'ps', 'lsof', 'curl', 'osascript']) fs.writeFileSync(join(bin, name), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const scratch = join(d.worktree, '.agent-bus-out');
  fs.mkdirSync(scratch);
  fs.writeFileSync(join(scratch, 'film.mp4'), 'personal work');
  const env = { ...process.env, HOME: d.home, AGENT_BUS_DIR: join(d.home, '.agent-bus'), RELAY_DATA_DIR: join(d.home, '.agent-bus'), RELAY_PROJECT: 'sample', PATH: bin };
  const cli = new URL('../../bin/disk.mjs', import.meta.url).pathname;
  const scan = spawnSync(process.execPath, [cli, '--refresh-cache'], { env, encoding: 'utf8', timeout: 15000 });
  assert.equal(scan.status, 0, scan.stderr);
  const preview = spawnSync(process.execPath, [cli, '--json'], { env, encoding: 'utf8', timeout: 3000 });
  assert.equal(preview.status, 0, preview.stderr);
  const body = JSON.parse(preview.stdout);
  assert.equal(body.refreshing, false);
  assert.ok(body.report.kept.some(row => row.path.endsWith('film.mp4') && row.project === 'sample' && row.bytes === 13 && row.ageMs >= 0));
  assert.ok(fs.existsSync(join(scratch, 'film.mp4')));
  assert.equal(fs.existsSync(join(d.home, '.agent-bus/disk-scan.lock')), false);
});
