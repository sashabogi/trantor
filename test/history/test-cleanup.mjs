import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { acceptRow, readerState } from '../../lib/history/readers.mjs';
import { openHistory } from '../../lib/history/index.mjs';
import { sqlite, quote } from '../../lib/history/sqlite.mjs';
import { at, lines } from './fixtures.mjs';

const notice = '<system-reminder>\n[SYSTEM NOTIFICATION - NOT USER INPUT]\nRead the project board.\n</system-reminder>';
const closing = 'This is how Claude Code surfaces messages the user sends mid-turn — within the running turn, often alongside the next tool result, rather than as a separate conversation turn. Address the message above as you continue this turn.';
const prefix = 'The user sent a new message while you were working:\n';
const row = (text, extra = {}) => ({ type: 'user', timestamp: at, isMeta: false, message: { role: 'user', content: text }, ...extra });
const read = (text, extra) => acceptRow(row(text, extra), 'claude', 'claude:example', readerState());

test('false metadata does not make machine notices human', () => {
  assert.equal(read(notice).role, 'note');
  assert.equal(read('Tool loaded.').role, 'note');
  const kimi = { type: 'context.append_message', time: Date.parse(at), message: { role: 'user', content: '<hook_result hook_event="UserPromptSubmit">A hook result</hook_result>' } };
  assert.equal(acceptRow(kimi, 'kimi', 'kimi:example', readerState()).role, 'note');
  assert.equal(read('Human-looking text', { isCompactSummary: true }).role, 'note');
  assert.equal(read('', { message: { role: 'user', content: 'Human-looking text', isMeta: true } }).role, 'note');
});

test('complete machine blocks are removed anywhere while human remainder survives', () => {
  for (const tag of ['system-reminder', 'hook_result', 'recommended_plugins', 'turn_aborted', 'environment_context',
    'task-notification', 'teammate-message', 'agent-message', 'cross-session-message', 'command-name', 'command-message',
    'command-args', 'local-command-stdout', 'local-command-caveat']) {
    const block = `<${tag} source="example">Machine words\nMore words</${tag}>`;
    assert.equal(read(block).role, 'note', tag);
    assert.equal(read(block + '\ncontinue').text, 'continue', tag);
    assert.equal(read('Before\n' + block + '\nAfter').text.replace(/\s+/g, ' '), 'Before After', tag);
    assert.equal(read(block + '\nYou were just woken via Trantor. Read your card.').role, 'note', tag);
    assert.equal(read(`Explain <${tag}> without a closing tag.`).text, `Explain <${tag}> without a closing tag.`, tag);
    assert.equal(read(`<${tag}> is a tag I want documented.`).role, 'person', tag);
  }
  assert.equal(read('<system-reminder>outer' + notice + 'tail</system-reminder>\ncontinue').text, 'continue');
  const wrapped = 'Another Claude session sent a message while you were working:\n<teammate-message>Ready</teammate-message>\nThis came from another Claude session.\n[Request interrupted by user]\ncontinue';
  assert.equal(read(wrapped).text, 'continue');
});

test('startup instruction blocks leave the human request after them', () => {
  const startup = '# AGENTS.md instructions\n<INSTRUCTIONS>\nRules\n</INSTRUCTIONS>\n<environment_context>Folder</environment_context>';
  assert.equal(read(startup).role, 'note');
  assert.equal(read(startup + '\nPlease review the interface.').text, 'Please review the interface.');
  assert.equal(read('# AGENTS.md instructions\nPlease update these instructions.').text, '# AGENTS.md instructions\nPlease update these instructions.');
});

test('mid-turn cleanup handles closing-only and image-first rows', () => {
  assert.equal(read('check\n\n' + closing).text, 'check');
  assert.equal(read(prefix + '[Image #5]\nCheck the toolbar.\n\n' + closing).text, '[Image #5]\nCheck the toolbar.');
  assert.equal(read('[Image #5]\n' + prefix + 'Check the toolbar.\n\n' + closing).text, '[Image #5]\nCheck the toolbar.');
  assert.equal(read(prefix + 'Keep all this\nAn unfamiliar closing sentence.').text, 'Keep all this\nAn unfamiliar closing sentence.');
  assert.equal(read('check\n\n' + closing + '\n\n[Request interrupted by user]\n\ncontinue').text.replace(/\s+/g, ' '), 'check continue');
});

test('pasted transport tags disappear anywhere, including unclosed pastes', () => {
  for (const text of ['<pasted_content id="59cd">I need you to look at the toolbar.',
    '<pasted_content id="59cd">I need you to look at the toolbar.</pasted_content>']) {
    assert.equal(read(text).text, 'I need you to look at the toolbar.');
    assert.equal(read('[Image #1] ' + text).text, '[Image #1] I need you to look at the toolbar.');
  }
  assert.equal(read('Before <pasted_content id="a">inside</pasted_content> after').text, 'Before inside after');
  assert.equal(read('<pasted_content id="a">' + notice).role, 'note');
});

const inboxReplies = ['No new messages in `relay_inbox`.', 'No direct contract is waiting in `relay_inbox`.',
  "I'll check direct bus messages now...", 'No contract waiting for `kimi:harbor`...',
  'I checked the inbox and found no messages.', 'The crew-ready broadcast has been sent.', 'Codex reporting — ready for a contract.'];
const attachments = ['[Image #1]', '/var/folders/example/Capture 2026-01-01 12.30.00.png',
  "'/Users/alice/Screenshot 2026-01-01 at 12.30.00.png'", '"/tmp/Capture with spaces.png"', '/tmp/result.json',
  '/Users/alice/CleanShot 2026-01-01 at 7.24.42\u202fPM.jpg', '/Users/alice/CleanShot 2026-01-01 at 7.24.42 PM.jpg'];

async function fixture(backend, run) {
  const root = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, 'history-cleanup-'));
  const cwd = join(home, 'development/harbor');
  mkdirSync(cwd, { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, '.agent-bus'), TRANTOR_DEV_ROOT: join(home, 'development') };
  const history = openHistory('harbor', { env, backend });
  const transcript = (id, rows) => lines(join(home, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), id + '.jsonl'), rows.map(r => ({ ...r, cwd, sessionId: id })));
  try { await run(history, transcript, { home, cwd }); }
  finally { history.close(); rmSync(home, { recursive: true, force: true }); }
}

test('format rebuild re-reads old OpenCode messages before the last update', async () => fixture(undefined, async (h, transcript, { home, cwd }) => {
  const directory = join(home, '.local/share/opencode');
  mkdirSync(directory, { recursive: true });
  const db = sqlite(join(directory, 'opencode.db'));
  try {
    db.exec('CREATE TABLE session(id TEXT,directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);');
    db.exec(`INSERT INTO session VALUES('own',${quote(cwd)},NULL,1,2);`);
    for (const [id, time, text] of [['early', 1, notice + '\nPlease repair the toolbar.'], ['late', 2, 'check']]) {
      db.exec(`INSERT INTO message VALUES(${quote(id)},'own',${time},${time},'{"role":"user","isMeta":false}'); INSERT INTO part VALUES(${quote(id)},${quote(id)},${time},${time},${quote(JSON.stringify({ type: 'text', text }))});`);
    }
    await h.update();
    h.store.write({ entries: [['meta', 'format', 4]], turns: [{ chat: 'opencode:own', turn: 1, role: 'note', at, text: 'Agent or harness update', normalized: ' agent or harness update ' }] });
    await h.update();
    assert.equal(h.show({ chat: 'opencode:own' }).turns[0].text, 'Please repair the toolbar.');
    assert.equal(h.list().chats[0].title, 'Please repair the toolbar.');
    assert.equal(h.show({ chat: 'opencode:own' }).total, 2);
  } finally { db.close(); }
}));

for (const backend of [undefined, 'scan']) {
  test(`titles skip acknowledgements and attachments without changing turns (${backend || 'sqlite'})`, async () => fixture(backend, async (h, transcript) => {
    const early = ['go', 'yes', 'Done.', 'check', 'pickup', 'pickup is fine as it is', ...attachments];
    const file = transcript('title', early.map(text => row(text)));
    await h.update();
    assert.equal(h.list().chats[0].title, 'Untitled chat');
    appendFileSync(file, JSON.stringify(row('[Image #5] /tmp/Capture with spaces.png Fix the toolbar.')) + '\n');
    await h.update();
    assert.equal(h.list().chats[0].title, 'Fix the toolbar.');
    assert.deepEqual(h.show({ chat: 'claude:title' }).turns.slice(0, early.length).map(t => t.text), early);
    assert.equal(h.show({ chat: 'claude:title' }).turns.at(-1).text, '[Image #5] /tmp/Capture with spaces.png Fix the toolbar.');
  }));

  test(`agent fallback skips every inbox wording (${backend || 'sqlite'})`, async () => fixture(backend, async (h, transcript) => {
    const agent = text => row('', { message: { role: 'assistant', content: text } });
    transcript('empty', inboxReplies.map(agent));
    transcript('answer', [...inboxReplies.map(agent), agent('The toolbar is repaired.')]);
    transcript('human', [...inboxReplies.map(agent), agent('An earlier answer.'), row('<pasted_content id="a">I need you to look at the toolbar.')]);
    await h.update();
    const titles = Object.fromEntries(h.list().chats.map(c => [c.chat, c.title]));
    assert.equal(titles['claude:empty'], 'Untitled chat');
    assert.equal(titles['claude:answer'], 'The toolbar is repaired.');
    assert.equal(titles['claude:human'], 'I need you to look at the toolbar.');
    assert.equal(h.show({ chat: 'claude:empty' }).turns[0].text, inboxReplies[0]);
  }));

  test(`format 4 index re-reads source text lost in stored notes (${backend || 'sqlite'})`, async () => fixture(backend, async (h, transcript) => {
    transcript('old', [row(notice + '\nPlease repair the toolbar.')]);
    await h.update();
    h.store.write({ entries: [['meta', 'format', 4]], turns: [{ chat: 'claude:old', turn: 1, role: 'note', at, text: 'Agent or harness update', normalized: ' agent or harness update ' }] });
    await h.update();
    assert.equal(h.show({ chat: 'claude:old' }).turns[0].text, 'Please repair the toolbar.');
    assert.equal(h.search({ query: 'toolbar' }).total, 1);
  }));
}
