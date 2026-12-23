// #17754: count incoming history correctly and carry the address, never its login.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';
import {originUrl} from '../../lib/carry/policy.mjs';

test('review6 F5: no remote counts only commits absent from the incoming snapshot', async () => {
  const {laptop, desk} = started();
  laptop.git('remote', 'remove', 'origin');
  for (let i = 0; i < 4; i++) laptop.git('commit', '--allow-empty', '-qm', 'old history ' + i);
  const initial = await saved(laptop);
  assert.match(initial.message, /no remote set here/);
  assert.doesNotMatch(initial.message, /not pushed/);
  assert.equal((await desk.restore()).status, 'restored');
  const file = join(desk.bus, 'carry', PROJECT + '.json'), state = JSON.parse(readFileSync(file));
  assert.deepEqual(state.incomingTips, [initial.manifest.head, ...initial.manifest.branches.map(row => row.sha)]);
  delete state.incomingTips;
  writeFileSync(file, JSON.stringify(state)); // A takeover saved by the previous release has only sharedTips.
  const unchangedHistory = await saved(desk);
  assert.equal(unchangedHistory.manifest.ahead, 0);
  desk.git('commit', '--allow-empty', '-qm', 'new here');
  desk.git('branch', 'local-branch');
  const newer = await saved(desk);
  assert.equal(newer.manifest.ahead, 1);
  assert.ok(newer.manifest.branches.every(row => row.ahead === 1));
  assert.match(newer.message, /1 commit.*incoming snapshot/);
  desk.put('later', 'new untracked file');
  assert.equal((await saved(desk)).manifest.ahead, 1, 'saving must not advance the incoming baseline');
});

for (const [address, expected] of [
  ['https://someone:example-pass@example.test/org/repo.git?login=omitted#fragment', 'https://example.test/org/repo.git'],
  ['ssh://someone:example-pass@example.test:2222/org/repo.git', 'ssh://example.test:2222/org/repo.git'],
  ['someone@example.test:org/repo.git', 'example.test:org/repo.git'],
]) test('review6 F5: new folders get a login-free origin from ' + address.split(':')[0], async () => {
  const w = started(), {laptop, desk} = w;
  laptop.git('remote', 'set-url', 'origin', address);
  laptop.put('README.txt', 'incoming draft');
  const row = await saved(laptop);
  assert.equal(row.manifest.origin, expected);
  const restored = await desk.restore();
  assert.equal(restored.status, 'restored', restored.message);
  assert.equal(desk.git('remote', 'get-url', 'origin'), expected);
  assert.ok(restored.notes.some(note => note.includes(expected)), JSON.stringify(restored));
  desk.git('remote', 'set-url', 'origin', 'https://owner.test/unchanged.git');
  desk.put('README.txt', 'owner diverged');
  const fresh = await desk.restore();
  assert.equal(fresh.status, 'fresh', fresh.message);
  assert.equal(desk.git('-C', fresh.dir, 'remote', 'get-url', 'origin'), expected);
  assert.equal(desk.git('remote', 'get-url', 'origin'), 'https://owner.test/unchanged.git');
  assert.equal(readFileSync(join(fresh.dir, 'README.txt'), 'utf8'), 'incoming draft');
  assert.equal((await desk.restore()).dir, fresh.dir);
});

test('review6 F5: changing only the origin address updates the saved manifest', async () => {
  const {laptop} = started();
  await saved(laptop);
  laptop.git('remote', 'set-url', 'origin', 'https://owner:example-pass@example.test/new.git');
  const row = await saved(laptop);
  assert.equal(row.manifest.origin, 'https://example.test/new.git');
});

test('review6 F5: in-place restore preserves an existing origin', async () => {
  const {laptop, desk} = cloned(started());
  laptop.git('remote', 'set-url', 'origin', 'https://source.test/repo.git');
  laptop.put('README.txt', 'incoming');
  await saved(laptop);
  desk.git('remote', 'set-url', 'origin', 'https://owner.test/kept.git');
  const row = await desk.restore();
  assert.equal(row.status, 'restored', row.message);
  assert.equal(desk.git('remote', 'get-url', 'origin'), 'https://owner.test/kept.git');
});

test('review6 F5: unsupported origin forms cannot install a Git helper or credentials', () => {
  for (const value of ['ext::helper', 'file:///private/repo.git', '-option', 'ssh://host/path\nconfig', 'https://host/path\\config']) {
    assert.equal(originUrl(value), '', value);
  }
});

for (const [address, expected] of [
  ['https://owner:example-pass@[::1]:8443/repo.git', 'https://[::1]:8443/repo.git'],
  ['ssh://owner:example-pass@bücher.example/team@work/repo.git', 'ssh://bücher.example/team@work/repo.git'],
]) test('review6 F5: preserve compatible origin ' + expected, () => {
  assert.equal(originUrl(address), expected);
});
