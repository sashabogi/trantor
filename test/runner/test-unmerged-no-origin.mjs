import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createUnmergedReporter } from '../../lib/unmerged.mjs';

const root = new URL('../..', import.meta.url).pathname;
const source = readFileSync(join(root, 'bin/crew-runner.mjs'), 'utf8');
// Execute the runner's reporter wiring against real Git repositories, without starting a seat.
const body = source.slice(source.indexOf('  const unmerged ='), source.indexOf('  // #7778:'));
const wire = Function('createUnmergedReporter', 'gitOut', 'TURN_DIR', 'PERSONA', 'SESSION', 'PROJ', 'api', 'log', body + '\nreturn unmerged;');
function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test('managed project copies without origin get one notice and no failed fetches', async t => {
  mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
  const cwd = mkdtempSync(join(root, '.agent-bus-out/no-origin-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-b', 'trantor-setup']);
  const messages = [];
  const reporter = wire(createUnmergedReporter, (args, dir) => git(dir, args), cwd, 'fixture', 'fixture:sample', 'sample',
    async () => assert.fail('must not publish an empty report without a main ref'), message => messages.push(message));
  try {
    await reporter?.turnEnded();
    await reporter?.turnEnded();
    assert.equal(messages.length, 1);
    assert.match(messages[0], /no origin remote/i);
    assert.doesNotMatch(messages.join('\n'), /fetch failed/);
    assert.equal(git(cwd, ['remote']), '', 'the runner never adds a remote');
  } finally { reporter?.stop(); }
});

test('a configured but unreachable origin still reports fetch failures', async t => {
  const cwd = mkdtempSync(join(root, '.agent-bus-out/broken-origin-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  git(cwd, ['init', '-b', 'trantor-setup']);
  git(cwd, ['remote', 'add', 'origin', join(cwd, 'missing.git')]);
  const messages = [];
  const reporter = wire(createUnmergedReporter, (args, dir) => git(dir, args), cwd, 'fixture', 'fixture:sample', 'sample', async () => ({}), message => messages.push(message));
  try {
    await reporter.turnEnded();
    assert(messages.some(message => message.includes('unmerged fetch failed')));
  } finally { reporter.stop(); }
});
