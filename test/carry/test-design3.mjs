// #17754: Git owns checkout changes and the live index is locked until it matches HEAD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { started, cloned, saved, ok } from './_world.mjs';
import { fault } from './_fault.mjs';
import * as carry from '../../lib/carry.mjs';
const recoverCarry = carry.recoverCarry ?? carry.carryStatus;
import { contentReason, nameReason } from '../../lib/carry/policy.mjs';

test('review3 1: owner add and commit are refused at each index step; the next commit changes only z', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  a.put('README.txt', 'incoming commit\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming');
  a.put('src/app.js', 'incoming draft\n'); await saved(a);
  const result = await fault(b, { effect: 'trace', setup: `
    const originalSpawn = cp.spawnSync, originalRename = fs.renameSync;
    fs.renameSync = (src, dst, ...args) => {
      const result = originalRename(src, dst, ...args);
      if (String(src) === root + '/README.txt') {
        fs.writeFileSync(root + '/z', 'owner stages only this');
        originalSpawn('git', ['-C', root, 'add', 'z'], {env: process.env, timeout: 10000});
      }
      return result;
    };
    cp.spawnSync = (...args) => {
      if (args[1].includes('read-tree') && args[1].includes('-u') && fs.existsSync(root + '/.git/index.lock')) {
        fs.writeFileSync(root + '/z', 'owner stages only this\\n');
        for (const command of [['add', 'z'], ['commit', '-qm', 'owner']]) {
          const result = originalSpawn('git', ['-C', root, ...command], { env: process.env, timeout: 10000 });
          if (result.status !== 128) throw new Error('owner write was not refused: ' + command);
        }
        const status = originalSpawn('git', ['-C', root, 'status', '--porcelain'], { env: process.env, timeout: 10000 });
        if (status.status !== 0) throw new Error('owner status failed');
      }
      return originalSpawn(...args);
    };
  ` });
  assert.ok(['restored', 'decision', 'fresh'].includes(result.status), result.message);
  assert.equal(existsSync(b.at('.git/index.lock')), false);
  b.git('add', 'z'); b.git('commit', '-qm', 'only z');
  assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
  assert.equal(b.git('show', 'HEAD:README.txt'), 'incoming commit');
});

test('review3 2 6 7: filtered bytes, CRLF and ident use Git in both directions without hidden flags', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  for (const m of [a, b]) { m.git('config', 'filter.rot.clean', 'tr a-z n-za-m'); m.git('config', 'filter.rot.smudge', 'tr a-z n-za-m'); }
  a.put('.gitattributes', '*.enc filter=rot\n*.crlf text eol=crlf\n*.id ident\n');
  a.put('x.enc', 'draft\n'); a.put('x.crlf', 'one\r\ntwo\r\n'); a.put('x.id', '$Id$\n');
  a.git('add', '.gitattributes', 'x.enc', 'x.crlf', 'x.id'); a.git('commit', '-qm', 'forms');
  a.put('x.enc', 'edited\n'); a.put('x.crlf', 'one\r\nthree\r\n'); await saved(a);
  ok(await b.restore(), 'restored');
  assert.equal(b.read('x.enc'), a.read('x.enc')); assert.equal(b.read('x.crlf'), a.read('x.crlf'));
  assert.equal(b.git('ls-files', '-v', 'x.enc'), 'H x.enc');
  b.put('x.enc', 'again\n'); await saved(b); ok(await a.restore(), 'restored');
  assert.equal(a.read('x.enc'), 'again\n');
});

test('review3 3 4: example environments remain visible and password types are ordinary code', async () => {
  for (const path of ['.env.example', '.env.sample', '.env.template']) assert.equal(nameReason(path), '');
  assert.equal(contentReason('types.ts', Buffer.from('password: string')), '');
  assert.equal(contentReason('config.json', Buffer.from('{"password": "literal-value"}')).includes('password'), true);
  for (const path of ['.env', '.env.local', 'kubeconfig', '.docker/config.json', 'secrets.json']) assert.ok(nameReason(path), path);
  const w = cloned(started()); w.laptop.put('.env.example', 'EXAMPLE=value\n'); await saved(w.laptop);
  ok(await w.desk.restore(), 'restored'); w.desk.put('.env.example', 'EXAMPLE=changed\n');
  assert.match(w.desk.git('status', '--porcelain'), /\.env.example/);
});

for (const point of ['link', 'read-tree', 'head']) test(`review3 5: offline recovery after kill at ${point} releases the owned lock`, async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  a.put('README.txt', 'incoming\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming'); await saved(a);
  const match = point === 'link' ? `name === 'linkSync' && String(args[1]).endsWith('/index.lock')`
    : point === 'head' ? `name === 'spawnSync' && (args[1]?.includes('symbolic-ref') || args[1]?.includes('update-ref')) && args[1]?.includes('refs/heads/main') && args[1]?.includes(root)`
    : `name === 'spawnSync' && args[1]?.includes('read-tree') && args[1]?.includes('-u') || name === 'renameSync' && String(args[0]) === root + '/README.txt'`;
  assert.equal((await fault(b, { match })).killed, true);
  const result = await recoverCarry({ project: 'demo-app', env: b.env });
  assert.ok(['restored', 'decision', 'fresh'].includes(result.status), result.message);
  assert.equal(existsSync(b.at('.git/index.lock')), false);
  b.put('z', 'owner\n'); b.git('add', 'z'); b.git('commit', '-qm', 'only z');
  assert.equal(b.git('diff-tree', '--no-commit-id', '--name-only', '-r', 'HEAD'), 'z');
});

test('review3 7: before refs preserve raw CRLF bytes despite autocrlf input', async () => {
  const w = cloned(started()), a = w.laptop, b = w.desk;
  b.git('config', 'core.autocrlf', 'input'); b.put('README.txt', 'hello\r\n');
  a.put('README.txt', 'incoming\n'); a.git('add', 'README.txt'); a.git('commit', '-qm', 'incoming'); await saved(a);
  const result = ok(await b.restore(), 'restored');
  const id = result.backup.command.split(' ').at(-1);
  const backup = await carry.carryBackups({ project: 'demo-app', env: b.env, id });
  assert.equal(backup.status, 'ok', backup.message);
  assert.equal(readFileSync(backup.dir + '/README.txt', 'utf8'), 'hello\r\n');
});

test('review3 4: a password type in an unpushed code commit travels without holding the commit', async () => {
  assert.equal(contentReason('types.ts', Buffer.from('password: string')), '');
  const {laptop: a, desk: b} = cloned(started()); a.put('types.ts', 'type Form = {password: string};\n');
  a.git('add', 'types.ts'); a.git('commit', '-qm', 'ordinary type'); const row = await saved(a);
  assert.equal(row.manifest.head, a.git('rev-parse', 'HEAD')); assert.equal(row.held.length, 0);
  ok(await b.restore(), 'restored'); assert.equal(b.read('types.ts'), a.read('types.ts'));
});
test('review3 medium: container cloud and kube credential names stay local', async () => {
  for (const path of ['kubeconfig', '.docker/config.json', 'secrets.json']) assert.ok(nameReason(path), path);
  const {laptop: a} = started();
  for (const path of ['kubeconfig', '.docker/config.json', 'secrets.json']) a.put(path, 'private marker');
  const row = await saved(a); assert.equal(row.skipped.length, 3);
});
