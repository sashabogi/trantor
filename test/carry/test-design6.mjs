// #17754: fresh copies remain the owner's files after carry has published them.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join, basename} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';
import {carryBackups, recoverCarry} from '../../lib/carry.mjs';
import {retireStore} from '../../lib/carry/store.mjs';
import {fault} from './_fault.mjs';

async function diverged() {
  const {laptop, desk} = cloned(started());
  laptop.put('README.txt', 'incoming');
  desk.put('README.txt', 'owner');
  await saved(laptop);
  return desk;
}

test('review6 F1: an edited finished copy stays and a new complete copy is made', async () => {
  const desk = await diverged(), first = await desk.restore();
  fs.writeFileSync(join(first.dir, 'README.txt'), 'owner edited the copy');
  desk.git('-C', first.dir, 'update-index', '--assume-unchanged', 'README.txt');
  fs.mkdirSync(join(first.dir, 'ignored'));
  fs.writeFileSync(join(first.dir, 'ignored', 'owner.txt'), 'owner ignored file');
  const again = await desk.restore();
  assert.equal(again.status, 'fresh', again.message);
  assert.notEqual(again.dir, first.dir);
  assert.match(again.message, /has your edits/);
  assert.ok(again.message.includes(first.dir));
  assert.equal(fs.readFileSync(join(first.dir, 'README.txt'), 'utf8'), 'owner edited the copy');
  assert.equal(fs.readFileSync(join(first.dir, 'ignored', 'owner.txt'), 'utf8'), 'owner ignored file');
  assert.equal(fs.readFileSync(join(again.dir, 'README.txt'), 'utf8'), 'incoming');
  assert.equal((await desk.restore()).dir, again.dir);
});

test('review6 F2: fresh copies survive removal of an independent retired store', async () => {
  const desk = await diverged(), row = await desk.restore();
  const store = join(desk.bus, 'carry', PROJECT + '.git');
  assert.ok(!row.dir.startsWith(store + '/'));
  fs.writeFileSync(join(row.dir, 'README.txt'), 'owner edits');
  retireStore(desk.env, PROJECT);
  const list = await carryBackups({project: PROJECT, env: desk.env});
  const old = list.backups.find(item => item.kind === 'retired-store');
  const removed = await carryBackups({project: PROJECT, env: desk.env, remove: old.id});
  assert.equal(removed.status, 'ok', removed.message);
  assert.equal(fs.readFileSync(join(row.dir, 'README.txt'), 'utf8'), 'owner edits');
  assert.equal(desk.git('-C', row.dir, 'fsck', '--no-dangling'), '');
});

test('review6 F2: a legacy fresh folder prevents store retirement', async () => {
  const desk = await diverged(), row = await desk.restore();
  const store = join(desk.bus, 'carry', PROJECT + '.git'), legacy = join(store, 'fresh-legacy');
  fs.renameSync(row.dir, legacy);
  fs.writeFileSync(join(legacy, 'README.txt'), 'owner edits');
  assert.throws(() => retireStore(desk.env, PROJECT), /fresh/i);
  assert.equal(fs.readFileSync(join(legacy, 'README.txt'), 'utf8'), 'owner edits');
});

test('review6 F2: a legacy fresh folder prevents retired store removal', async () => {
  const desk = await diverged(), row = await desk.restore();
  const store = join(desk.bus, 'carry', PROJECT + '.git'), old = store + '.old-fixture';
  fs.renameSync(row.dir, join(store, 'fresh-legacy'));
  fs.renameSync(store, old);
  const result = await carryBackups({project: PROJECT, env: desk.env, remove: basename(old)});
  assert.equal(result.status, 'decision', result.message);
  assert.match(result.message, /fresh/i);
  assert.equal(fs.readFileSync(join(old, 'fresh-legacy', 'README.txt'), 'utf8'), 'incoming');
});

test('review6 F4: recovery keeps owner edits in an unfinished fresh copy', async () => {
  const desk = await diverged();
  const match = "name === 'spawnSync' && args[1].includes('checkout') && args[1].includes('--detach')";
  assert.equal((await fault(desk, {match, after: false})).killed, true);
  const record = JSON.parse(fs.readFileSync(join(desk.bus, 'carry', PROJECT + '.json')));
  const unfinished = record.journal.fresh;
  fs.writeFileSync(join(unfinished, 'owner.txt'), 'owner edited the unfinished copy');
  const row = await recoverCarry({project: PROJECT, env: desk.env});
  assert.equal(row.status, 'fresh', row.message);
  const parent = join(desk.bus, 'carry', 'fresh');
  const kept = fs.readdirSync(parent).map(name => join(parent, name)).find(dir => fs.existsSync(join(dir, 'owner.txt')));
  assert.ok(kept, 'the owner file must survive recovery');
  assert.notEqual(kept, row.dir);
  assert.equal(fs.readFileSync(join(kept, 'owner.txt'), 'utf8'), 'owner edited the unfinished copy');
  assert.ok(row.message.includes(kept), row.message);
  assert.equal(fs.readFileSync(join(row.dir, 'README.txt'), 'utf8'), 'incoming');
  assert.equal(desk.read('README.txt'), 'owner');
});
