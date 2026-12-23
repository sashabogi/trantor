// #17754: ownership, retention and bounded untracked snapshots in the fourth design.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {writeFileSync, truncateSync, existsSync, rmSync} from 'node:fs';
import {cloned, started, saved, PROJECT, visible} from './_world.mjs';
import {fault} from './_fault.mjs';
import {recoverCarry} from '../../lib/carry.mjs';
const apply = "name === 'spawnSync' && args[1].includes('read-tree') && args[1].includes('-u')";
for (const name of ['HEAD.lock', 'refs/heads/main.lock']) test('review4: orphan ' + name + ' is named and preserved', async () => {
  const {laptop:a, desk:b} = cloned(started());
  a.put('README.txt', 'incoming'); await saved(a); await fault(b, {match: apply});
  b.put('.git/' + name, 'foreign ref lock');
  const row = await recoverCarry({project: PROJECT, env: b.env});
  assert.equal(b.read('.git/' + name), 'foreign ref lock');
  assert.match(row.message, new RegExp(name.replaceAll('.', '\\.')));
  assert.match(row.message, /git .*status/);
  assert.equal(b.has('.git/index.lock'), false);
});
test('review4: untracked bytes above 200 MB skip the entire untracked part', async () => {
  const {laptop:a} = started();
  for (let i=0; i<11; i++) { a.put('generated/'+i, ''); truncateSync(a.at('generated/'+i), 19*1024*1024); }
  a.put('small', 'also untracked');
  const row = await saved(a);
  assert.ok(row.skipped.some(r => /200 MB/.test(r.reason)));
  const tree = a.git('--git-dir', join(a.bus, 'carry', PROJECT+'.git'), 'ls-tree', '-r', '--name-only', row.manifest.work);
  assert.doesNotMatch(tree, /generated|small/);
});
test('review4: save retains the newest twenty and fourteen days, preserving foreign refs', async () => {
  const {laptop:a} = started(); await saved(a);
  const dir = join(a.bus, 'carry', PROJECT+'.git');
  const sha = a.git('--git-dir', dir, 'for-each-ref', '--format=%(objectname)', 'refs/trantor/before').split('\n')[0];
  const old = Date.now()-30*86400000, refs=[];
  for(let i=0;i<25;i++) {
    const ref = `refs/trantor/before/${old+i}-before-${randomUUID()}`; refs.push(ref);
    a.git('--git-dir',dir,'update-ref',ref,sha);
  }
  const foreign = `refs/trantor/before/${old-1}-foreign`;
  a.git('--git-dir',dir,'update-ref',foreign,sha);
  a.put('new', 'change'); const savedRow = await saved(a);
  const names = a.git('--git-dir',dir,'for-each-ref','--format=%(refname)','refs/trantor/before').split('\n');
  assert.ok(names.includes(foreign)); assert.ok(names.includes(refs.at(-1))); assert.ok(!names.includes(refs[0]));
  assert.equal(names.filter(r=>refs.includes(r)).length,18);
  assert.match(savedRow.notes.join(' '), /Pruned/);
  assert.doesNotMatch((await a.save()).notes.join(' '), /Pruned/);
});
test('review4: a held commit uses a sibling and leaves the branch and checkout unchanged', async () => {
  const {laptop:a, desk:b} = cloned(started());
  a.put('.env', 'private'); a.git('add', '.env'); a.git('commit','-qm','local config'); a.put('ordinary','incoming');
  await saved(a); const files = () => Object.fromEntries(Object.entries(visible(b)).filter(([path]) => !path.startsWith(".git")));
  const before = files(), head=b.git('rev-parse','HEAD');
  const row=await b.restore(); assert.equal(row.status,'fresh',row.message);
  assert.deepEqual(files(),before); assert.equal(b.git('rev-parse','HEAD'),head); assert.equal(b.has('.env'),false);
});
