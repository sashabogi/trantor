import '../isolate-bus.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { capWake, capBcast, composePrompt, PAYLOAD_CAPS } from '../../bin/crew-payload.mjs';

const middle = 'POINT TWO: preserve the original recordings and check the negative path.';
const body = ('POINT ONE: contract #18966\n' + 'a'.repeat(1900) + '\n' + middle + '\n').padEnd(3900, 'z') + 'POINT THREE: report every check.'.padEnd(100, '.');
const message = { id: 41, from: 'lead:sample', to: 'codex:sample', text: body };
function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'long-wake-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test('4,000-character contract keeps its middle or names a complete local copy', t => {
  assert.equal(body.length, 4000);
  const root = fixture(t);
  const result = capWake([message], PAYLOAD_CAPS, root);
  assert.ok(result.text.includes(middle) || result.text.includes('.agent-bus-out/'), 'middle lost with no full-message file');
  assert.ok(result.filesText, 'runner must persist and name the whole message');
  const paths = [...result.filesText.matchAll(/"([^"\n]+\.txt)"/g)].map(m => m[1]);
  assert.equal(paths.length, 1);
  assert.equal(fs.readFileSync(paths[0], 'utf8'), body);
  assert.ok(result.text.includes(paths[0]), 'elision marker names the actual saved file');
});

const filePaths = result => [...result.filesText.matchAll(/"([^"\n]+\.txt)"/g)].map(m => m[1]);

test('head and tail remain visible; retries reuse private, byte-exact Unicode copies', t => {
  const root = fixture(t), text = 'first point\n' + 'résumé 🦊\r\n'.repeat(400) + 'last point';
  const messages = [{ ...message, text }];
  const first = capWake(messages, PAYLOAD_CAPS, root);
  const again = capWake(messages, PAYLOAD_CAPS, root);
  assert.match(first.text, /^\[lead:sample\]: first point/);
  assert.ok(first.text.endsWith('last point'));
  assert.match(first.text, /chars elided\. Read the whole message before acting/);
  assert.equal(first.filesText, again.filesText);
  const [path] = filePaths(first);
  assert.equal(fs.readFileSync(path, 'utf8'), text);
  assert.equal(fs.statSync(path).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(join(root, '.agent-bus-out/wake-messages')).filter(name => name.endsWith('.txt')).length, 1);
  assert.ok(first.text.length < 2600);
});

test('whole-message paths survive a total cap that removes the wake previews', t => {
  const root = fixture(t);
  const messages = [message, { ...message, id: 42, text: 'short but still owed' }];
  const result = capWake(messages, PAYLOAD_CAPS, root);
  const built = composePrompt([
    { name: 'wake', text: result.text, messages: result, trim: 'truncate', order: 4 },
  ], { ...PAYLOAD_CAPS, totalChars: result.filesText.length });
  assert.equal(built.truncated, true);
  assert.ok(!built.prompt.includes('POINT ONE'));
  for (const [i, path] of filePaths({ filesText: built.prompt }).entries()) {
    assert.ok(built.prompt.includes(path));
    assert.equal(fs.readFileSync(path, 'utf8'), messages[i].text);
  }
});

test('an unavailable or altered archive cannot yield a shortened contract', t => {
  const root = fixture(t), out = join(root, '.agent-bus-out');
  fs.writeFileSync(out, 'not a directory');
  assert.throws(() => capWake([message], PAYLOAD_CAPS, root));
  fs.unlinkSync(out);
  const first = capWake([message], PAYLOAD_CAPS, root), [path] = filePaths(first);
  fs.writeFileSync(path, 'incomplete copy');
  assert.throws(() => capWake([message], PAYLOAD_CAPS, root));
  assert.ok(capWake([message]).text.includes(middle), 'no archive means no elision');
});

test('archive symlinks cannot overwrite another file', t => {
  const root = fixture(t), outside = join(root, 'other');
  fs.mkdirSync(outside);
  fs.symlinkSync(outside, join(root, '.agent-bus-out'));
  assert.throws(() => capWake([message], PAYLOAD_CAPS, root), /real directory/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('saved messages do not dirty a project that has no scratch ignore rule', async t => {
  const { spawnSync } = await import('node:child_process');
  const root = fixture(t);
  const git = args => spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', timeout: 5000 });
  assert.equal(git(['init', '-q']).status, 0);
  capWake([message], PAYLOAD_CAPS, root);
  const status = git(['status', '--porcelain', '--untracked-files=all']);
  assert.equal(status.status, 0, status.stderr);
  assert.equal(status.stdout, '');
});

test('batched direct messages also retain their whole text', async t => {
  const { capBcast } = await import('../../bin/crew-payload.mjs');
  const root = fixture(t), result = capBcast([{ ...message, wake: false }], PAYLOAD_CAPS, root);
  const [path] = filePaths(result);
  assert.ok(result.text.includes(path));
  assert.equal(fs.readFileSync(path, 'utf8'), body);
});

test('critical-pressure cleanup keeps the open contract text, including old copies', async t => {
  const { runClean } = await import('../../lib/disk.mjs');
  const { scratchContents } = await import('../../lib/disk-content.mjs');
  const home = fixture(t), worktree = join(home, '.agent-bus/worktrees/sample/codex');
  fs.mkdirSync(worktree, { recursive: true });
  const result = capWake([message], PAYLOAD_CAPS, worktree), [path] = filePaths(result);
  const old = new Date(Date.now() - 30 * 86400000);
  fs.utimesSync(path, old, old);
  const d = { home, worktree, fs: { ...fs, statfsSync: () => ({ bavail: 2, blocks: 100, bsize: 1 }) },
    now: Date.now(), pressure: 'critical', referenceText: new Map([['sample', 'Card #18966 doing']]),
    cwds: () => [], exec: () => ({ status: 0, stdout: '' }), log: () => {} };
  const inventory = scratchContents(d, join(worktree, '.agent-bus-out'));
  assert.deepEqual(inventory.safe, []);
  assert.ok(inventory.kept.some(row => row.path === join(worktree, '.agent-bus-out/wake-messages') && row.files === 2));
  await runClean({ pressure: 'critical', plan: [path, join(worktree, '.agent-bus-out/wake-messages')].map(path =>
    ({ type: 'scratch-entry', path, project: 'sample', seat: 'codex' })) }, d);
  assert.equal(fs.readFileSync(path, 'utf8'), body);
});

test('unshortened direct and broadcast prompts are byte-identical with archiving', t => {
  const root = fixture(t);
  for (const cap of [capWake, capBcast]) {
    const messages = [{ ...message, text: 'short direct' }, { ...message, id: 42, to: 'all', text: 'short broadcast' }];
    const archived = cap(messages, PAYLOAD_CAPS, root);
    const plain = cap(messages);
    assert.equal(archived.filesText, '');
    const sections = result => [{ name: 'messages', text: 'header\n' + result.text + '\n', messages: result, trim: 'truncate', order: 1 }];
    assert.equal(composePrompt(sections(archived)).prompt, composePrompt(sections(plain)).prompt);
  }
  assert.equal(fs.readdirSync(join(root, '.agent-bus-out/wake-messages')).filter(name => name.endsWith('.txt')).length, 2);
});

test('each per-message cap lists only the shortened member of a mixed batch', t => {
  const root = fixture(t);
  for (const cap of [capWake, capBcast]) {
    const result = cap([{ ...message, id: 40, text: 'already complete' }, message,
      { ...message, id: 42, to: 'all', text: 'complete broadcast' }], PAYLOAD_CAPS, root);
    assert.deepEqual(filePaths(result), [result.messages[1].path]);
    const built = composePrompt([{ name: 'messages', text: result.text, messages: result }]);
    assert.deepEqual(filePaths({ filesText: built.prompt.slice(built.prompt.indexOf('\nFull ')) }), [result.messages[1].path]);
  }
});

test('total cap lists only the cut message, including when its header alone survives', t => {
  const root = fixture(t);
  const result = capWake([{ ...message, text: 'fully visible' }, { ...message, id: 42, text: 'z'.repeat(1900) }], PAYLOAD_CAPS, root);
  const prefix = 'NEW BUS MESSAGES:\n';
  const files = `\n${result.heading}\n${result.messages[1].label}\n`;
  const sections = [{ name: 'wake', text: prefix + result.text + '\n', messages: result, trim: 'truncate', order: 4 }];
  const built = composePrompt(sections, { ...PAYLOAD_CAPS, totalChars: prefix.length + result.messages[0].end + 10 + files.length });
  assert.ok(built.prompt.includes('fully visible'));
  assert.deepEqual(filePaths({ filesText: built.prompt }), [result.messages[1].path]);
});

test('total cap dropping context lists every removed broadcast but no complete wake', t => {
  const root = fixture(t);
  const ctx = capBcast([{ ...message, text: 'short context' }, { ...message, id: 42, text: 'more context' }], PAYLOAD_CAPS, root);
  const wake = capWake([{ ...message, id: 43, text: 'complete wake' }], PAYLOAD_CAPS, root);
  const built = composePrompt([
    { name: 'ctx', text: 'FYI:\n' + ctx.text, messages: ctx, trim: 'drop', order: 1 },
    { name: 'wake', text: wake.text, messages: wake },
  ], { ...PAYLOAD_CAPS, totalChars: wake.text.length });
  assert.ok(built.prompt.includes('complete wake'));
  assert.deepEqual(filePaths({ filesText: built.prompt }), ctx.messages.map(m => m.path));
  assert.ok(!built.prompt.includes('Full bus messages'));
});
