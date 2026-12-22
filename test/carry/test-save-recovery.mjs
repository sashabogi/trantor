import { PROJECT, cloned, ok, saved, started } from './_world.mjs';
import { fault } from './_fault.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { existsSync, linkSync, readFileSync, writeFileSync } from 'node:fs';

test('review2 interrupted push is adopted and remote A B A stays writable', async () => {
  const w = started(), a = w.laptop;
  a.put('draft', 'first');
  assert.equal((await fault(a, { action: 'saveCarry', match: "name === 'spawnSync' && args[1].includes('push')" })).killed, true);
  ok(await a.save(), 'saved');
  a.config({ carryRemote: join(w.root, 'second', '<project>.git') });
  a.put('draft', 'second'); await saved(a);
  a.config({ carryRemote: join(w.root, 'vault', '<project>.git') });
  a.put('draft', 'third'); await saved(a);
});

test('review2 status clears an owned swap lock offline after double kill and preserves foreign locks', async () => {
  const { prepareIndex } = await import('../../lib/carry/index.mjs');
  const { laptop: a } = cloned(started());
  await saved(a);
  const index = a.at('.git/index'), before = readFileSync(index);
  const swap = prepareIndex(a.env, PROJECT, index, before, before);
  linkSync(swap.prepared, index + '.lock');
  a.config({ carryRemote: '' });
  const match = "name === 'rmSync' && String(args[0]).endsWith('/index.lock')";
  assert.equal((await fault(a, { action: 'carryStatus', match })).killed, true);
  const again = prepareIndex(a.env, PROJECT, index, before, before);
  linkSync(again.prepared, index + '.lock');
  assert.equal((await fault(a, { action: 'carryStatus', match })).killed, true);
  await a.status();
  assert.equal(existsSync(index + '.lock'), false);
  a.git('add', 'README.txt');
  prepareIndex(a.env, PROJECT, index, before, before);
  writeFileSync(index + '.lock', 'foreign lock');
  await a.status();
  assert.equal(readFileSync(index + '.lock', 'utf8'), 'foreign lock');
});

test('swap ownership keeps every bit of a large inode', async () => {
  const fs = (await import('node:fs')).default;
  const {syncBuiltinESMExports} = await import('node:module');
  const {identity} = await import('../../lib/carry/index.mjs');
  const original = fs.lstatSync, inode = 9007199254740993n;
  try {
    fs.lstatSync = (_path, options) => ({dev: 1, ino: options?.bigint ? inode : Number(inode)});
    syncBuiltinESMExports();
    assert.equal(identity('fixture'), '1:' + inode);
  } finally { fs.lstatSync = original; syncBuiltinESMExports(); }
});

test('an older journal releases only its proven lock and its backup still extracts', async () => {
  const {carryBackups} = await import('../../lib/carry.mjs');
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a); const restored = ok(await b.restore(), 'restored');
  const dir = restored.backup.dir, file = join(dir, 'journal.json');
  const journal = JSON.parse(readFileSync(file));
  delete journal.version; delete journal.staged; delete journal.preparedDir;
  for (const entry of journal.originals) delete entry.aside;
  writeFileSync(file, JSON.stringify(journal));
  writeFileSync(join(b.bus, 'carry', PROJECT + '.active'), JSON.stringify({dir, root: b.dir}));
  const marker = join(b.bus, 'carry', PROJECT + '.index-lock');
  writeFileSync(marker, 'old carry lock'); linkSync(marker, b.at('.git/index.lock'));
  ok(await b.status(), 'decision'); assert.equal(b.has('.git/index.lock'), false);
  const recovered = ok(await carryBackups({project: PROJECT, env: b.env, id: restored.backup.id}), 'restored');
  assert.equal(readFileSync(join(recovered.dir, 'README.txt'), 'utf8'), 'hello\n');
  writeFileSync(marker, 'ours'); b.put('.git/index.lock', 'foreign');
  await b.status(); assert.equal(b.read('.git/index.lock'), 'foreign');
});
