import '../isolate-bus.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { referencesFromHub } from '../../lib/disk-hub.mjs';
import { DiskProgress, DiskScanYield } from '../../lib/disk-progress.mjs';

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'disk-preview-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}
const identity = { name: 'fixture', privkey: 'fixture-only' };
const ok = body => ({ ok: true, status: 200, json: async () => body });

test('100 Live items and old versions require at most three hub calls', async t => {
  const home = fixture(t), calls = [];
  const items = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, rev: 2, versions: [{ entries: [{ name: `old-${i}.glb` }] }] }));
  const text = await referencesFromHub('sample', { home, hub: 'http://fixture.invalid', signers: ['fixture'], loadKey: () => identity,
    request: async url => { calls.push(url); return ok(url.includes('/tasks') ? { tasks: [] } : url.includes('/live/item') ? { item: items[0] } : { complete: true, items }); } });
  assert.ok(calls.length <= 3, `${calls.length} hub calls`);
  assert.match(text, /old-99.glb/);
});

test('late stage completion is saved before yielding and finishes across runs', t => {
  const home = fixture(t); let ticks = 1, calls = 0, finished = false;
  for (let run = 0; run < 4; run++) {
    const p = new DiskProgress({ fs, home, now: () => ticks, sliceMs: 10 });
    try {
      for (const name of ['seats', 'stale', 'nested', 'sharedCache']) p.stage(name, () => ({}));
      p.stage('junk', () => { calls++; ticks += 11; return { plan: [{ path: 'proof/target' }] }; });
      p.stage('late', () => { ticks += 11; return {}; });
      finished = true; break;
    } catch (error) { assert.ok(error instanceof DiskScanYield); }
  }
  assert.equal(finished, true, 'slow completed work must not repeat forever');
  assert.equal(calls, 1);
  const resumed = new DiskProgress({ fs, home, now: () => ticks });
  assert.ok(resumed.partial().progress.finishedSteps.includes('junk'));
});

test('928 sizes and large stage results keep the resume manifest under 2 MB', t => {
  const home = fixture(t), p = new DiskProgress({ fs, home });
  for (let i = 0; i < 928; i++) p.state.sizes[`/fixture/${i}:false`] = { bytes: i, files: 2, maxMtime: 0 };
  const kept = Array.from({ length: 30000 }, (_, i) => ({ path: `/fixture/seat/.agent-bus-out/${i}/proof.txt`, reason: 'KEPT: person review required', bytes: 1 }));
  p.stage('seats', () => ({ kept })); p.save();
  assert.ok(fs.statSync(p.path).size < 2 * 1024 ** 2, `${fs.statSync(p.path).size} byte state`);
  const resumed = new DiskProgress({ fs, home });
  assert.equal(resumed.stage('seats', () => assert.fail('completed stage reran')).kept.length, kept.length);
});

test('old hub caches each revision, paces misses, and resumes after its time budget', async t => {
  const home = fixture(t); let ticks = 1;
  const calls = [], items = Array.from({ length: 100 }, (_, i) => ({ id: `item-${i}`, rev: 1 }));
  const options = { home, hub: 'http://old.invalid', signers: ['fixture'], loadKey: () => identity,
    now: () => ticks, wait: async ms => { ticks += ms; }, timeoutMs: 30000,
    request: async url => {
      calls.push({ url, at: ticks });
      if (url.includes('/live/references')) return { ok: false, status: 404 };
      if (url.includes('/live/item')) { const id = new URL(url).searchParams.get('id'); return ok({ item: { id, versions: [{ path: `${id}-old.glb` }] } }); }
      return ok(url.includes('/tasks') ? { tasks: [] } : { items });
    } };
  let text = null;
  for (let run = 0; run < 8 && !text; run++) { text = await referencesFromHub('sample', options); ticks += 1; }
  assert.match(text, /item-99-old.glb/);
  const details = calls.filter(c => c.url.includes('/live/item'));
  assert.equal(details.length, 100, 'already fetched revisions never repeat');
  for (let i = 1; i < details.length; i++) assert.ok(details[i].at - details[i - 1].at >= 1200);
  calls.length = 0;
  assert.match(await referencesFromHub('sample', options), /item-99-old.glb/);
  assert.equal(calls.length, 3, 'cached old hub costs only capability, list, and board calls');
  items[0].rev = 2; calls.length = 0;
  assert.ok(await referencesFromHub('sample', options));
  assert.equal(calls.filter(c => c.url.includes('/live/item')).length, 1);
});

test('429 waits and retries the same key; retry deadlines persist across runs', async t => {
  const home = fixture(t); let ticks = 1, limited = true;
  const keys = [], waits = [];
  const options = { home, hub: 'http://limited.invalid', signers: ['fixture', 'session'],
    loadKey: name => ({ ...identity, name }), now: () => ticks, wait: async ms => { waits.push(ms); ticks += ms; }, timeoutMs: 1000,
    request: async (url, options, signer) => {
      keys.push(signer.name);
      if (limited) return { ok: false, status: 429, headers: { get: () => '2' } };
      return ok(url.includes('/tasks') ? { tasks: [] } : { complete: true, items: [{ path: 'keep.glb' }] });
    } };
  assert.equal(await referencesFromHub('sample', options), null);
  assert.deepEqual(keys, ['fixture']);
  limited = false;
  assert.match(await referencesFromHub('sample', { ...options, timeoutMs: 5000 }), /keep.glb/);
  assert.ok(waits[0] >= 2000);
  assert.ok(keys.every(key => key === 'fixture'));
});

test('disk signer precedes the machine session and only authorization failures fall through', async t => {
  const { diskSignerNames } = await import('../../lib/disk-hub.mjs');
  assert.equal(diskSignerNames('sample', {})[0], 'trantor-disk');
  const home = fixture(t), names = [];
  const result = await referencesFromHub('sample', { home, hub: 'http://auth.invalid', signers: ['disk', 'machine', 'session'],
    loadKey: name => ({ ...identity, name }), request: async (url, options, signer) => {
      names.push(signer.name);
      if (signer.name === 'disk') return { ok: false, status: 403 };
      return ok(url.includes('/tasks') ? { tasks: [] } : { complete: true, items: [] });
    } });
  assert.equal(result, '[]\n[]');
  assert.deepEqual(names, ['disk', 'machine', 'machine']);
});

test('checkpoints throttle routine writes while forced yield flushes completed work', t => {
  const home = fixture(t); let ticks = 1, writes = 0;
  const io = { ...fs, renameSync: (from, to) => { if (to.endsWith('disk-scan.json')) writes++; fs.renameSync(from, to); } };
  const p = new DiskProgress({ fs: io, home, now: () => ticks, sliceMs: 10000 });
  for (let i = 0; i < 100; i++) { ticks += 40; p.stage('step-' + i, () => ({ ok: true })); }
  assert.equal(writes, 0);
  ticks += 1500; p.save(false); assert.equal(writes, 1);
  ticks += 10000; assert.throws(() => p.pause(), DiskScanYield); assert.equal(writes, 2);
  const resumed = new DiskProgress({ fs, home, now: () => ticks });
  assert.equal(resumed.partial().progress.finishedSteps.length, 100);
});

test('bulk Live route includes every version and enforces project visibility', async t => {
  const { routeLive } = await import('../../hub/routes/live.mjs');
  const { createLive } = await import('../../hub/live.mjs');
  const home = fixture(t);
  const state = { liveItems: [{ id: 'proof', project: 'sample', rev: 2, _key: 'private-marker', entries: [
    { id: 'first', name: 'old.glb', version: 1, at: 1 }, { id: 'second', name: 'new.glb', version: 2, at: 2 },
  ] }, { id: 'hidden', project: 'other', entries: [] }] };
  const live = createLive({ state, dir: home, markDirty() {}, stored: async () => {} });
  const ctx = { live, canon: s => s, canRead: (auth, p) => p === 'sample', json: (res, status, body) => ({ status, body }) };
  const request = project => routeLive({ req: { method: 'GET' }, res: {}, P: '/live/references', q: { project }, ctx });
  const result = await request('sample');
  assert.equal(result.status, 200);
  assert.equal(result.body.complete, true);
  assert.equal(result.body.items.length, 1);
  assert.match(JSON.stringify(result.body), /old.glb/);
  assert.match(JSON.stringify(result.body), /new.glb/);
  assert.ok(!JSON.stringify(result.body).includes('private-marker'));
  assert.equal((await request('other')).status, 403);
});


test('bulk reference access requires a reader grant for the declared project', async () => {
  const { accessTo, decide } = await import('../../hub/access-table.mjs');
  const entry = accessTo('GET', '/live/references');
  assert.equal(entry.needs, 'read'); assert.equal(entry.project, 'declared');
  const check = (identity, grants) => decide({ mode: 'strict', method: 'GET', entry, project: 'sample', signer: { identity, grants } });
  assert.equal(check(null, []).code, 401);
  assert.equal(check({ kind: 'agent' }, [{ project: 'other', role: 'owner' }]).code, 403);
  assert.equal(check({ kind: 'agent' }, [{ project: 'sample', role: 'read' }]).ok, true);
});

test('future operator pause survives install, scheduled cleanup and guardian pressure cleanup', async t => {
  const { spawnSync } = await import('node:child_process');
  const home = fixture(t), bus = join(home, '.agent-bus');
  fs.mkdirSync(bus);
  const receipt = join(bus, 'disk-heartbeat-run.at'), until = String(Date.now() + 14 * 86400000);
  fs.writeFileSync(receipt, until);
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus, PATH: '/nonexistent' };
  const cli = new URL('../../bin/disk.mjs', import.meta.url).pathname;
  for (const args of [['install'], ['--daily', '--json'], ['--clean', '--pressure', '--json']]) {
    const child = spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 5000 });
    assert.equal(child.status, 0, child.stderr);
    assert.match(child.stdout, /paused/);
  }
  assert.equal(fs.readFileSync(receipt, 'utf8'), until);
  assert.ok(!fs.existsSync(join(bus, 'disk-scan.json')));
});

test('real report resumes junk discovery and publishes the finished scan steps', async t => {
  const { buildDiskReport } = await import('../../lib/disk.mjs');
  const home = fixture(t), wt = join(home, '.agent-bus/worktrees/sample/seat');
  fs.mkdirSync(join(wt, 'target'), { recursive: true }); fs.writeFileSync(join(wt, 'target/result.o'), 'build');
  let ticks = 1, discoveries = 0, report;
  for (let run = 0; run < 8 && !report; run++) {
    const checkpoint = new DiskProgress({ fs, home, now: () => ticks, sliceMs: 10 });
    const io = { ...fs, readdirSync: (path, options) => {
      if (path === wt && checkpoint.state.currentStep === `junk:${wt}:discover`) { ticks += 11; discoveries++; }
      return fs.readdirSync(path, options);
    } };
    try {
      report = buildDiskReport({ home, fs: io, checkpoint, now: Date.now() + 3 * 86400000,
        referenceText: new Map([['sample', '']]), nativeLinux: false, cwds: () => [],
        exec: () => ({ status: 0, stdout: '' }) });
      checkpoint.finish();
    } catch (error) { assert.ok(error instanceof DiskScanYield, error.stack); }
  }
  assert.ok(report, 'full scan finished across bounded runs');
  assert.equal(discoveries, 1);
  assert.ok(report.progress.finishedSteps.includes('junk'));
  assert.ok(report.progress.finishedSteps.includes('validation'));
  assert.ok(report.plan.some(row => row.path === join(wt, 'target')), JSON.stringify(report.kept));
});

test('version 2 checkpoints migrate completed stages without rescanning', t => {
  const home = fixture(t), bus = join(home, '.agent-bus'); fs.mkdirSync(bus);
  fs.writeFileSync(join(bus, 'disk-scan.json'), JSON.stringify({ version: 2, started: Date.now(), sizes: {}, stages: { sharedCache: { kept: [{ path: 'proof' }] } }, active: null, complete: false }));
  const p = new DiskProgress({ fs, home });
  assert.deepEqual(p.stage('sharedCache', () => assert.fail('old completed stage reran')), { kept: [{ path: 'proof' }] });
  p.save(); assert.equal(JSON.parse(fs.readFileSync(p.path)).version, 3);
});

test('wide unfinished traversal spills from the manifest and restores exactly', t => {
  const home = fixture(t), p = new DiskProgress({ fs, home });
  p.state.active = { key: 'wide:false', path: 'wide', result: { files: 1, bytes: 3 }, stack: Array.from({ length: 30000 }, (_, i) => '/fixture/' + 'subfolder/'.repeat(10) + i) };
  p.save();
  assert.ok(fs.statSync(p.path).size < 2 * 1024 ** 2);
  const resumed = new DiskProgress({ fs, home });
  assert.deepEqual(resumed.state.active, p.state.active);
});
