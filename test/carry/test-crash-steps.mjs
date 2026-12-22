// #17754: cover every observed write and Git boundary, then every boundary in offline recovery.
import { PROJECT, cloned, ok, saved, started } from './_world.mjs';
import { fault } from './_fault.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { carryBackups } from '../../lib/carry.mjs';

async function fixture() {
  const w = cloned(started());
  w.laptop.put('README.txt', 'incoming marker'); await saved(w.laptop);
  return w;
}
const displaced = "name === 'renameSync' && String(args[0]) === root + '/README.txt'";
function bytesRemain(b) {
  if (b.has('README.txt') && b.read('README.txt') === 'hello\n') return;
  const root = join(b.bus, 'carry', PROJECT + '.backups');
  assert.ok(existsSync(root));
  assert.ok(readdirSync(root).some(id => {
    const dir = join(root, id);
    return readdirSync(dir).filter(name => name.startsWith('before-')).some(name => readFileSync(join(dir, name), 'utf8') === 'hello\n');
  }));
}
async function finish(b) {
  if (b.has('.git/index.lock')) await b.status();
  b.git('status', '--porcelain');
  const row = await b.restore();
  assert.ok(['restored', 'already', 'decision'].includes(row.status), row.message);
  assert.equal(b.has('.git/index.lock'), false);
  bytesRemain(b);
  ok(await carryBackups({ project: PROJECT, env: b.env }), 'ok');
}

test('review2 every save restore and retry write or Git boundary survives kill', { timeout: 600000 }, async t => {
  const initial = await fixture();
  const restoreTrace = await fault(initial.desk, { match: 'true', effect: 'trace' });
  for (let i = 1; i <= restoreTrace.trace.length; i++) {
    const { desk: b } = await fixture();
    const first = await fault(b, { match: 'true', occurrence: i });
    assert.equal(first.killed, true, 'restore step ' + i);
    await finish(b);
    if (i % 50 === 0) console.log('restore boundaries checked: ' + i);
  }
  t.diagnostic('restore kill boundaries: ' + restoreTrace.trace.length);
  const interrupted = await fixture();
  await fault(interrupted.desk, { match: displaced });
  const retryTrace = await fault(interrupted.desk, { match: 'true', effect: 'trace' });
  for (let i = 1; i <= retryTrace.trace.length; i++) {
    const { desk: b } = await fixture();
    assert.equal((await fault(b, { match: displaced })).killed, true);
    assert.equal((await fault(b, { match: 'true', occurrence: i })).killed, true, 'retry step ' + i);
    await finish(b);
    if (i % 25 === 0) console.log('retry boundaries checked: ' + i);
  }
  t.diagnostic('double kill retry boundaries: ' + retryTrace.trace.length);
  const source = cloned(started()).laptop; source.put('draft', 'save marker');
  const saveTrace = await fault(source, { action: 'saveCarry', match: 'true', effect: 'trace' });
  for (let i = 1; i <= saveTrace.trace.length; i++) {
    const a = cloned(started()).laptop; a.put('draft', 'save marker');
    assert.equal((await fault(a, { action: 'saveCarry', match: 'true', occurrence: i })).killed, true, 'save step ' + i);
    const row = await a.save(); assert.ok(['saved', 'unchanged'].includes(row.status), row.message);
    assert.equal(a.read('draft'), 'save marker'); assert.equal(a.has('.git/index.lock'), false);
    if (i % 25 === 0) console.log('save boundaries checked: ' + i);
  }
  t.diagnostic('save kill boundaries: ' + saveTrace.trace.length);
});

test('review2 ENOSPC at every write ends with a usable Git and a recoverable copy', { timeout: 300000 }, async t => {
  const match = "name === 'writeFileSync' || name === 'fsyncSync'";
  for (const action of ['saveCarry', 'restoreCarry']) {
    const w = await fixture(), m = action === 'saveCarry' ? w.laptop : w.desk;
    if (action === 'saveCarry') m.put('README.txt', 'changed again');
    const trace = await fault(m, { action, match, effect: 'trace' });
    for (let i = 1; i <= trace.trace.length; i++) {
      const w = await fixture(), m = action === 'saveCarry' ? w.laptop : w.desk;
      if (action === 'saveCarry') m.put('README.txt', 'changed again');
      await fault(m, { action, match, effect: 'space', after: false, occurrence: i });
      if (action === 'saveCarry') {
        const row = await m.save(); assert.ok(['saved', 'unchanged'].includes(row.status), row.message);
        assert.equal(m.read('README.txt'), 'changed again');
      } else await finish(m);
    }
    t.diagnostic(action + ' ENOSPC write boundaries: ' + trace.trace.length);
  }
});
