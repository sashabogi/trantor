// #17754: an older snapshot may already contain an address the current origin policy rejects.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {started, saved} from './_world.mjs';
import {carryMachine} from '../../lib/carry.mjs';

test('review7 R1: an old unsafe origin is omitted from restore JSON and the new folder', async () => {
  const w = started(), {laptop, desk} = w;
  await saved(laptop);
  const git = (args, input) => execFileSync('git', ['--git-dir', w.vault, ...args], {
    env: laptop.env, input, encoding: 'utf8', timeout: 20000,
  }).trim();
  const ref = `refs/trantor/carry/${carryMachine(laptop.env)}/manifest`;
  const manifest = JSON.parse(git(['show', ref + ':manifest.json']));
  manifest.origin = 'alice:password@host:o/r.git';
  const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(manifest));
  const tree = git(['mktree'], `100644 blob ${blob}\tmanifest.json\n`);
  git(['update-ref', ref, git(['commit-tree', tree, '-m', 'old origin fixture'])]);
  const row = await desk.restore();
  assert.equal(row.status, 'restored', row.message);
  assert.equal(row.origin, '');
  assert.ok(!JSON.stringify(row).includes('password'));
  assert.ok(row.notes.some(note => /origin.*left out/i.test(note)), JSON.stringify(row));
  assert.equal(desk.git('remote'), '');
});
