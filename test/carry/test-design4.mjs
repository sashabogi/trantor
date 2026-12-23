// #17754: recovery preserves the interrupted checkout; only plain checkouts permit an in-place move.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {started, cloned, saved, PROJECT, visible} from './_world.mjs';
import {fault} from './_fault.mjs';
import {recoverCarry, carryBackups} from '../../lib/carry.mjs';
import {contentReason} from '../../lib/carry/policy.mjs';
const applying = `name === 'spawnSync' && args[1]?.includes('read-tree') && args[1]?.includes('-u')`;
const files = m => Object.fromEntries(Object.entries(visible(m)).filter(([p]) => !p.startsWith('.git')));
async function incoming() {
  const w = cloned(started());
  w.laptop.put('README.txt', 'incoming\n');
  w.laptop.git('add', 'README.txt'); w.laptop.git('commit', '-qm', 'incoming');
  await saved(w.laptop);
  return w;
}
for (const condition of ['diverged', 'nested', 'submodule']) test(`review4 1: crash before checks preserves ${condition} checkout`, async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  if (condition === 'diverged') { b.put('README.txt', 'desk commit'); b.git('add', '.'); b.git('commit', '-qm', 'desk'); }
  else {
    fs.mkdirSync(b.at('other')); b.git('-C', b.at('other'), 'init', '-q');
    b.put('other/tracked', 'nested base'); b.git('-C', b.at('other'), 'add', '.'); b.git('-C', b.at('other'), 'commit', '-qm', 'nested');
    b.put('other/owner', 'uncommitted nested owner');
    if (condition === 'submodule') { b.git('add', 'other'); b.git('commit', '-qm', 'gitlink'); }
    a.put('other', 'incoming file');
  }
  a.put('README.txt', 'incoming'); await saved(a);
  const before = files(b), head = b.git('rev-parse', 'HEAD');
  assert.equal((await fault(b, {match: `name === 'spawnSync' && args[1]?.includes('repack')`})).killed, true);
  const result = await recoverCarry({project: PROJECT, env: b.env});
  assert.deepEqual(files(b), before); assert.equal(b.git('rev-parse', 'HEAD'), head);
  assert.notEqual(result.status, 'restored'); assert.equal(b.has('.git/index.lock'), false);
});
test('review4 2: recovery never runs a checkout command and keeps a live editor save', async () => {
  const {desk: b} = await incoming(); await fault(b, {match: applying});
  b.put('README.txt', 'owner after crash'); const before = files(b);
  const result = await fault(b, {action: 'recoverCarry', setup: `
    const original = cp.spawnSync;
    cp.spawnSync = (cmd, args, options) => {
      if (args.includes(root) && args.includes('read-tree') && args.includes('-u')) {
        fs.writeFileSync(root + '/README.txt', 'owner during recovery');
      }
      return original(cmd, args, options);
    };
  `});
  assert.deepEqual(files(b), before); assert.equal(result.status, 'fresh');
  assert.ok(result.dir && result.dir !== b.dir); assert.equal(fs.readFileSync(join(result.dir, 'README.txt'), 'utf8'), 'incoming\n');
});
for (const where of ['worktree', 'diverged-branch', 'sparse', 'missing-filter', 'broken-filter']) test(`review4 4 5: ${where} uses a fresh folder without changing the original`, async () => {
  const {laptop: a, desk: b} = cloned(started());
  a.git('checkout', '-qb', 'feat'); a.put('README.txt', 'incoming'); a.git('add', '.'); a.git('commit', '-qm', 'incoming');
  if (where === 'worktree') b.git('worktree', 'add', '-qb', 'feat', b.dir + '-seat');
  if (where === 'diverged-branch') {
    b.git('checkout', '-qb', 'feat'); b.put('README.txt', 'other branch'); b.git('add', '.'); b.git('commit', '-qm', 'other');
    b.git('checkout', '-q', 'main');
  }
  if (where === 'sparse') { b.git('sparse-checkout', 'init', '--cone'); b.git('sparse-checkout', 'set', 'src'); }
  if (['missing-filter', 'broken-filter'].includes(where)) {
    a.put('.gitattributes', 'README.txt filter=rot\n'); a.git('config', 'filter.rot.clean', 'tr a-z n-za-m');
    a.git('config', 'filter.rot.smudge', 'tr a-z n-za-m'); a.git('add', '.'); a.git('commit', '-qm', 'filter');
    if (where === 'broken-filter') {
      b.git('config', 'filter.rot.clean', 'cat'); b.git('config', 'filter.rot.smudge', 'carry-filter-that-is-not-installed');
    }
  }
  await saved(a); const before = files(b), refs = b.git('show-ref'), index = b.read('.git/index');
  const result = await b.restore(); assert.equal(result.status, 'fresh', result.message);
  assert.deepEqual(files(b), before); assert.equal(b.git('show-ref'), refs); assert.equal(b.read('.git/index'), index);
});
for (const condition of ['damaged-state', 'moved']) test(`review4 6: ${condition} retains a discoverable journal and releases the owned lock`, async () => {
  const {desk: b} = await incoming(); await fault(b, {match: applying});
  if (condition === 'damaged-state') fs.writeFileSync(join(b.bus, 'carry', PROJECT + '.json'), '{');
  else {
    fs.renameSync(b.dir, b.dir + '-moved');
    const first = await recoverCarry({project: PROJECT, env: b.env}); assert.notEqual(first.status, 'ok');
    fs.renameSync(b.dir + '-moved', b.dir);
  }
  const before = files(b); const result = await recoverCarry({project: PROJECT, env: b.env});
  assert.equal(b.has('.git/index.lock'), false, result.message); assert.deepEqual(files(b), before);
});
test('review4 7: interrupted apply always names the original before ref', async () => {
  const {desk: b} = await incoming(); await fault(b, {match: applying});
  const original = JSON.parse(fs.readFileSync(join(b.bus, 'carry', PROJECT + '.json'))).journal.before;
  b.put('README.txt', 'late owner'); const result = await recoverCarry({project: PROJECT, env: b.env});
  assert.equal(result.backup.id, original.ref.split('/').at(-1));
  const backup = await carryBackups({project: PROJECT, env: b.env, id: result.backup.id});
  assert.equal(fs.readFileSync(join(backup.dir, 'README.txt'), 'utf8'), 'hello\n');
});
test('review4 medium: unignored local .env outside changed paths does not block restore', async () => {
  const {desk: b} = await incoming(); b.put('.env', 'LOCAL_ONLY=value');
  assert.equal((await b.restore()).status, 'restored'); assert.equal(b.read('.env'), 'LOCAL_ONLY=value');
});
for (const extension of ['js', 'py', 'sh']) test(`review4 medium: literal password in ${extension} stays local`, () => {
  assert.ok(contentReason('config.' + extension, Buffer.from('password = "literal-value"')));
  assert.equal(contentReason('code.' + extension, Buffer.from('password = variableName')), '');
  assert.equal(contentReason('code.' + extension, Buffer.from('password: string')), '');
  if (extension === 'sh') {
    assert.ok(contentReason('config.sh', Buffer.from('password=literal-value')));
    assert.equal(contentReason('config.sh', Buffer.from('password=$variable')), '');
  }
});
test('review4 medium: untracked count limit lists the folder without carrying it', async () => {
  const {laptop: a} = started();
  for (let i = 0; i < 5001; i++) a.put('generated/' + i, 'x');
  const row = await saved(a); assert.ok(row.skipped.some(r => r.path === 'generated/' || r.path === '.'));
  assert.equal(a.git('--git-dir', join(a.bus, 'carry', PROJECT + '.git'), 'ls-tree', '-r', '--name-only', row.manifest.work).includes('generated/'), false);
});
test('review4 medium: quiet refusal exits four and help names mode limits', () => {
  const {desk: b} = cloned(started());
  const cli = new URL('../../bin/carry.mjs', import.meta.url).pathname;
  const row = spawnSync(process.execPath, [cli, 'restore', PROJECT, '--json'], {env: b.env, encoding: 'utf8'});
  assert.equal(row.status, 4, row.stdout + row.stderr);
  b.config({carryRemote: 'not a repository'});
  const error = spawnSync(process.execPath, [cli, 'restore', PROJECT, '--quiet', '--json'], {env: b.env, encoding: 'utf8'});
  assert.equal(error.status, 1, error.stdout + error.stderr);
  const help = spawnSync(process.execPath, [cli, '--help'], {env: b.env, encoding: 'utf8'});
  assert.match(help.stdout + help.stderr, /600.*444|444.*600/);
});

test('review4 6: the plain recover command finds a journal from the renamed checkout', async () => {
  const {desk: b} = await incoming(); await fault(b, {match: applying});
  const dir = b.dir + '-renamed'; fs.renameSync(b.dir, dir);
  const cli = new URL('../../bin/carry.mjs', import.meta.url).pathname;
  const row = spawnSync(process.execPath, [cli, 'recover', PROJECT, '--json'], {env: b.env, cwd: dir, encoding: 'utf8'});
  assert.equal(row.status, 3, row.stdout + row.stderr);
  assert.equal(JSON.parse(row.stdout).projects[0].status, 'fresh');
  assert.equal(fs.existsSync(join(dir, '.git/index.lock')), false);
  assert.equal(fs.readFileSync(join(dir, 'README.txt'), 'utf8'), 'incoming\n');
});
