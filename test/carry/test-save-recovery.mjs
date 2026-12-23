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

test('review2 status clears an owned lock offline after two interruptions and preserves foreign locks', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const match = "name === 'linkSync' && String(args[1]).endsWith('/index.lock')";
  assert.equal((await fault(b, {match})).killed, true);
  b.config({carryRemote: ''});
  assert.equal((await fault(b, {action: 'carryStatus', match: "name === 'rmSync' && String(args[0]).endsWith('/index.lock')"})).killed, true);
  ok(await b.status(), 'decision'); assert.equal(b.has('.git/index.lock'), false);
  b.put('.git/index.lock', 'foreign'); await b.status();
  assert.equal(b.read('.git/index.lock'), 'foreign');
});

test('lock ownership journals every bit of a large inode', async () => {
  const {laptop: a, desk: b} = cloned(started()); a.put('new', 'incoming'); await saved(a);
  assert.equal((await fault(b, {match: "name === 'linkSync' && String(args[1]).endsWith('/index.lock')", setup: `
    const original = fs.statSync;
    fs.statSync = (path, options) => {
      const result = original(path, options);
      if (String(path).includes('/.git/carry-')) return {...result, dev: 1n, ino: 9007199254740993n};
      return result;
    };
  `})).killed, true);
  const state = JSON.parse(readFileSync(join(b.bus, 'carry', PROJECT + '.json')));
  assert.equal(state.journal.inode, '1:9007199254740993');
});

test('missing private snapshot folder ends once and leaves Git usable', async () => {
  const {rmSync} = await import('node:fs');
  const {laptop: a, desk: b} = cloned(started()); a.put('new', 'incoming'); await saved(a);
  assert.equal((await fault(b, {match: "name === 'spawnSync' && args[1].includes('read-tree') && args[1].includes('-u')"})).killed, true);
  rmSync(join(b.bus, 'carry', PROJECT + '.git', 'tmp'), {recursive: true});
  const row = await b.status(); assert.ok(['restored', 'decision'].includes(row.status), row.message);
  assert.equal(b.has('.git/index.lock'), false); b.git('add', 'README.txt');
  assert.equal(JSON.parse(readFileSync(join(b.bus, 'carry', PROJECT + '.json'))).journal, null);
});
