import { PROJECT, cloned, ok, saved, started } from './_world.mjs';
import { fault } from './_fault.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { carryBackups } from '../../lib/carry.mjs';

const displace = "name === 'renameSync' && String(args[0]) === root + '/README.txt'";
const swap = "name === 'linkSync' && String(args[1]) === root + '/.git/index.lock'";
const install = "name === 'linkSync' && String(args[1]) === root + '/README.txt'";
async function fixture() {
  const w = cloned(started());
  w.laptop.put('README.txt', 'incoming');
  w.laptop.put('newdir/file', 'new file');
  w.laptop.git('add', '-A'); await saved(w.laptop);
  return w;
}
const usable = m => { assert.equal(m.has('.git/index.lock'), false); m.git('status', '--porcelain'); m.git('add', '--dry-run', 'README.txt'); };

for (const change of ['none', 'folder', 'edit', 'index', 'head', 'move']) {
  test('review2 double kill recovery after ' + change, async () => {
    const w = await fixture(), b = w.desk;
    const point = change === 'folder' ? "name === 'linkSync' && String(args[1]) === root + '/newdir/file'" : displace;
    assert.equal((await fault(b, { match: point })).killed, true);
    usable(b);
    if (change === 'folder') rmSync(b.at('newdir'), { recursive: true, force: true });
    if (change === 'edit') b.put('README.txt', 'owner typing');
    if (change === 'index') { b.put('owner', 'staged'); b.git('add', 'owner'); }
    if (change === 'head') b.git('checkout', '-qb', 'owner');
    let moved = '';
    if (change === 'move') { moved = b.dir + '-moved'; renameSync(b.dir, moved); }
    rmSync(w.vault, { recursive: true });
    if (['none', 'folder'].includes(change)) {
      assert.equal((await fault(b, { match: change === 'folder' ? point : install })).killed, true);
      usable(b);
    }
    const row = await b.restore(moved ? { dir: moved } : {});
    assert.ok(['restored', 'decision'].includes(row.status), row.message);
    assert.match(row.message, /backup/i);
    if (change === 'edit') assert.equal(b.read('README.txt'), 'owner typing');
    if (!moved) usable(b);
    assert.equal(existsSync(join(b.bus, 'carry', PROJECT + '.active')), false);
    const next = await carryBackups({ project: PROJECT, env: b.env });
    ok(next, 'ok'); assert.equal(next.backups.length, 1);
  });
}

test('review2 kill in index swap is repaired by status and foreign content stays', async () => {
  const { desk: b } = await fixture();
  assert.equal((await fault(b, { match: swap })).killed, true);
  assert.equal(b.has('.git/index.lock'), true);
  await b.status(); usable(b);
  const w = await fixture(), c = w.desk;
  assert.equal((await fault(c, { match: swap })).killed, true);
  rmSync(c.at('.git/index.lock')); writeFileSync(c.at('.git/index.lock'), 'foreign');
  await c.status();
  assert.equal(c.read('.git/index.lock'), 'foreign');
});

test('review2 ENOSPC never leaves a persistent restore or git lock', async () => {
  for (const match of [displace, install, "name === 'writeFileSync' && String(args[0]).includes('next-')", "name === 'writeFileSync' && String(args[0]).includes('carry-index-')"]) {
    const { desk: b } = await fixture();
    const row = await fault(b, { match, effect: 'space', after: false });
    assert.ok(['decision', 'error'].includes(row.status), row.message);
    usable(b);
    const next = await b.restore();
    assert.ok(['decision', 'restored', 'already'].includes(next.status), next.message);
    usable(b);
  }
});

test('review2 a Finder file created after a kill does not trigger rollback or lose originals', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  rmSync(a.at('README.txt')); a.put('README.txt/inside', 'incoming'); await saved(a);
  const ignore = join(b.home, 'ignore'); writeFileSync(ignore, '.DS_Store\n'); b.git('config', 'core.excludesfile', ignore);
  const match = "name === 'linkSync' && String(args[1]) === root + '/README.txt/inside'";
  assert.equal((await fault(b, { match })).killed, true);
  b.put('README.txt/.DS_Store', 'finder bytes');
  const row = await b.restore();
  ok(row, 'restored');
  assert.equal(b.read('README.txt/.DS_Store'), 'finder bytes');
  assert.equal(b.has('.git/index.lock'), false);
  const backups = await carryBackups({ project: PROJECT, env: b.env });
  const recovered = await carryBackups({ project: PROJECT, env: b.env, id: backups.backups[0].id });
  assert.equal(readFileSync(join(recovered.dir, 'README.txt'), 'utf8'), 'hello\n');
});

test('review2 an index staged after planning stays staged', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const row = await fault(b, { setup: `
    const mkdir = fs.mkdirSync; let edited = false;
    fs.mkdirSync = (path, ...args) => {
      const result = mkdir(path, ...args);
      if (!edited && String(path).includes('/demo-app.backups/')) {
        edited = true;
        const oid = cp.spawnSync('git', ['-C', root, 'hash-object', '-w', '--stdin'], {input: 'owner staged bytes', encoding: 'utf8'}).stdout.trim();
        cp.spawnSync('git', ['-C', root, 'update-index', '--cacheinfo', '100644,' + oid + ',README.txt']);
      }
      return result;
    };
  ` });
  ok(row, 'decision');
  assert.equal(b.git('show', ':README.txt'), 'owner staged bytes');
  assert.equal(b.read('README.txt'), 'hello\n');
  assert.equal(b.has('.git/index.lock'), false);
});

test('review2 conflicting plans do not import objects into the checkout', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('new-commit', 'incoming'); a.git('add', '-A'); a.git('commit', '-qm', 'incoming'); await saved(a);
  b.put('README.txt', 'owner edits');
  const objects = () => b.git('cat-file', '--batch-all-objects', '--batch-check=%(objectname)').split('\n').sort();
  const before = objects();
  ok(await b.restore(), 'decision');
  assert.deepEqual(objects(), before);
  assert.equal(b.read('README.txt'), 'owner edits');
});

test('displaced file directories are synced before incoming bytes are installed', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const row = await fault(b, {setup: `
    const paths = new Map(), open = fs.openSync, close = fs.closeSync, sync = fs.fsyncSync, link = fs.linkSync;
    let durable = false;
    fs.openSync = (path, ...args) => { const fd = open(path, ...args); paths.set(fd, String(path)); return fd; };
    fs.closeSync = fd => { paths.delete(fd); return close(fd); };
    fs.fsyncSync = fd => { const result = sync(fd); if (paths.get(fd) === root + '/.git/carry-displaced') durable = true; return result; };
    fs.linkSync = (src, dst, ...args) => {
      if (String(dst) === root + '/README.txt' && !durable) throw new Error('displaced directory was not synced');
      return link(src, dst, ...args);
    };
  `});
  ok(row, 'restored'); assert.equal(b.read('README.txt'), 'incoming');
});
