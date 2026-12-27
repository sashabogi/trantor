import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptRow, readerState } from '../../lib/history/readers.mjs';
import { openHistory } from '../../lib/history/index.mjs';
import { at, json, lines } from './fixtures.mjs';

const kickoff = 'You have just taken over via handoff. Recap now per your instructions.';
const claim = 'FIRST run `trantor claim` to claim the pending handoff and load your context. ';
const rules = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nProject rules\n</INSTRUCTIONS>';
const automatic = [kickoff, claim + kickoff, '1' + kickoff,
  'You just joined. 1) relay_send your introduction. 2) Read your card.', rules,
  '<recommended_plugins>\nAvailable plugins\n</recommended_plugins>',
  'You were just woken via Trantor. Read your card.',
  'Base directory for this skill: /skills/example\nInstructions',
  '<command-message>review</command-message>', '<local-command-stdout>Output</local-command-stdout>',
  '<local-command-caveat>Local command</local-command-caveat>', 'Tool loaded.',
  '[Image: original 3200x2338, displayed at 1600x1169]',
  '<artifact-content-authored-by-others/>\nThe summarized conversation included earlier work.',
];
const person = [
  'Explain this: ' + kickoff, kickoff + ' Please explain the recap.',
  'You have just taken over via handoff. Can you explain what happened?',
  '# AGENTS.md instructions\nPlease update these instructions.', rules + '\nPlease review these rules.',
  'FIRST run `trantor claim`',
  'Why does Tool loaded. appear?', 'Explain <recommended_plugins> to me.',
];
const row = (content, extra = {}) => ({ type: 'user', timestamp: at, message: { role: 'user', content }, ...extra });
const read = value => acceptRow(value, 'claude', 'claude:example', readerState());
const midTurn = 'The user sent a new message while you were working:\n';
const closing = 'This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.';

test('mid-turn wrappers retain multiline user words and trailing continuation', () => {
  const message = 'Look at the amber lighthouse.\nIs the light working?';
  for (const body of [message, '<pasted_content id="59cd">\n' + message + '\n</pasted_content>']) {
    const plain = read(row(midTurn + body + '\n\n' + closing));
    assert.equal(plain.role, 'person');
    assert.equal(plain.text, message);
    const continued = read(row(midTurn + body + '\n\n' + closing + '\n\n[Request interrupted by user]\n\ncontinue'));
    assert.equal(continued.role, 'person');
    assert.equal(continued.text, message + '\n\ncontinue');
    assert.equal(read(row(midTurn + body)).text, message);
  }
  const unfamiliar = message + '\n\nA different closing instruction.';
  assert.equal(read(row(midTurn + unfamiliar)).text, unfamiliar);
  assert.equal(read(row(midTurn + kickoff + '\n\n' + closing)).role, 'note');
  assert.equal(read(row('Explain this: ' + midTurn + message + '\n\n' + closing)).role, 'person');
});

test('current Kimi wire rows without agentId retain main conversation text', () => {
  const state = readerState();
  const user = { type: 'context.append_message', time: Date.parse(at), message: { role: 'user', content: [{ type: 'text', text: 'Find the amber lighthouse' }] } };
  const agent = { type: 'context.append_loop_event', time: Date.parse(at), event: { type: 'content.part', part: { type: 'text', text: 'The amber lighthouse is ready.' } } };
  assert.equal(acceptRow(user, 'kimi', 'kimi:example', state)?.role, 'person');
  assert.equal(acceptRow(agent, 'kimi', 'kimi:example', state)?.text, 'The amber lighthouse is ready.');
  assert.equal(acceptRow({ ...agent, agentId: 'helper' }, 'kimi', 'kimi:example', state), null);
  assert.equal(acceptRow({ ...user, agentId: 'main' }, 'kimi', 'kimi:example', state)?.role, 'person');
});

test('automatic startup, skill, command, image and compaction rows are notes', () => {
  for (const text of automatic) assert.equal(read(row(text))?.role, 'note', text);
});

test('mentions and additional human questions survive generated-text filtering', () => {
  for (const text of person) assert.equal(read(row(text))?.role, 'person', text);
  const mixed = '<teammate-message teammate_id="helper">A helper report.</teammate-message>\nPlease check this report.';
  assert.equal(read(row(mixed))?.role, 'person');
  assert.equal(read(row(mixed))?.text, 'Please check this report.');
});

test('true metadata proves a note; false metadata still checks automatic text', () => {
  for (const flag of ['isMeta', 'isCompactSummary', 'isVisibleInTranscriptOnly']) {
    assert.equal(read(row('Earlier work in arbitrary words', { [flag]: true }))?.role, 'note', flag);
    assert.equal(read(row('Tool loaded.', { [flag]: false }))?.role, 'note', flag);
    assert.equal(read(row('Summary', { message: { role: 'user', content: 'Summary', [flag]: true } }))?.role, 'note', flag);
    const codex = { type: 'response_item', timestamp: at, [flag]: true, payload: { role: 'user', content: [{ type: 'input_text', text: 'Earlier work' }] } };
    assert.equal(acceptRow(codex, 'codex', 'codex:example', readerState())?.role, 'note', flag);
  }
});

test('timestamps follow every source row, including hidden rows and numeric zero', () => {
  const state = readerState();
  const next = '2026-01-01T12:01:00.000Z';
  acceptRow(row('First'), 'claude', 'example', state);
  assert.equal(acceptRow(row('Base directory for this skill: /skills/example', { timestamp: undefined }), 'claude', 'example', state)?.at, at);
  acceptRow({ type: 'system', timestamp: next }, 'claude', 'example', state);
  assert.equal(acceptRow(row('Next', { timestamp: undefined }), 'claude', 'example', state)?.at, next);
  assert.equal(acceptRow(row('Epoch', { timestamp: 0 }), 'claude', 'example', state)?.at, '1970-01-01T00:00:00.000Z');
});

async function indexed(backend, run) {
  const root = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, 'history-rows-'));
  const cwd = join(home, 'development/harbor');
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), TRANTOR_DEV_ROOT: join(home, 'development') };
  const history = openHistory('harbor', { env, backend });
  const transcript = (id, rows) => lines(join(home, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl'), rows.map(r => ({ ...r, cwd, sessionId: id })));
  try { await run({ history, transcript, home, cwd, env }); }
  finally { history.close(); rmSync(home, { recursive: true, force: true }); }
}

for (const backend of [undefined, 'scan']) {
  test(`wrapped user words become titles and search hits (${backend || 'sqlite'})`, async () => indexed(backend, async ({ history, transcript }) => {
    transcript('wrapped', [row(midTurn + 'Find the amber lighthouse' + '\n\n' + closing)]);
    await history.update();
    assert.equal(history.list().chats[0].title, 'Find the amber lighthouse');
    assert.equal(history.search({ query: '"amber lighthouse"' }).hits[0].role, 'person');
    assert.equal(history.search({ query: '"within the running turn"' }).total, 0);
  }));
  test(`titles prefer the person, then a substantive agent reply (${backend || 'sqlite'})`, async () => indexed(backend, async ({ history, transcript }) => {
    transcript('person', [...automatic.map(text => row(text)), row('No new relay messages were waiting.', { message: { role: 'assistant', content: 'No new relay messages were waiting.' } }), row('Find the amber lighthouse')]);
    transcript('agent', [row(kickoff), row('', { message: { role: 'assistant', content: 'No new relay messages were waiting.' } }), row('', { message: { role: 'assistant', content: 'The lighthouse is ready.' } })]);
    transcript('empty', [row(kickoff), row('', { message: { role: 'assistant', content: 'No new relay messages were waiting.' } })]);
    transcript('inbox', [row('', { isMeta: false, message: { role: 'assistant', content: 'No new relay messages were waiting.' } })]);
    await history.update();
    const titles = Object.fromEntries(history.list().chats.map(c => [c.chat, c.title]));
    assert.equal(titles['claude:person'], 'Find the amber lighthouse');
    assert.equal(titles['claude:agent'], 'The lighthouse is ready.');
    assert.equal(titles['claude:empty'], 'Untitled chat');
    assert.equal(titles['claude:inbox'], 'Untitled chat');
    assert.equal(history.search({ query: 'lighthouse' }).hits.find(h => h.chat === 'claude:person')?.role, 'person');
  }));

  test(`Kimi path-scoped wire messages are searchable (${backend || 'sqlite'})`, async () => indexed(backend, async ({ history, home, cwd }) => {
    for (const [id, folder] of [['own', cwd], ['other', cwd + '-two']]) {
      const base = join(home, '.kimi-code/sessions', id);
      json(join(base, 'state.json'), { id, cwd: folder });
      const rows = [{ type: 'context.append_message', time: Date.parse(at), message: { role: 'user', content: [{ type: 'text', text: 'Find the amber lighthouse' }] } },
        { type: 'context.append_loop_event', time: Date.parse(at), event: { type: 'content.part', part: { type: 'text', text: 'The amber lighthouse is ready.' } } }];
      lines(join(base, 'agents/main/wire.jsonl'), rows);
      lines(join(base, 'agents/helper/wire.jsonl'), rows);
    }
    await history.update();
    assert.equal(history.list().total, 1);
    assert.equal(history.list().chats[0].turns, 2);
    assert.equal(history.search({ query: '"amber lighthouse"' }).total, 2);
  }));

  test(`timestamps persist after an invisible trailing row and index reopen (${backend || 'sqlite'})`, async () => indexed(backend, async ({ history, transcript, env }) => {
    const next = '2026-01-01T12:02:00.000Z';
    const file = transcript('clock', [row('First'), { type: 'system', timestamp: next }]);
    await history.update();
    appendFileSync(file, JSON.stringify(row('Base directory for this skill: /skills/example', { timestamp: undefined })) + '\n');
    const reopened = openHistory('harbor', { env, backend });
    let turns;
    try { await reopened.update(); turns = reopened.show({ chat: 'claude:clock' }).turns; }
    finally { reopened.close(); }
    assert.equal(turns[1].at, next);
    assert.equal(turns[1].role, 'note');
    assert.deepEqual(turns.map(t => t.turn), [1, 2]);
  }));

  test(`new filters rebuild an unchanged old index (${backend || 'sqlite'})`, async () => indexed(backend, async ({ history, transcript }) => {
    transcript('old', [row(kickoff), row('Find the amber lighthouse')]);
    await history.update();
    const chat = history.store.get('chat', 'claude:old');
    history.store.write({ entries: [['meta', 'format', 3], ['chat', 'claude:old', { ...chat, title: kickoff, personTitle: true }]],
      turns: [{ chat: 'claude:old', turn: 1, role: 'person', at, text: kickoff, normalized: ' takeover ' }] });
    await history.update();
    assert.equal(history.list().chats[0].title, 'Find the amber lighthouse');
    assert.equal(history.show({ chat: 'claude:old' }).turns[0].role, 'note');
    assert.equal(history.search({ query: 'takeover' }).total, 0);
  }));
}
