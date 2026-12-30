import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createLive } from '../../hub/live.mjs';

const scratch = resolve(import.meta.dirname, '../../.agent-bus-out'), MINUTE = 60e3, START = Date.UTC(2026, 11, 29, 19);
mkdirSync(scratch, { recursive: true });
function fixture(t) {
  let time = START;
  const dir = mkdtempSync(join(scratch, 'live-quiet-')), events = [];
  const state = { peers: {} };
  const options = { state, dir, markDirty() {}, stored: async () => {}, emit: e => events.push(e), now: () => time };
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const live = createLive(options);
  return { live, options, state, events, add: (id, patch = {}) => live.update('alpha', { id, title: id, ...patch }, { name: 'maker', key: 'key' }).item,
    // The maker is there all along, as after a handoff: only the item is silent.
    at: minutes => { time = START + minutes * MINUTE; state.peers.maker = { lastSeen: time }; live.sweep(); } };
}
const quiet = (live, id) => [live.list('alpha', '').find(i => i.id === id).quietSince, live.all(() => true, '', true).find(i => i.id === id).quietSince, live.view(live.item('alpha', id)).quietSince];

test('twenty minutes without news is quiet, still running, and news wakes it up', t => {
  const f = fixture(t); f.add('film', { step: 'Rendering' });
  f.at(19.99); assert.deepEqual(quiet(f.live, 'film'), [null, null, null]);
  f.at(20); assert.deepEqual(quiet(f.live, 'film'), [START, START, START]);
  f.at(300); assert.equal(f.live.item('alpha', 'film').state, 'running');
  assert.deepEqual(quiet(f.live, 'film'), [START, START, START]);
  f.add('film', { log: ['one line'] });
  assert.deepEqual(quiet(f.live, 'film'), [null, null, null]);
  f.at(320); assert.equal(quiet(f.live, 'film')[0], START + 300 * MINUTE);
  f.add('film', { state: 'done' }); f.at(400);
  assert.equal(f.live.list('alpha', '')[0].quietSince, null, 'finished work is never quiet');
});
test('an item may name a longer time, never a shorter one', t => {
  const f = fixture(t); f.add('training', { quietAfter: 180 }); f.add('hasty', { quietAfter: 1 });
  f.at(19); assert.equal(quiet(f.live, 'hasty')[0], null);
  f.at(179); assert.equal(quiet(f.live, 'training')[0], null); assert.equal(quiet(f.live, 'hasty')[0], START);
  f.at(180); assert.equal(quiet(f.live, 'training')[0], START);
  assert.throws(() => f.add('training', { quietAfter: 0 }), /invalid/);
  assert.throws(() => f.add('training', { quietAfter: 1e6 }), /invalid/);
});
test('screens hear once that an item went quiet, without a new revision', t => {
  const f = fixture(t), { rev } = f.add('film');
  f.at(19); f.events.length = 0;
  f.at(20); f.at(21); f.at(22);
  assert.deepEqual(f.events, [{ type: 'live.updated', project: 'alpha', id: 'film', rev, state: 'running' }]);
  f.add('film', { note: 'New' }); f.events.length = 0; f.at(41); assert.equal(f.events.length, 0);
  f.at(42); assert.equal(f.events.length, 1);
  assert.equal(createLive(f.options).list('alpha', '')[0].quietSince, START + 22 * MINUTE, 'a restart keeps it');
});
