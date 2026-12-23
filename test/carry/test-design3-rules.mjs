import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {started, cloned, saved, ok, PROJECT} from './_world.mjs';
import {fault} from './_fault.mjs';
import {carryBackups, carryStatus} from '../../lib/carry.mjs';
import {lockProject, installationId} from '../../lib/carry/store.mjs';
const moving = "name === 'spawnSync' && args[1].includes('read-tree') && args[1].includes('-u') || name === 'renameSync' && String(args[0]) === root + '/README.txt'";
for (const location of ['symlink', 'seat', 'moved']) test('review3 5: offline recovery from a ' + location + ' resolves the main checkout', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  a.put('README.txt', 'incoming'); await saved(a);
  assert.equal((await fault(b, {match: moving})).killed, true);
  const place = b.dir + '-alternate';
  if (location === 'moved') fs.renameSync(b.dir, place);
  if (location === 'symlink') fs.symlinkSync(b.dir, place);
  if (location === 'seat') b.git('worktree', 'add', '-q', '--detach', place);
  fs.rmSync(w.vault, {recursive: true});
  const result = await b.restore({dir: place}); ok(result, 'restored');
  const root = location === 'moved' ? place : b.dir;
  assert.equal(fs.existsSync(join(root, '.git/index.lock')), false);
  assert.equal(fs.readFileSync(join(root, 'README.txt'), 'utf8'), 'incoming');
});
test('review3 6: a dead carry lock from an earlier hostname is reclaimed using the installation id', async () => {
  const {laptop: a} = started(); await saved(a);
  fs.writeFileSync(join(a.bus, 'carry', PROJECT + '.lock'), JSON.stringify({host: 'studio-mac-before', machine: installationId(a.env), pid: 999999999, start: 'old'}));
  ok(await a.save(), 'unchanged');
});
test('review3 medium: mocked macOS process start is stable across time zones', () => {
  const {laptop: a} = started(), platform = Object.getOwnPropertyDescriptor(process, 'platform'), original = cp.execFileSync, tz = process.env.TZ;
  let release;
  try {
    Object.defineProperty(process, 'platform', {value: 'darwin'});
    cp.execFileSync = (command, args, options) => command === 'ps' ? (options.env?.TZ === 'UTC' ? 'absolute-start' : process.env.TZ) : original(command, args, options);
    syncBuiltinESMExports(); process.env.TZ = 'Etc/GMT+4'; release = lockProject(a.env, PROJECT);
    process.env.TZ = 'Etc/GMT-5'; assert.equal(lockProject(a.env, PROJECT), null);
  } finally { release?.(); Object.defineProperty(process, 'platform', platform); cp.execFileSync = original; syncBuiltinESMExports(); if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; }
});
test('review3 medium: save status and backups count all private storage and show the 1 GB notice', async () => {
  const {laptop: a} = started(); await saved(a);
  const path = join(a.bus, 'carry', PROJECT + '.git', 'size-fixture');
  fs.writeFileSync(path, ''); fs.truncateSync(path, 1024 ** 3 + 1);
  for (const row of [await a.save(), await a.status(), await carryBackups({project: PROJECT, env: a.env})]) {
    assert.ok(row.storageBytes > 1024 ** 3, JSON.stringify(row)); assert.match(row.message, /GB/);
  }
});

test('foreign custom lock content and a replacement lock are never removed', () => {
  const {laptop: a} = started(), path = join(a.bus, 'carry', PROJECT + '.lock');
  const release = lockProject(a.env, PROJECT); fs.writeFileSync(path, 'foreign'); release();
  assert.equal(fs.readFileSync(path, 'utf8'), 'foreign'); assert.equal(lockProject(a.env, PROJECT), null);
  assert.equal(fs.readFileSync(path, 'utf8'), 'foreign');
});
