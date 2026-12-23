import { PROJECT, cloned, ok, saved, started } from './_world.mjs';
import { fault } from './_fault.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { carryBackups } from '../../lib/carry.mjs';

const displace = "name === 'spawnSync' && args[1].includes('read-tree') && args[1].includes('-u')";
const swap = "name === 'linkSync' && String(args[1]) === root + '/.git/index.lock'";
const install = "name === 'spawnSync' && args[1].includes('checkout') && args[1].includes('--detach')";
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
    const point = displace;
    assert.equal((await fault(b, { match: point })).killed, true);
    assert.equal(b.has('.git/index.lock'), true);
    if (['index', 'head'].includes(change)) rmSync(b.at('.git/index.lock'));
    if (change === 'folder') rmSync(b.at('newdir'), { recursive: true, force: true });
    if (change === 'edit') b.put('README.txt', 'owner typing');
    if (change === 'index') { b.put('owner', 'staged'); b.git('add', 'owner'); }
    if (change === 'head') b.git('checkout', '-qb', 'owner');
    let moved = '';
    if (change === 'move') { moved = b.dir + '-moved'; renameSync(b.dir, moved); }
    rmSync(w.vault, { recursive: true });
    if (['none', 'folder'].includes(change)) {
      assert.equal((await fault(b, { match: install })).killed, true);
      assert.equal(b.has('.git/index.lock'), false);
      assert.equal(JSON.parse(readFileSync(join(b.bus, 'carry', PROJECT + '.json'))).journal.copying, true);
    }
    const row = await b.restore(moved ? { dir: moved } : {});
    assert.ok(['fresh', 'decision'].includes(row.status), row.message);
    assert.match(row.message, /recover/i);
    if (change === 'edit') assert.equal(b.read('README.txt'), 'owner typing');
    if (!moved) usable(b);
    assert.equal(existsSync(join(b.bus, 'carry', PROJECT + '.active')), false);
    const next = await carryBackups({ project: PROJECT, env: b.env });
    ok(next, 'ok'); assert.ok(next.backups.length >= 1);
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
  for (const match of [displace, "name === 'writeFileSync' && String(args[0]).endsWith('/index.lock')"]) {
    const { desk: b } = await fixture();
    const row = await fault(b, { match, effect: 'space', after: false });
    assert.ok(['fresh', 'decision', 'error'].includes(row.status), row.message);
    usable(b);
    const next = await b.restore();
    assert.ok(['fresh', 'decision', 'restored', 'already'].includes(next.status), next.message);
    usable(b);
  }
});

test('review2 a Finder file created after a kill does not trigger rollback or lose originals', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  rmSync(a.at('README.txt')); a.put('README.txt/inside', 'incoming'); await saved(a);
  const ignore = join(b.home, 'ignore'); writeFileSync(ignore, '.DS_Store\n'); b.git('config', 'core.excludesfile', ignore);
  const match = displace;
  assert.equal((await fault(b, { match })).killed, true);
  b.put('README.txt/.DS_Store', 'finder bytes');
  const row = await b.restore();
  ok(row, 'fresh');
  assert.equal(b.read('README.txt/.DS_Store'), 'finder bytes');
  assert.equal(b.has('.git/index.lock'), false);
  const backups = await carryBackups({ project: PROJECT, env: b.env });
  const recovered = await carryBackups({ project: PROJECT, env: b.env, id: row.backup.id });
  assert.equal(readFileSync(join(recovered.dir, 'README.txt'), 'utf8'), 'hello\n');
});

test('review2 an index staged after planning stays staged', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  b.put('README.txt', 'owner staged bytes'); b.git('add', 'README.txt'); b.put('README.txt', 'hello\n');
  const row = await b.restore();
  ok(row, 'fresh');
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
  ok(await b.restore(), 'fresh');
  assert.deepEqual(objects(), before);
  assert.equal(b.read('README.txt'), 'owner edits');
});

test('carry writes only Git metadata while Git moves checkout files', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const row = await fault(b, { setup: `
    for (const name of ['writeFileSync', 'renameSync', 'linkSync', 'rmSync']) {
      const original = fs[name];
      fs[name] = (...args) => {
        for (const path of args.slice(0, name === 'linkSync' || name === 'renameSync' ? 2 : 1)) {
          if (String(path).startsWith(root + '/') && !String(path).startsWith(root + '/.git/')) throw new Error('carry wrote checkout content');
        }
        return original(...args);
      };
    }
  `});
  ok(row, 'restored'); assert.equal(b.read('README.txt'), 'incoming');
});
