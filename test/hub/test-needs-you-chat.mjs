import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatNeedsYou } from '../../hub/needs-you-chat.mjs';

function fixture() {
  const block = { kind: 'tool', tool: 'AskUserQuestion', tool_id: 'q1', ask: [{ question: 'Ship?' }] };
  const mirror = { session: 's1', host: 'mac', meta: { blocked: true },
    turns: new Map([[0, { idx: 0, role: 'assistant', blocks: [block] }]]) };
  const state = { sessionPrompts: [] }, mirrors = new Map([['project', mirror]]);
  return { block, mirror, state, mirrors, rows: () => chatNeedsYou(mirrors, state) };
}

test('an unanswered transcript question survives missing or late blocked metadata', () => {
  const f = fixture(), original = f.rows();
  for (const meta of [{}, { blocked: false }, { blocked: false, working: true }, { blocked: true }]) {
    f.mirror.meta = meta;
    assert.deepEqual(f.rows(), original);
    assert.equal(f.rows().length, 1);
  }
});

test('answers and completed questions disappear regardless of blocked state', () => {
  for (const blocked of [true, false]) {
    const f = fixture(); f.mirror.meta.blocked = blocked;
    for (const status of ['queued', 'claimed', 'delivered', 'sent']) {
      f.state.sessionPrompts = [{ project: 'project', session: 's1', kind: 'answer', toolId: 'q1', status }];
      assert.equal(f.rows().length, 0);
    }
    f.state.sessionPrompts[0].status = 'failed';
    assert.equal(f.rows().length, 1);
    f.block.answer = '';
    assert.equal(f.rows().length, 0);
    delete f.block.answer; f.block.done = true;
    assert.equal(f.rows().length, 0);
  }
});

test('later conversation progress retires an old question; queued and empty turns do not', () => {
  for (const role of ['user', 'assistant']) {
    const f = fixture(); f.mirror.meta.blocked = false;
    const next = { idx: 1, role, blocks: [] };
    f.mirror.turns.set(1, next);
    assert.equal(f.rows().length, 1);
    next.blocks = [{ kind: 'text', text: 'Continue.' }]; next.queued = true;
    assert.equal(f.rows().length, 1);
    delete next.queued;
    assert.equal(f.rows().length, 0);
    f.mirror.turns.set(2, { idx: 2, role: 'assistant', blocks: [{ ...f.block, tool_id: 'q2' }] });
    assert.deepEqual(f.rows().map(row => row.answer.body.toolId), ['q2']);
    f.mirrors.set('project', { ...f.mirror, session: 's2', turns: new Map() });
    assert.equal(f.rows().length, 0);
  }
});

test('a question asked from a script stays while messages arrive beside it, until it is answered', () => {
  const f = fixture(); f.mirror.meta.blocked = false; f.block.tool_id = 'repl_7';
  f.mirror.turns.set(1, { idx: 1, role: 'user', blocks: [{ kind: 'text', text: 'A build finished.' }] });
  f.mirror.turns.set(2, { idx: 2, role: 'assistant', blocks: [{ kind: 'text', text: 'Seen.' }] });
  assert.deepEqual(f.rows().map(row => row.answer.body.toolId), ['repl_7']);
  f.block.answer = 'Yes';
  assert.equal(f.rows().length, 0);
});
