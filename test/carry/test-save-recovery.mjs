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
