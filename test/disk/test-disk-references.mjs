import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { contentReason } from '../../lib/disk-content.mjs';

function board(minBytes = 220000) {
  const rows = []; let bytes = 0;
  while (bytes < minBytes) {
    const row = { id: rows.length + 1, status: 'testing', title: 'Build verification', notes: [{ by: 'seat:sample', text: 'Check node_modules target dist DerivedData package.json lib src Build. Review .agent-bus-out/19093/pictures/ before release. Tests and documentation are available for review.' }] };
    rows.push(row); bytes += JSON.stringify(row).length;
  }
  return JSON.stringify(rows);
}
function fixture(t) {
  const home = fs.mkdtempSync(new URL('../../.agent-bus-out/references-', import.meta.url).pathname);
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const worktree = join(home, '.agent-bus/worktrees/sample/seat');
  fs.mkdirSync(worktree, { recursive: true });
  const d = { home, fs, now: Date.now(), referenceText: new Map([['sample', board()]]), exec: () => ({ status: 1, stdout: '' }) };
  const item = path => ({ path, worktree, project: 'sample', seat: 'seat', type: 'build-junk' });
  const write = (path, text = 'generated') => { fs.mkdirSync(join(path, '..'), { recursive: true }); fs.writeFileSync(path, text); };
  return { d, worktree, item, write };
}
test('a realistic 200 KB board permits unnamed build folders and protects the named scratch container', t => {
  const { d, worktree, item, write } = fixture(t);
  assert.ok(Buffer.byteLength(d.referenceText.get('sample')) >= 200000);
  for (const [seat, build] of [['qq80', 'DerivedData'], ['qq79', 'node_modules'], ['qq78', 'target'], ['qq77', 'dist']]) {
    const path = join(worktree, '.agent-bus-out', seat, build);
    write(join(path, 'package.json')); write(join(path, 'lib', 'src', 'Build', 'generated.js'));
    assert.equal(contentReason(d, item(path)), '', `${seat}/${build} is not named`);
  }
  const named = join(worktree, '.agent-bus-out', '19093', 'target');
  write(join(named, 'compiled.o'));
  assert.match(contentReason(d, item(named)), /reference|named/);
});
test('unreferenced film and model files protect dist and target even when boards contain common build words', t => {
  const { d, worktree, item, write } = fixture(t);
  for (const [build, name] of [['dist', 'film-qq77.mp4'], ['target', 'figure-qq78.blend']]) {
    const path = join(worktree, build); write(join(path, name), 'personal work');
    assert.match(contentReason(d, item(path)), /personal file/, 'common build words must not mask the personal-file guard');
    d.referenceText.set('sample', '');
    assert.match(contentReason(d, item(path)), /personal file/, 'the artifact stays even with no references');
    d.referenceText.set('sample', board());
  }
});

test('reference paths respect whole components, named containers and distinctive bare names', t => {
  const { d, worktree, item, write } = fixture(t);
  const check = (relative, text, keep) => {
    const path = join(worktree, '.scratch', relative, 'target'); write(join(path, 'generated.o'));
    d.referenceText.set('sample', text);
    assert.equal(Boolean(contentReason(d, item(path))), keep, `${relative} with ${text}`);
  };
  check('out/a', 'Review out/a.', true);
  check('out/ab', 'Review out/a.', false);
  check('out/a', 'Review out/ab.', false);
  check('19093', 'Review .scratch/19093/pictures/', true);
  check('190930', 'Review .scratch/19093/pictures/', false);
  check('out/a', 'Use .scratch and target; package.json lib src Build node_modules DerivedData dist.', false);
  check('proof-abcdefgh', 'Review proof-abcdefgh', true);
  const other = join(worktree, '.scratch', 'unmentioned', 'target'); write(join(other, 'long-proof.o'));
  d.referenceText.set('sample', 'Review elsewhere/long-proof.o');
  assert.equal(contentReason(d, item(other)), '', 'a qualified path does not turn into a global bare-name reference');
  const path = join(worktree, 'DerivedData'); write(join(path, 'x.png'));
  d.referenceText.set('sample', 'Review x.png');
  assert.match(contentReason(d, item(path)), /reference/);
});

test('personal files protect every non-exempt build folder; pictures remain normal build output', t => {
  const { d, worktree, item, write } = fixture(t); d.referenceText.set('sample', '');
  for (const build of ['dist', 'target', '.next', '.turbo', '.build']) {
    for (const extension of ['mov', 'mp4', 'wav', 'mp3', 'usdz', 'glb', 'gltf', 'blend', 'fbx', 'obj', 'ply', 'spz', 'pdf', 'docx', 'md', 'txt']) {
      const path = join(worktree, extension, build); write(join(path, `personal.${extension}`));
      assert.match(contentReason(d, item(path)), /personal file/, `${build}/${extension}`);
    }
    const path = join(worktree, 'images', build); write(join(path, 'icon.png')); write(join(path, 'texture.jpg'));
    assert.equal(contentReason(d, item(path)), '', `${build} with generated pictures`);
  }
});

test('dependency caches, result bundles and DerivedData exempt their generated media but still respect references', t => {
  const { d, worktree, item, write } = fixture(t); d.referenceText.set('sample', '');
  for (const build of ['node_modules', '.npm', '.pnpm-store', '.yarn-cache', 'proof.xcresult', 'DerivedData']) {
    const path = join(worktree, 'dist', build);
    write(join(path, 'clip.mp4')); write(join(path, 'mesh.glb')); write(join(path, 'guide.pdf'));
    assert.equal(contentReason(d, item(join(worktree, 'dist'))), '', build);
    d.referenceText.set('sample', `Review ${build}/clip.mp4`);
    assert.match(contentReason(d, item(join(worktree, 'dist'))), /reference/);
    d.referenceText.set('sample', '');
  }
});

test('the git-copy exemption requires an identical tracked file outside the removed folder in this worktree', async t => {
  const { spawnSync } = await import('node:child_process');
  const { d, worktree, item, write } = fixture(t); d.referenceText.set('sample', '');
  const git = args => spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.equal(git(['init', '--quiet']).status, 0);
  const source = join(worktree, 'assets', 'film.mp4'), output = join(worktree, 'dist', 'renamed.mp4');
  write(source, 'tracked source bytes'); write(output, 'tracked source bytes');
  assert.equal(git(['add', '--', 'assets/film.mp4']).status, 0);
  d.exec = (file, args) => spawnSync(file, args, { encoding: 'utf8', timeout: 5000 });
  assert.equal(contentReason(d, item(join(worktree, 'dist'))), '');
  write(output, 'different data bytes'); // same length alone is not proof
  assert.match(contentReason(d, item(join(worktree, 'dist'))), /personal file/);
  write(output, 'tracked source bytes');
  assert.equal(git(['rm', '--cached', '--quiet', '--', 'assets/film.mp4']).status, 0);
  assert.match(contentReason(d, item(join(worktree, 'dist'))), /personal file/, 'untracked copy does not count');
  assert.equal(git(['add', '--', 'dist/renamed.mp4']).status, 0);
  assert.match(contentReason(d, item(join(worktree, 'dist'))), /personal file/, 'tracked file inside removed folder does not count');
  assert.equal(git(['add', '--', 'assets/film.mp4']).status, 0);
  fs.unlinkSync(source); fs.symlinkSync(output, source);
  assert.match(contentReason(d, item(join(worktree, 'dist'))), /personal file/, 'a source symlink is not a surviving copy');
});

import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { referencesFromHub, REFERENCE_TIMEOUT_MS } from '../../lib/disk-hub.mjs';
import { referenceIndex } from '../../lib/disk-references.mjs';

test('3 MB board reference fetch and index benchmark uses a bounded local HTTP fixture', { timeout: 15000 }, async t => {
  const payload = `{"tasks":${board(3 * 1024 ** 2)}}`;
  assert.ok(Buffer.byteLength(payload) >= 3 * 1024 ** 2);
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(req.url.startsWith('/tasks?') ? payload : req.url.startsWith('/live/item?')
      ? JSON.stringify({ item: { versions: [{ path: 'old-proof/scene.glb' }] } })
      : JSON.stringify({ complete: true, items: Array.from({ length: 8 }, (_, i) => ({ id: `fixture-${i}`, versions: [{ path: 'old-proof/scene.glb' }] })) }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const hub = `http://127.0.0.1:${server.address().port}`;
  const samples = [];
  for (let i = 0; i < 3; i++) {
    const start = performance.now();
    const text = await referencesFromHub('sample', { hub, request: fetch, signers: ['fixture'], loadKey: () => ({ name: 'fixture', privkey: 'unused-fixture' }) });
    const fetched = performance.now();
    assert.ok(text && Buffer.byteLength(text) >= 3 * 1024 ** 2);
    const index = referenceIndex(new Map([['sample', text]]), 'sample');
    assert.ok(index.containers.has('.agent-bus-out/19093'));
    samples.push({ fetchMs: +(fetched - start).toFixed(1), indexMs: +(performance.now() - fetched).toFixed(1) });
  }
  t.diagnostic(JSON.stringify({ boardBytes: Buffer.byteLength(payload), liveVersions: 8, samples, budgetMs: REFERENCE_TIMEOUT_MS, transport: 'local HTTP fixture on Linux; not operator Mac network timing' }));
});

test('large-board preview and final cleaner remove unnamed output but list and retain named or personal artifacts', async t => {
  const { buildDiskReport, runClean } = await import('../../lib/disk.mjs');
  const { d, worktree, write } = fixture(t);
  const unnamed = ['DerivedData', 'node_modules', 'target', 'dist'].map((name, i) => join(worktree, '.agent-bus-out', `qq${80 - i}`, name));
  for (const path of unnamed) write(join(path, 'generated.js'));
  const named = join(worktree, '.agent-bus-out', '19093', 'target'); write(join(named, 'compiled.o'));
  const personal = join(worktree, 'dist'); write(join(personal, 'film-private.mp4'), 'personal work');
  const options = { ...d, now: Date.now() + 10000, cardStates: new Map(), cwds: () => [], log: () => {},
    fs: { ...fs, statfsSync: () => ({ bavail: 2, blocks: 100, bsize: 1 }) }, exec: () => ({ status: 0, stdout: '' }) };
  const report = buildDiskReport(options);
  assert.ok(unnamed.every(path => report.plan.some(row => row.path === path)), JSON.stringify(report.kept));
  assert.ok(report.kept.some(row => row.path === personal && row.project === 'sample' && row.bytes > 0 && row.ageMs >= 0 && /personal file/.test(row.reason)));
  const results = await runClean(report, options);
  assert.ok(unnamed.every(path => results.some(row => row.path === path && row.ok)), JSON.stringify(results));
  assert.ok(unnamed.every(path => !fs.existsSync(path)));
  assert.ok(fs.existsSync(personal)); assert.ok(fs.existsSync(named));
});

test('reference retrieval fails closed within its total budget', { timeout: 1000 }, async () => {
  const start = performance.now();
  const text = await referencesFromHub('sample', { hub: 'http://fixture.invalid', timeoutMs: 15, requestTimeoutMs: 50,
    signers: ['fixture'], loadKey: () => ({ name: 'fixture', privkey: 'unused-fixture' }),
    request: async (url, { signal }) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve({ ok: true, json: async () => ({ tasks: [], items: [] }) }), 100);
      signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
    }) });
  assert.equal(text, null);
  assert.ok(performance.now() - start < 300);
});
