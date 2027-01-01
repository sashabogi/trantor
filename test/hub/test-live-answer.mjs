// #19542 — the composed answer lives on the Live item: a person's key stores it, /live/item reads it
// back after a reload, the open ask with named choices shows in the view, and a downgrade strips it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '../..');
const scratch = join(root, '.agent-bus-out');
mkdirSync(scratch, { recursive: true });

const { createLive, downgradeLiveState } = await import('../../hub/live.mjs');
const { routeLive } = await import('../../hub/routes/live.mjs');
const { accessTo, decide } = await import('../../hub/access-table.mjs');

function fixture() {
  const dir = mkdtempSync(join(scratch, 'live-answer-'));
  const state = { peers: {}, liveItems: [], liveUploads: [], tasks: [], requests: [], messages: [] };
  let now = 5000000;
  const live = createLive({ state, dir, now: () => now, markDirty() {}, stored: async () => {}, emit: () => {} });
  const make = () => live.update('alpha', { title: 'Smile fold' }, { name: 'codex-40:alpha', key: 'maker-key' }).item.id;
  return { dir, state, live, make, close: () => rmSync(dir, { recursive: true, force: true }) };
}
const answer = {
  text: 'About Smile fold.\nPicture 2, "Fold B": this one.\nNote 1 on picture 2: upper left, 23 % / 41 %. Pale circle.',
  choice: { picture: 2, pick: 'this' }, all: null, ask: 'B',
  notes: [{ entry: 'entry-2', picture: 2, words: 'Pale circle.', x: 0.23, y: 0.41 }],
};
function route(f, auth) {
  const ctx = { live: f.live, state: f.state, canon: value => value, canRead: () => true, AUTH_MODE: 'enforce', scopeAllows: () => false,
    json: (_res, status, body) => ({ status, ...body }), body: async req => req.input };
  return (method, P, input = {}) => routeLive({ req: { method, input }, res: {}, q: input, P, auth, ctx });
}
const person = { identity: { kind: 'human', name: 'operator' }, warning: false, pubkey: 'person-key' };
const agent = { identity: { kind: 'agent', name: 'codex-40:alpha' }, warning: false, pubkey: 'maker-key' };

test('a person stores the composed answer on the item and /live/item reads it back', async () => {
  const f = fixture();
  try {
    const id = f.make();
    const kept = await route(f, person)('POST', '/live/answer', { project: 'alpha', id, answer });
    assert.equal(kept.status, 200);
    assert.equal(kept.item.answer.text, answer.text);
    assert.equal(kept.item.answer.choice.pick, 'this');
    assert.equal(kept.item.answer.notes[0].x, 0.23);
    // The store keeps it like a reload would: a fresh read through the row answers the same.
    const reread = f.live.view(f.live.lookup('alpha', id));
    assert.equal(reread.answer.by, 'operator');
    assert.equal(reread.answer.notes[0].words, 'Pale circle.');
    const got = await route(f, person)('GET', '/live/item', { project: 'alpha', id });
    assert.equal(got.item.answer.ask, 'B');
  } finally { f.close(); }
});
test('an agent key cannot store an answer, and bad shapes are refused', async () => {
  const f = fixture();
  try {
    const id = f.make();
    const refused = await route(f, agent)('POST', '/live/answer', { project: 'alpha', id, answer });
    assert.equal(refused.status, 403);
    const anonymous = await route(f, null)('POST', '/live/answer', { project: 'alpha', id, answer });
    assert.ok(anonymous.status >= 400, 'no person, no store');
    assert.equal(f.live.lookup('alpha', id).answer, undefined);
    for (const bad of [{ text: '' }, { text: 'ok', notes: [{ entry: 'e', picture: 1, words: 'w', x: 2, y: 0 }] }, { text: 'ok', all: 'maybe' }, { text: 'ok', choice: { picture: 0, pick: 'this' } }]) {
      const result = await route(f, person)('POST', '/live/answer', { project: 'alpha', id, answer: bad });
      assert.equal(result.status, 400, JSON.stringify(bad));
    }
    assert.equal((await route(f, person)('POST', '/live/answer', { project: 'alpha', id: 'gone', answer })).status, 404);
  } finally { f.close(); }
});
test('the access table names the person-only row', () => {
  const entry = accessTo('POST', '/live/answer');
  assert.equal(entry.person, 'answer a Live item');
  const seat = { identity: { kind: 'agent' }, grants: [{ project: 'alpha', role: 'owner' }], home: 'alpha' };
  assert.equal(decide({ mode: 'enforce', method: 'POST', entry, signer: seat, project: 'alpha' }).code, 403);
  const human = { identity: { kind: 'human', name: 'operator' }, grants: [{ project: 'alpha', role: 'read' }], home: 'alpha' };
  assert.equal(decide({ mode: 'enforce', method: 'POST', entry, signer: human, project: 'alpha' }).ok, true);
});
test('an open ask with named choices shows on the item of its card, and settles away', async () => {
  const f = fixture();
  try {
    const id = f.make();
    assert.equal(f.live.view(f.live.lookup('alpha', id)).ask, null);
    f.state.tasks.push({ id: 19542, project: 'alpha', status: 'doing', title: 'Smile fold, round 2' });
    f.live.update('alpha', { id, card: 19542 }, { name: 'codex-40:alpha', key: 'maker-key' });
    f.state.messages.push({ id: 88, ts: 1, from: 'codex-40:alpha', to: 'owner', kind: 'ask', text: 'Which smile fold? Choose one. #19542', project: 'alpha', options: ['A', 'B', 'C'] });
    f.state.requests.push({ type: 'question', ref: 88, project: 'alpha', card: 19542, asker: 'codex-40:alpha', to: 'owner', state: 'open', input: { text: 'Which smile fold? Choose one.' }, options: ['A', 'B', 'C'], at: 1 });
    const view = f.live.view(f.live.lookup('alpha', id));
    assert.deepEqual(view.ask, { id: 88, to: 'codex-40:alpha', text: 'Which smile fold? Choose one.', choices: ['A', 'B', 'C'] });
    f.state.requests[0].state = 'answered';
    assert.equal(f.live.view(f.live.lookup('alpha', id)).ask, null);
  } finally { f.close(); }
});
test('a downgrade strips the answer like every other library field', () => {
  const state = { liveItems: [{ id: 'one', project: 'alpha', title: 'T', answer: { text: 'kept?' }, entries: [] }] };
  downgradeLiveState(state);
  assert.equal(state.liveItems[0].answer, undefined);
});
