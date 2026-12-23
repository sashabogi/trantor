// #17754: fresh copies remain the owner's files after carry has published them.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';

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
