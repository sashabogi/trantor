import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, openSync, ftruncateSync, closeSync, symlinkSync, chmodSync } from 'node:fs';
import { join, resolve } from 'node:path';
import childProcess, { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { drillEnv } from '../drill-env.mjs';
import { inspectFolder, git as readGit } from '../../lib/genesis/inspect.mjs';
import { prepareFolder, firstVersion, runGit } from '../../lib/genesis/folder.mjs';
import { checkoutFor, resolveProject } from '../../lib/project.mjs';
const scratch = resolve('.agent-bus-out/18653');
mkdirSync(scratch, { recursive: true });
function fixture(t, identity = true) {
  const home = mkdtempSync(join(scratch, 'folder-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = drillEnv({ HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), TRANTOR_DEV_ROOT: join(home, 'projects') });
  for (const key of Object.keys(env)) if (/^GIT_(AUTHOR|COMMITTER|DIR|WORK_TREE|INDEX|CONFIG_COUNT)/.test(key)) delete env[key];
  const git = (dir, ...args) => spawnSync('git', args, { cwd: dir, env, encoding: 'utf8', timeout: 10000 });
  if (identity) { git(home, 'config', '--global', 'user.name', 'Example User'); git(home, 'config', '--global', 'user.email', 'user@example.test'); }
  const dir = join(home, 'Entwürfe with spaces'); mkdirSync(dir);
  return { home, dir, env, git };
}
function sparse(path, size) { const fd = openSync(path, 'w'); ftruncateSync(fd, size); closeSync(fd); }
test('creation Git commands have no kill timer while inspection reads stay bounded', t => {
  const calls = [];
  const stub = t.mock.method(childProcess, 'spawnSync', (command, args, options) => {
    calls.push({ command, args, options }); return { status: 0, stdout: 'ok\n' };
  });
  syncBuiltinESMExports();
  try {
    runGit(scratch, ['clone', '--', 'fixture', '.'], {});
    runGit(scratch, ['commit', '-m', 'Start project'], {});
    readGit(scratch, ['rev-parse', '--verify', 'HEAD'], {});
    assert.deepEqual(calls.map(call => call.options.timeout), [0, 0, 1500]);
  } finally { stub.mock.restore(); syncBuiltinESMExports(); }
});
test('inspect is read only, excludes secrets, measures sparse files and preserves mixed source', async t => {
  const { dir, home, env } = fixture(t);
  mkdirSync(join(dir, 'blender')); sparse(join(dir, 'blender', 'scene.blend'), 3 * 1024 ** 3);
  writeFileSync(join(dir, 'blender', 'make.py'), 'print(1)');
  writeFileSync(join(dir, 'README.md'), 'Design'); writeFileSync(join(dir, '.env'), 'PASSWORD=fixture');
  writeFileSync(join(dir, 'private.pem'), 'fixture'); symlinkSync(home, join(dir, 'outside'));
  const got = await inspectFolder(dir, { env });
  assert.equal(got.name, 'entwurfe-with-spaces'); assert.equal(got.git, 'none');
  assert.equal(got.big[0].bytes, 3 * 1024 ** 3); assert.equal(got.big[0].partial, true);
  assert.deepEqual(got.big[0].patterns, ['/blender/**/*.blend']);
  assert.deepEqual(got.files.map(f => f.path), ['README.md']);
  assert.deepEqual(got.sensitive.sort(), ['.env', 'private.pem']); assert.equal(got.incomplete, false);
  assert.equal(existsSync(join(dir, '.git')), false);
});
test('first version excludes sensitive, selected, staged and nested repository files', async t => {
  const { dir, env, git } = fixture(t);
  writeFileSync(join(dir, 'README.md'), 'source'); writeFileSync(join(dir, '.env'), 'secret');
  writeFileSync(join(dir, '.gitignore'), '# my lines\n'); mkdirSync(join(dir, 'assets')); sparse(join(dir, 'assets', 'film.mov'), 3 * 1024 ** 3);
  mkdirSync(join(dir, 'nested')); git(join(dir, 'nested'), 'init', '-b', 'main');
  const plan = await prepareFolder({ name: 'different-name', folder: dir, leaveOut: ['/assets/'], env });
  await firstVersion(plan);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').stdout.trim(), '1');
  const files = git(dir, 'ls-files').stdout.trim().split('\n');
  assert(files.includes('README.md')); assert(!files.includes('.env')); assert(!files.some(f => f.startsWith('assets') || f.startsWith('nested')));
  assert(readFileSync(join(dir, '.gitignore'), 'utf8').startsWith('# my lines\n'));
  assert.equal(resolveProject(dir, env), 'different-name');
  const again = await prepareFolder({ name: 'different-name', folder: dir, leaveOut: ['/assets/'], env }); await firstVersion(again);
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').stdout.trim(), '1');
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8').split('/assets/').length, 2);
});
test('missing Git identity refuses before any change', async t => {
  const { dir, env } = fixture(t, false); writeFileSync(join(dir, 'README.md'), 'keep');
  await assert.rejects(prepareFolder({ name: 'demo', folder: dir, env }), /Git.*name.*email/);
  assert.equal(existsSync(join(dir, '.git')), false); assert.equal(existsSync(join(dir, '.trantor')), false);
});
test('unborn Git excludes a secret already staged; existing history gets no commit', async t => {
  const { dir, env, git } = fixture(t); git(dir, 'init', '-b', 'main');
  writeFileSync(join(dir, '.env'), 'fixture'); writeFileSync(join(dir, 'app.js'), 'source'); git(dir, 'add', '.');
  assert.equal((await inspectFolder(dir, { env })).git, 'no-commit');
  await firstVersion(await prepareFolder({ name: 'demo', folder: dir, env }));
  assert(!git(dir, 'ls-files').stdout.includes('.env'));
  const before = git(dir, 'rev-parse', 'HEAD').stdout;
  assert.equal((await inspectFolder(dir, { env })).git, 'ready');
  await firstVersion(await prepareFolder({ name: 'demo', folder: dir, env }));
  assert.equal(git(dir, 'rev-parse', 'HEAD').stdout, before);
});
test('refuses home, filesystem root, project containers and claimed folders', async t => {
  const { dir, home, env, git } = fixture(t);
  await assert.rejects(prepareFolder({ name: 'demo', folder: home, env }), /home folder/);
  await assert.rejects(prepareFolder({ name: 'demo', folder: '/', env }), /root folder/);
  for (const n of ['a', 'b']) { mkdirSync(join(dir, n)); git(join(dir, n), 'init', '-b', 'main'); }
  await assert.rejects(prepareFolder({ name: 'demo', folder: dir, env }), /folder of projects/);
  mkdirSync(join(dir, '.trantor')); writeFileSync(join(dir, '.trantor', 'project.json'), '{"id":"owned"}');
  await assert.rejects(prepareFolder({ name: 'demo', folder: dir, env }), /already.*owned/);
});
test('inspect reports missing, file, unreadable and bounded traversal', async t => {
  const { dir, env } = fixture(t);
  assert.equal((await inspectFolder(join(dir, 'missing'), { env })).exists, false);
  writeFileSync(join(dir, 'file'), 'x'); assert.equal((await inspectFolder(join(dir, 'file'), { env })).isFolder, false);
  assert.equal((await inspectFolder(dir, { env, budgetMs: 0 })).incomplete, true);
  chmodSync(dir, 0);
  try { await assert.rejects(inspectFolder(dir, { env }), /read.*folder/i); } finally { chmodSync(dir, 0o755); }
});
test('name collision elsewhere is reported and refused without writes', async t => {
  const { dir, home, env } = fixture(t);
  const elsewhere = join(home, 'elsewhere'); mkdirSync(elsewhere); mkdirSync(join(home, '.agent-bus'));
  writeFileSync(join(home, '.agent-bus', 'config.json'), JSON.stringify({ projectFolders: { demo: elsewhere } }));
  assert.equal(checkoutFor('demo', env), elsewhere);
  await assert.rejects(prepareFolder({ name: 'demo', folder: dir, env }), /name.*demo.*taken/);
  assert.equal(existsSync(join(dir, '.git')), false);
});
test('an unrelated existing Git history is preserved', async t => {
  const { dir, env, git } = fixture(t);
  git(dir, 'init', '-b', 'main'); writeFileSync(join(dir, 'README.md'), 'existing'); git(dir, 'add', '.'); git(dir, 'commit', '-m', 'Existing history');
  const sha = git(dir, 'rev-parse', 'HEAD').stdout;
  const plan = await prepareFolder({ name: 'history', folder: dir, env });
  assert.equal(await firstVersion(plan), false); assert.equal(git(dir, 'rev-parse', 'HEAD').stdout, sha);
});
test('deep nested repositories and literal metacharacters stay out without losing source', async t => {
  const { dir, env, git } = fixture(t);
  mkdirSync(join(dir, 'work', 'nested'), { recursive: true }); git(join(dir, 'work', 'nested'), 'init', '-b', 'main');
  writeFileSync(join(dir, 'work', 'source.py'), 'source'); writeFileSync(join(dir, '[private].pem'), 'fixture');
  writeFileSync(join(dir, '.gitignore'), '!*.pem\n');
  const plan = await prepareFolder({ name: 'deep', folder: dir, env }); await firstVersion(plan);
  const files = git(dir, 'ls-files').stdout; assert(files.includes('work/source.py')); assert(!files.includes('nested')); assert(!files.includes('.pem'));
});
test('failure during the first commit is retryable and preserves original ignore lines', async t => {
  const { dir, env, git } = fixture(t);
  writeFileSync(join(dir, '.gitignore'), '# original\n'); writeFileSync(join(dir, 'README.md'), 'keep');
  const plan = await prepareFolder({ name: 'retry-commit', folder: dir, leaveOut: ['/cache/'], env });
  writeFileSync(join(dir, '.git', 'index.lock'), 'fixture lock');
  await assert.rejects(firstVersion(plan), /index.lock/); rmSync(join(dir, '.git', 'index.lock'));
  await firstVersion(await prepareFolder({ name: 'retry-commit', folder: dir, leaveOut: ['/cache/'], env }));
  assert.equal(git(dir, 'rev-list', '--count', 'HEAD').stdout.trim(), '1');
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8').split('/cache/').length, 2);
  assert(readFileSync(join(dir, '.gitignore'), 'utf8').startsWith('# original\n'));
});
test('a symbolic link at a generated path is refused before any changes', async t => {
  const { dir, home, env } = fixture(t); const outside = join(home, 'outside-ignore'); writeFileSync(outside, 'keep'); symlinkSync(outside, join(dir, '.gitignore'));
  await assert.rejects(prepareFolder({ name: 'link', folder: dir, env }), /symbolic link/);
  assert.equal(existsSync(join(dir, '.git')), false); assert.equal(readFileSync(outside, 'utf8'), 'keep');
});

test('nested ignore overrides cannot put secrets in the first version', async t => {
  const { dir, env, git } = fixture(t);
  mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src', '.gitignore'), '!.env\n');
  writeFileSync(join(dir, 'src', '.env'), 'fixture'); writeFileSync(join(dir, 'src', 'main.js'), 'source');
  await firstVersion(await prepareFolder({ name: 'secrets', folder: dir, env }));
  assert(!git(dir, 'ls-files').stdout.includes('.env'));
  assert.equal(readFileSync(join(dir, 'src', '.env'), 'utf8'), 'fixture');
});
