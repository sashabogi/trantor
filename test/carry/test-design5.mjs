// #17754: review5 regressions, first run against the formatted f24162ba baseline.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {started, cloned, saved, PROJECT} from './_world.mjs';
import {fault} from './_fault.mjs';
import {recoverCarry, carryBackups} from '../../lib/carry.mjs';
const applying = "name === 'spawnSync' && args[1]?.includes('read-tree') && args[1]?.includes('-u')";
const state = b => JSON.parse(fs.readFileSync(join(b.bus, 'carry', PROJECT + '.json')));
async function incoming({diverged = false, staged = false} = {}) {
  const w = cloned(started());
  w.laptop.put('README.txt', 'incoming');
  w.laptop.git('add', 'README.txt');
  if (!staged) w.laptop.git('commit', '-qm', 'incoming');
  if (diverged) w.desk.put('README.txt', 'owner');
  await saved(w.laptop);
  return w;
}
test('review5 B1: ignored nested repositories and agent worktrees do not block save or restore', async () => {
  const {laptop:a, desk:b} = cloned(started());
  for (const m of [a,b]) {
    m.put('.git/info/exclude', 'node_modules/\n.claude/worktrees/\n');
    fs.mkdirSync(m.at('node_modules/vendor'), {recursive:true});
    m.git('-C', m.at('node_modules/vendor'), 'init', '-q');
    m.put('node_modules/vendor/owner', 'do not touch');
    m.git('worktree', 'add', '--detach', m.at('.claude/worktrees/agent'));
  }
  a.put('new', 'incoming');
  const row = await saved(a);
  assert.ok(!row.skipped.some(r=>r.path.includes('node_modules') || r.path.includes('.claude')));
  const result = await b.restore(); assert.equal(result.status, 'restored', result.message);
  assert.equal(b.read('node_modules/vendor/owner'), 'do not touch');
});
test('review5 B2: an unwritable fresh folder cannot retain the original index lock', async () => {
  const {desk:b} = await incoming(); await fault(b, {match:applying});
  const originalJournal = state(b).journal.file;
  const result = await fault(b, {action:'recoverCarry', setup:`
    const mkdir = fs.mkdirSync;
    fs.mkdirSync = (path, options) => {
      if (String(path).includes('-carry-') || String(path).includes('/fresh-') || String(path).includes('/copy-folder-')) {
        const error = new Error('fresh folder denied'); error.code = 'EACCES'; throw error;
      }
      return mkdir(path, options);
    };
  `});
  assert.equal(b.has('.git/index.lock'), false, result.message);
  assert.equal(fs.existsSync(originalJournal), false);
  assert.ok(state(b).journal?.copying || state(b).pendingCopy);
  assert.match(result.message, /trantor carry recover/);
  b.put('z','owner'); b.git('add','z');
  assert.equal((await recoverCarry({project:PROJECT, env:b.env})).status, 'fresh');
});
test('review5 B3: an unavailable worktree still reserves its branch', async () => {
  const {laptop:a, desk:b} = cloned(started());
  a.git('checkout','-qb','feat'); a.put('README.txt','incoming'); a.git('add','.'); a.git('commit','-qm','incoming');
  b.git('worktree','add','-qb','feat',b.dir+'-seat');
  fs.renameSync(b.dir+'-seat',b.dir+'-unplugged');
  const before=b.git('rev-parse','feat'); await saved(a);
  const row=await b.restore(); assert.equal(row.status,'fresh',row.message); assert.equal(b.git('rev-parse','feat'),before);
});
test('review5 S1: equal HEADs do not install incoming staged edits after a pre-ref crash', async () => {
  const {desk:b}=await incoming({staged:true});
  const match="name === 'spawnSync' && args[1].includes(root) && args[1].includes('update-ref') && args[1].includes('--stdin')";
  assert.equal((await fault(b,{match,after:false})).killed,true);
  await recoverCarry({project:PROJECT,env:b.env});
  assert.equal(b.git('diff','--cached','--name-only'),'');
  b.put('z','owner'); b.git('add','z'); b.git('commit','-qm','only z');
  assert.equal(b.git('diff-tree','--no-commit-id','--name-only','-r','HEAD'),'z');
});
test('review5 S2: old restore and interruption before refs are never pruned by save', async () => {
  const {laptop:a}=started(); await saved(a);
  const store=join(a.bus,'carry',PROJECT+'.git');
  const sha=a.git('--git-dir',store,'for-each-ref','--format=%(objectname)','refs/trantor/before').split('\n')[0];
  const refs=Array.from({length:24},(_,i)=>`refs/trantor/before/${Date.now()-30*86400000+i}-${i%2?'interrupted':'before'}-${randomUUID()}`);
  for(const ref of refs)a.git('--git-dir',store,'update-ref',ref,sha);
  a.put('changed','new save'); await saved(a);
  const left=a.git('--git-dir',store,'for-each-ref','--format=%(refname)','refs/trantor/before').split('\n');
  assert.ok(refs.every(ref=>left.includes(ref)));
});
test('review5 S3: repeated restores reuse a finished fresh folder outside project discovery', async () => {
  const {desk:b}=await incoming({diverged:true});
  const first=await b.restore(), second=await b.restore();
  assert.equal(first.status,'fresh'); assert.equal(second.dir,first.dir);
  assert.notEqual(dirname(first.dir),dirname(b.dir));
});
test('review5 S3: interrupted fresh checkout is finished in the same folder', async () => {
  const {desk:b}=await incoming({diverged:true});
  const match="name === 'spawnSync' && args[1].includes('checkout') && args[1].includes('--detach')";
  assert.equal((await fault(b,{match,after:false})).killed,true);
  const record=state(b), path=record.fresh?.dir ?? record.journal?.fresh;
  const row=await recoverCarry({project:PROJECT,env:b.env});
  assert.equal(row.dir,path); assert.equal(fs.readFileSync(join(row.dir,'README.txt'),'utf8'),'incoming');
});
test('review5 S4: extracted backups and fresh folders are private', async () => {
  const {desk:b}=await incoming({diverged:true});
  const fresh=await b.restore();
  const row=await carryBackups({project:PROJECT,env:b.env,id:fresh.backup.id});
  assert.equal(fs.statSync(row.dir).mode&0o777,0o700);
  assert.equal(fs.statSync(fresh.dir).mode&0o777,0o700);
});
for(const both of [false,true])test('review5 S5: damaged journal '+(both?'copies name the preserved lock':'uses its surviving copy'),async()=>{
  const {desk:b}=await incoming(); await fault(b,{match:applying});
  const file = state(b).journal.file, journal = JSON.parse(fs.readFileSync(file));
  assert.ok(journal.child?.start);
  assert.deepEqual(JSON.parse(fs.readFileSync(file + '.copy')).child, journal.child);
  fs.writeFileSync(file,'');
  if(both){ fs.writeFileSync(file + '.copy',''); fs.writeFileSync(join(b.bus,'carry',PROJECT+'.json'),'{'); }
  const row=await recoverCarry({project:PROJECT,env:b.env});
  if(both){ assert.equal(row.status,'decision'); assert.match(row.message,/index.lock/); assert.match(row.message,/git .*status/); }
  else { assert.equal(b.has('.git/index.lock'),false,row.message); assert.equal(row.status,'fresh'); }
});
test('review5 S6: hidden index-flag edits are reported as staying here',async()=>{
  const {laptop:a}=started(); a.git('update-index','--assume-unchanged','README.txt');
  a.git('update-index','--skip-worktree','src/app.js'); a.put('README.txt','hidden owner'); a.put('src/app.js','hidden script');
  const row=await saved(a);
  for(const path of ['README.txt','src/app.js'])assert.ok(row.skipped.some(r=>r.path===path&&/stays? here/.test(r.reason)),path);
});

test('review5 B1: an ignored file prefix does not hide a neighboring repository', async () => {
  const {laptop:a}=started(); a.put('.git/info/exclude','notes\n'); a.put('notes','ignored');
  fs.mkdirSync(a.at('notes-repo')); a.git('-C',a.at('notes-repo'),'init','-q');
  a.put('notes-repo/owner','nested work');
  const row=await saved(a); assert.ok(row.skipped.some(r=>r.path==='notes-repo/'));
});
