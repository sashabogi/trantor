// #17754: reject ambiguous origins and keep fresh copies usable across Git filters and checkout moves.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync, writeFileSync, renameSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {started, cloned, saved, PROJECT} from './_world.mjs';
import {originUrl} from '../../lib/carry/policy.mjs';

const rejected = [
  'host:path@password', 'alice:password@host:o/r.git', 'host:-option', '-host:path',
  'ssh://git@host/-option', 'https://host/-option', 'https://host/path@password',
  'ssh://alice:password@host/o/r.git', 'https://alice:password@host/o/r.git',
  'host:path:password', 'host:path%40password', 'host:path?password', 'host:path#password',
  'host:path;command', 'host:path\\name', 'host:path\nname', 'host:~/path', 'host:/-option',
  'https://host/path?token=private', 'ssh://host:abc/path', 'https://[not-a-host]/path',
];

test('review7 R1: ambiguous or credential-bearing origins are refused', () => {
  for (const value of rejected) assert.equal(originUrl(value), '', value);
});

for (const address of ['host:path@password', 'alice:password@host:o/r.git', 'https://host/o/r.git ']) {
  test('review7 R1: rejected origin is absent from manifest, JSON and restored origin: ' + address.split(':')[0], async () => {
    const {laptop, desk} = started();
    laptop.git('remote', 'set-url', 'origin', address);
    const row = await saved(laptop);
    assert.equal(row.manifest.origin, '');
    assert.ok(row.notes.some(note => /origin.*left out/i.test(note)), JSON.stringify(row));
    assert.ok(!JSON.stringify(row).includes(address));
    assert.ok(!JSON.stringify(row).includes('password'));
    const restored = await desk.restore();
    assert.equal(restored.status, 'restored', restored.message);
    assert.equal(desk.git('remote'), '');
    assert.ok(!JSON.stringify(restored).includes(address));
  });
}

for (const address of ['git@github.com:o/r.git', 'ssh://git@github.com:2222/o/r.git']) {
  test('review7 R2: git user survives save and new-folder restore: ' + address, async () => {
    const {laptop, desk} = started();
    laptop.git('remote', 'set-url', 'origin', address);
    assert.equal((await saved(laptop)).manifest.origin, address);
    assert.equal((await desk.restore()).status, 'restored');
    assert.equal(desk.git('remote', 'get-url', 'origin'), address);
  });
}

test('review7 R2: other plain usernames are dropped only from valid address forms', () => {
  for (const [input, expected] of [
    ['alice@host:org/repo.git', 'host:org/repo.git'],
    ['ssh://alice@host:2222/org/repo.git', 'ssh://host:2222/org/repo.git'],
    ['https://alice@host/org/repo.git', 'https://host/org/repo.git'],
    ['alice@host:-option', ''], ['alice@host:path@password', ''],
  ]) assert.equal(originUrl(input), expected, input);
});

test('review7 R3: one named command rescues legacy fresh copies and permits saving a moved checkout', async () => {
  const {laptop, desk} = cloned(started());
  laptop.put('README.txt', 'incoming');
  desk.put('README.txt', 'owner');
  await saved(laptop);
  const first = await desk.restore(), store = join(desk.bus, 'carry', PROJECT + '.git');
  const legacy = join(store, "fresh-owner's copy");
  renameSync(first.dir, legacy);
  writeFileSync(join(legacy, 'README.txt'), 'owner edits in legacy fresh folder');
  writeFileSync(join(store, 'objects/info/alternates'), desk.at('.git/objects') + '\n');
  const moved = desk.dir + '-moved';
  renameSync(desk.dir, moved);
  const row = await desk.save({dir: moved});
  assert.equal(row.status, 'decision', row.message);
  const command = /Run: ([^\n]+)/.exec(row.message)?.[1];
  assert.ok(command, 'a concrete move command is required: ' + row.message);
  execFileSync('sh', ['-c', command], {cwd: moved, env: desk.env});
  const copies = readdirSync(join(desk.bus, 'carry', 'fresh'), {recursive: true});
  const kept = copies.find(name => name.endsWith("fresh-owner's copy/README.txt"));
  assert.ok(kept, 'the legacy fresh copy must be moved outside the store');
  assert.equal(readFileSync(join(desk.bus, 'carry', 'fresh', kept), 'utf8'), 'owner edits in legacy fresh folder');
  const save = await desk.save({dir: moved});
  assert.equal(save.status, 'saved', save.message);
  assert.equal(readFileSync(join(moved, 'README.txt'), 'utf8'), 'owner');
  assert.equal(readFileSync(join(desk.bus, 'carry', 'fresh', kept), 'utf8'), 'owner edits in legacy fresh folder');
});

for (const attribute of ['text eol=crlf', 'ident']) {
  test('review7 R4: untouched fresh copy is reused with ' + attribute, async () => {
    const {laptop, desk} = cloned(started());
    laptop.put('.gitattributes', 'converted.txt ' + attribute + '\n');
    laptop.put('converted.txt', 'incoming $Id$\n');
    laptop.git('add', '.gitattributes', 'converted.txt');
    laptop.put('README.txt', 'incoming');
    desk.put('README.txt', 'owner');
    await saved(laptop);
    const first = await desk.restore();
    assert.equal(first.status, 'fresh', first.message);
    const converted = join(first.dir, 'converted.txt');
    const data = readFileSync(converted, 'utf8');
    assert.notEqual(data, 'incoming $Id$\n', 'Git must have converted the fresh working file');
    const index = readFileSync(join(first.dir, '.git/index'));
    const again = await desk.restore();
    assert.equal(again.dir, first.dir, again.message);
    assert.doesNotMatch(again.message, /has your edits/);
    assert.deepEqual(readFileSync(join(first.dir, '.git/index')), index);
    writeFileSync(converted, data.replace('incoming', 'owner edit'));
    desk.git('-C', first.dir, 'update-index', '--skip-worktree', 'converted.txt');
    const edited = await desk.restore();
    assert.notEqual(edited.dir, first.dir);
    assert.match(edited.message, /has your edits/);
    assert.match(readFileSync(converted, 'utf8'), /owner edit/);
  });
}
