import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, openSync, ftruncateSync, closeSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { prepareFolder, firstVersion } from '../../lib/genesis/folder.mjs';
import { drillEnv } from '../drill-env.mjs';
import { inspectFolder } from '../../lib/genesis/inspect.mjs';
const scratch = resolve('.agent-bus-out/18653');
mkdirSync(scratch, { recursive: true });
function fixture(t) {
  const home = mkdtempSync(join(scratch, 'review-'));
  const folder = join(home, 'project'); mkdirSync(folder);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = drillEnv({ HOME: home, TRANTOR_DEV_ROOT: join(home, 'projects'), GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1' });
  const file = (path, bytes = 100) => {
    const target = join(folder, path); mkdirSync(dirname(target), { recursive: true });
    const fd = openSync(target, 'w'); ftruncateSync(fd, bytes); closeSync(fd);
  };
  return { folder, env, file };
}
function designTree(t) {
  const f = fixture(t), { file } = f;
  for (const path of ['CLAUDE.md', 'README.md', 'app/AGENTS.md', 'app/CLAUDE.md', 'app/GEMINI.md', 'app/HANDOFF.md']) file(path);
  file('app/project.yml'); file('app/src/main.swift'); file('app/assets/model.glb', 19_000_000); file('app/assets/video.mp4', 20_000_000); file('app/design/screen.png', 15_000_000);
  file('models/body.bin', 600_000_000); file('models/README.md');
  for (let i = 0; i < 20; i++) file(`blender/frame-${i}.blend`, 12_000_000);
  file('blender/make.py'); file('blender/work-env/pyvenv.cfg'); file('blender/work-env/lib/site-packages/module.py', 35_000_000);
  file('blender/work-env/lib/site-packages/cert.pem'); file('blender/work-env/BRIEF.md');
  file('render-core/.git/objects/pack/data.pack', 90_000_000); file('render-core/src/main.cpp', 15_000_000); file('render-core/PRD.md');
  for (let i = 0; i < 9; i++) { file(`first-version/renders/frame-${i}.png`, 12_000_000); file(`renders/frame-${i}.png`, 11_000_000); }
  file('first-version/blender/make.py');
  file('rent/env/pyvenv.cfg'); file('rent/env/lib/site-packages/module.py', 170_000_000); file('rent/env/lib/site-packages/ca.pem'); file('rent/run.sh');
  file('.env'); file('.env.example'); file('.env.sample'); file('own.key');
  return f;
}
test('media-heavy folders and dependencies form compact rows while own scripts remain', async t => {
  const f = designTree(t); const got = await inspectFolder(f.folder, { env: f.env });
  for (const path of ['models', 'blender', 'render-core', 'first-version', 'rent', 'renders']) assert(got.big.some(row => row.path === path), `Missing ${path}`);
  assert(got.restBytes <= 100_000_000, `Would include ${got.restBytes} bytes`);
  const blender = got.big.find(row => row.path === 'blender'); assert.equal(blender.partial, true);
  assert(blender.patterns.length <= 3, JSON.stringify(blender.patterns));
  assert(blender.patterns.some(p => p.includes('*.blend'))); assert(!blender.patterns.includes('/blender/'));
  assert(!got.big.some(row => row.path === 'app'), 'The small app assets remain with the app');
});
test('nested repositories are visible and their contents and Git storage are counted once', async t => {
  const f = fixture(t); f.file('engine/.git/objects/pack/a.pack', 20_000_000); f.file('engine/src/main.c', 1000); f.file('own.py', 200);
  const got = await inspectFolder(f.folder, { env: f.env });
  assert.deepEqual(got.big, [{ path: 'engine', bytes: 20_001_000, patterns: ['/engine/'], partial: false }]);
  assert.equal(got.restBytes, 200);
});
test('handoff and other first-message files outrank README and exclude harness or omitted files', async t => {
  const f = designTree(t); f.file('docs/KICKOFF.md'); f.file('docs/brief.md'); f.file('docs/PRD.md');
  const got = await inspectFolder(f.folder, { env: f.env });
  assert.deepEqual(got.files.map(f => f.path), ['app/HANDOFF.md', 'docs/KICKOFF.md', 'docs/brief.md', 'docs/PRD.md']);
});
test('sensitive names only list what would go in and allow environment examples', async t => {
  const f = designTree(t); const got = await inspectFolder(f.folder, { env: f.env });
  assert.deepEqual(got.sensitive.sort(), ['.env', 'own.key']);
  const g = fixture(t); g.file('.env.example', 40); g.file('.env.sample', 50); g.file('.env', 60);
  const examples = await inspectFolder(g.folder, { env: g.env }); assert.equal(examples.restBytes, 90);
});
test('dependency names and pyvenv markers work at every depth, including small folders', async t => {
  const f = fixture(t);
  const dirs = ['node_modules', 'site-packages', 'vendor', '__pycache__', 'target', 'DerivedData', '.build'];
  for (const name of dirs) f.file(`src/tools/${name}/pkg/data`, 1000);
  f.file('src/runtime/custom-environment/pyvenv.cfg'); f.file('src/runtime/custom-environment/lib/pkg.py', 2000);
  f.file('src/main.py', 400);
  const got = await inspectFolder(f.folder, { env: f.env });
  assert.equal(got.restBytes, 400);
  const patterns = got.big.flatMap(row => row.patterns);
  for (const name of dirs) assert(patterns.includes(`/src/tools/${name}/`), `Missing ${name}`);
  assert(patterns.includes('/src/runtime/custom-environment/'));
});

test('accepting the proposed patterns commits own scripts and examples, not the large folders', async t => {
  const f = designTree(t);
  writeFileSync(f.env.GIT_CONFIG_GLOBAL, '[user]\nname = Example User\nemail = user@example.test\n');
  const got = await inspectFolder(f.folder, { env: f.env });
  const plan = await prepareFolder({ name: 'design', folder: f.folder, env: f.env, leaveOut: got.big.flatMap(row => row.patterns) });
  await firstVersion(plan);
  const listing = spawnSync('git', ['ls-files', '-z'], { cwd: f.folder, env: f.env, encoding: 'utf8', timeout: 10000 });
  assert.equal(listing.status, 0, listing.stderr);
  const files = listing.stdout.split('\0');
  for (const path of ['blender/make.py', 'first-version/blender/make.py', 'rent/run.sh', 'app/HANDOFF.md', 'app/assets/model.glb', '.env.example', '.env.sample']) assert(files.includes(path), `Lost ${path}`);
  assert(!files.some(path => /frame-|site-packages|render-core|models\/|own.key|^\.env$/.test(path)), JSON.stringify(files));
});
