import { PROJECT, FAKE_SECRET, allContent, cloned, ok, saved, started } from './_world.mjs';
import { fault } from './_fault.mjs';
import { interrupt } from './_interrupt.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { carryBackups } from '../../lib/carry.mjs';
import { requireNotProjectRemote, parseRemote } from '../../lib/carry/remote.mjs';

test('Git filters and encoding travel in clean form to existing and fresh checkouts', async () => {
  for (const fresh of [false, true]) {
    const w = started(), a = w.laptop, b = w.desk;
    a.put('.gitattributes', '*.box filter=private\n*.wide working-tree-encoding=UTF-16\n');
    a.git('config', 'filter.private.clean', "sed 's/.*/encoded/'");
    a.put('file.box', 'plaintext'); a.put('file.wide', Buffer.from('\ufeffwide', 'utf16le'));
    a.git('add', '-A'); a.git('commit', '-qm', 'attributes'); a.git('push', '-q');
    if (!fresh) cloned(w);
    a.put('file.box', 'changed plaintext'); a.put('ordinary', 'travels');
    await saved(a);
    const row = ok(await b.restore(), fresh ? 'fresh' : 'restored');
    assert.equal(readFileSync(join(row.dir, 'ordinary'), 'utf8'), 'travels');
    assert.equal(readFileSync(join(row.dir, 'file.box'), 'utf8'), 'encoded');
    // Which byte order Git writes for UTF-16 depends on the system, so plain Git in the same place is the measure.
    const wide = join(row.dir, 'file.wide'), restored = readFileSync(wide);
    rmSync(wide); execFileSync('git', ['-C', row.dir, 'checkout-index', '-f', '--', 'file.wide'], {env: b.env});
    assert.deepEqual(restored, readFileSync(wide));
    assert.equal(new TextDecoder(restored[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(restored), 'wide');
    assert.doesNotMatch(allContent(w.vault, a.env), /changed plaintext/);
  }
});

test('review2 eol conversion works in both directions and verified matches git', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  a.put('.gitattributes', '*.txt text eol=crlf\n');
  a.put('README.txt', 'incoming\r\n'); a.git('add', '-A'); a.git('commit', '-qm', 'crlf');
  await saved(a); const first = ok(await b.restore(), 'restored'); assert.equal(first.verified, true);
  assert.equal(b.read('README.txt'), 'incoming\r\n');
  assert.equal(b.git('status', '--porcelain'), '');
  b.put('README.txt', 'returned\r\n'); await saved(b);
  ok(await a.restore(), 'restored'); assert.equal(a.read('README.txt'), 'returned\r\n');
});

test('review2 tracked secrets keep skip-worktree and stay absent from git status', async () => {
  const w = started(), a = w.laptop, b = w.desk;
  a.put('.env', 'placeholder\n'); a.git('add', '.env'); a.git('commit', '-qm', 'template'); a.git('push', '-q'); cloned(w);
  b.git('update-index', '--skip-worktree', '.env'); b.put('.env', FAKE_SECRET);
  a.put('extra', 'ordinary'); await saved(a); ok(await b.restore(), 'fresh');
  assert.equal(b.read('.env'), FAKE_SECRET); assert.match(b.git('ls-files', '-v', '.env'), /^S /);
  assert.doesNotMatch(b.git('status', '--porcelain'), /\.env/);
});

test('review2 held branch names credentials and password values never reach the vault', async () => {
  const { laptop: a, vault } = started();
  a.git('checkout', '-qb', 'private-held-name'); a.put('.env', 'never'); a.git('add', '-A'); a.git('commit', '-qm', 'local');
  for (const path of ['.pypirc', '.kube/config', 'demo.tfvars']) a.put(path, 'private-file-marker');
  a.put('settings.env', ['DB_', 'PASSWORD=not-for-sharing'].join(''));
  const row = await saved(a), content = allContent(vault, a.env);
  assert.doesNotMatch(content, /private-held-name|private-file-marker|not-for-sharing/);
  assert.equal(row.manifest.branch, null);
});

test('review2 push mirror cannot publish private incoming work', async () => {
  const { laptop: a, desk: b, origin } = cloned(started());
  a.put('draft', 'private-incoming-marker'); await saved(a); b.put('draft', 'local');
  const row = ok(await b.restore(), 'fresh');
  b.git('push', '-q', '--mirror', 'origin');
  assert.doesNotMatch(allContent(origin, b.env), /private-incoming-marker/);
  assert.equal(readFileSync(join(row.dir, 'draft'), 'utf8'), 'private-incoming-marker');
});

test('review2 small backups preserve permissions and require explicit removal', async () => {
  const { laptop: a, desk: b } = cloned(started());
  for (const [name, mode] of [['README.txt', 0o755], ['src/app.js', 0o644]]) chmodSync(b.at(name), mode);
  a.put('README.txt', 'incoming'); a.put('src/app.js', 'incoming'); await saved(a);
  const result = ok(await b.restore(), 'fresh');
  const listing = ok(await carryBackups({ project: PROJECT, env: b.env }), 'ok');
  const backup = listing.backups[0]; assert.ok(listing.storageBytes > 0);
  assert.equal(existsSync(join(backup.dir, 'snapshot.pack')), false);
  const restored = await carryBackups({ project: PROJECT, env: b.env, id: backup.id });
  assert.equal(statSync(join(restored.dir, 'README.txt')).mode & 0o111, 0o111);
  assert.equal(statSync(join(restored.dir, 'src/app.js')).mode & 0o111, 0);
  assert.equal(b.read('README.txt'), 'hello\n');
  const sparse = join(backup.dir, 'size-fixture'); writeFileSync(sparse, ''); truncateSync(sparse, 1024 ** 3 + 1);
  assert.match((await carryBackups({project: PROJECT, env: b.env})).message, /GB/);
  ok(await carryBackups({ project: PROJECT, env: b.env, remove: backup.id }), 'ok');
  assert.ok(!(await carryBackups({project: PROJECT, env: b.env})).backups.some(row => row.id === backup.id)); assert.ok(result.backup.command);
});

test('review2 a reused pid does not own a stale carry lock', async () => {
  const { laptop: a } = started(); await saved(a);
  const file = join(a.bus, 'carry', PROJECT + '.lock');
  const {installationId} = await import("../../lib/carry/store.mjs");
  writeFileSync(file, JSON.stringify({machine: installationId(a.env), pid: process.pid, start: "not-this-process-start"}));
  ok(await a.save(), 'unchanged');
});

test('review2 hostname and IP forms of the same destination are refused', async () => {
  const { laptop: a } = started();
  a.git('remote', 'set-url', 'origin', 'ssh://10.0.0.8/srv/demo.git');
  const ctx = { env: a.env, deadline: Date.now() + 20000 };
  await assert.rejects(() => requireNotProjectRemote(ctx, { root: a.dir }, parseRemote('vault:/srv/demo.git', PROJECT), 'vault', async () => [{ address: '10.0.0.8' }]), /own remotes/);
});

test('review2 pushed deletions restore into a clean older checkout', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.git('rm', 'README.txt'); a.git('commit', '-qm', 'remove'); a.git('push', '-q');
  await saved(a); ok(await b.restore(), 'restored'); assert.equal(b.has('README.txt'), false);
});

test('review2 two thousand changed files restore below fifteen seconds', { timeout: 60000 }, async t => {
  const { laptop: a, desk: b } = cloned(started());
  for (let i = 0; i < 2000; i++) a.put('batch/file-' + i, 'file-' + i + '\n');
  a.git('add', '-A'); await saved(a);
  const start = performance.now();
  const row = ok(await fault(b, { setup: `
    const write = fs.writeFileSync;
    fs.writeFileSync = (path, ...args) => {
      if (/\\/(?:before|next)-/.test(String(path)) && fs.existsSync(root + '/.git/index.lock')) throw new Error('index locked during copying');
      return write(path, ...args);
    };
  ` }), 'restored');
  const elapsed = performance.now() - start;
  t.diagnostic('2,000 file restore: ' + elapsed.toFixed(0) + ' ms');
  assert.ok(elapsed < 15000, String(elapsed)); assert.equal(row.verified, true);
  for (let i = 0; i < 2000; i++) assert.equal(b.read('batch/file-' + i), 'file-' + i + '\n');
});

test('review2 sixty thousand deletions fit in a saved manifest', { timeout: 60000 }, async () => {
  const { laptop: a } = started(); await saved(a);
  const file = join(a.bus, 'carry', PROJECT + '.json');
  const state = JSON.parse(readFileSync(file));
  state.deleted = Array.from({ length: 60000 }, (_, n) => 'gone/'.repeat(30) + 'file-' + n);
  writeFileSync(file, JSON.stringify(state));
  a.put('new', 'new'); const row = await saved(a);
  assert.equal(row.manifest.deleted.length, 60000);
  assert.ok(Buffer.byteLength(JSON.stringify(row.manifest)) > 8 * 1024 * 1024);
});

test('review2 backups and checkout may be on different filesystems', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const row = await fault(b, { setup: `
    for (const method of ['linkSync', 'renameSync']) {
      const original = fs[method];
      fs[method] = (src, dst, ...args) => {
        if (String(src).startsWith(root + '/') !== String(dst).startsWith(root + '/')) {
          const error = new Error('different filesystems'); error.code = 'EXDEV'; throw error;
        }
        return original(src, dst, ...args);
      };
    }
  ` });
  ok(row, 'restored'); assert.equal(b.read('README.txt'), 'incoming');
});

test('review2 retired stores are listed sized and removed only by their explicit id', async () => {
  const { laptop: a } = started(); await saved(a);
  const { renameSync } = await import('node:fs');
  const {retireStore} = await import('../../lib/carry/store.mjs'); retireStore(a.env, PROJECT);
  ok(await a.save({force: true}), 'saved');
  const listing = await carryBackups({project: PROJECT, env: a.env});
  const retired = listing.backups.find(entry => entry.kind === 'retired-store');
  assert.ok(retired?.bytes > 0);
  ok(await carryBackups({project: PROJECT, env: a.env, id: retired.id}), 'ok');
  assert.ok(existsSync(retired.dir));
  ok(await carryBackups({project: PROJECT, env: a.env, remove: retired.id}), 'ok');
  assert.equal(existsSync(retired.dir), false);
});

test('unstaged attributes clean working files through Git', async () => {
  const { laptop: a, desk: b } = started();
  a.put('.gitattributes', '*.txt filter=private\n');
  a.git('config', 'filter.private.clean', "sed 's/.*/encoded/'");
  a.put('README.txt', 'local plaintext');
  a.put('normal', 'carried'); await saved(a);
  const row = ok(await b.restore(), 'fresh');
  assert.equal(readFileSync(join(row.dir, 'README.txt'), 'utf8'), 'encoded');
  assert.equal(readFileSync(join(row.dir, 'normal'), 'utf8'), 'carried');
  assert.equal(row.verified, false);
});

test('backup metadata never collides with the owners carry-named files', async () => {
  const { laptop: a, desk: b } = cloned(started());
  for (const name of ['.carry-index', '.carry-staged', 'displaced-0']) a.put(name, 'original-' + name);
  await saved(a); ok(await b.restore(), 'restored');
  for (const name of ['.carry-index', '.carry-staged', 'displaced-0']) a.put(name, 'new-' + name);
  await saved(a); const row = ok(await b.restore(), 'restored');
  const recovered = ok(await carryBackups({project: PROJECT, env: b.env, id: row.backup.id}), 'ok');
  for (const name of ['.carry-index', '.carry-staged', 'displaced-0']) assert.equal(readFileSync(join(recovered.dir, name), 'utf8'), 'original-' + name);
});

test('review2 the backup command extracts late editor bytes', async () => {
  const { laptop: a, desk: b } = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a);
  const changed = await interrupt(b, 'late-editor-marker');
  assert.ok(changed.backup);
  b.put('README.txt', 'later work');
  const listing = await carryBackups({project: PROJECT, env: b.env});
  const later = listing.backups.find(row => row.id.includes('-interrupted-'));
  assert.notEqual(later.id, changed.backup.id);
  const recovered = ok(await carryBackups({project: PROJECT, env: b.env, id: later.id}), 'ok');
  const contents = dir => readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? contents(path) : entry.isFile() ? [readFileSync(path, 'utf8')] : [];
  });
  assert.ok(contents(recovered.dir).includes('late-editor-marker'));
  assert.equal(b.read('README.txt'), 'later work');
});
