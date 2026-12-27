import { createHash } from 'node:crypto';
import { sqlite, quote } from '../../lib/history/sqlite.mjs';
import { asString } from '../../lib/decode.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { openHistory } from '../../lib/history/index.mjs';
import { seatRules, leanRules, pickLessons } from '../../bin/crew-payload.mjs';
import { BUDGET_PREFIX } from '../../lib/crew-preamble.mjs';
import { lines, json, at } from './fixtures.mjs';
const root = resolve(import.meta.dirname, '../../.agent-bus-out');
mkdirSync(root, { recursive: true });
const rules = seatRules({ session: 'codex-21:harbor', turnDir: '/work/harbor', proj: 'harbor' });
const lessons = pickLessons([{ scope: 'global', text: 'Check the violet bridge.' }]).text.trim();
const budget = BUDGET_PREFIX + 'turn box: 20m; ceiling: 60m. Finish the card.';
const contract = 'NEW BUS MESSAGE for you:\n[studio-mac:harbor]: Hello! Contract for card #42. Repair the violet bridge';
const row = (text, role = 'user') => ({ type: 'response_item', timestamp: at, payload: { role, content: text } });
async function fixture(backend, run) {
  const home = mkdtempSync(join(root, 'seat-titles-')), bus = join(home, 'bus');
  const cwd = join(bus, 'worktrees/harbor/codex-21'), main = join(home, 'development/harbor');
  for (const path of [cwd, main]) mkdirSync(path, { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, TRANTOR_DEV_ROOT: join(home, 'development') };
  const write = (id, texts, folder = cwd) => lines(join(home, '.codex/sessions', id + '.jsonl'), [
    { type: 'session_meta', payload: { id, cwd: folder } }, ...texts.map(t => asString(t) !== null ? row(t) : t),
  ]);
  const history = openHistory('harbor', { env, backend });
  const chat = id => history.list({ limit: 1000 }).chats.find(c => c.chat === 'codex:' + id);
  try { await run({ history, write, chat, main, cwd, env }); }
  finally { history.close(); rmSync(home, { recursive: true, force: true }); }
}
for (const backend of [undefined, 'scan']) {
  test(`crew titles strip each preamble and their combination (${backend || 'sqlite'})`, () => fixture(backend, async ({ history, write, chat }) => {
    const preambles = [rules, lessons, budget, [rules, lessons, budget].join('\n\n'), leanRules({ session: 'codex-21:harbor', proj: 'harbor' })];
    preambles.forEach((text, i) => write('seat' + i, [text + '\n\n' + contract, 'Violet bridge details']));
    write('separate', [rules, lessons, budget, contract]);
    write('direct', [rules + '\n\nContract for card #42. Repair the violet bridge']);
    write('batch', [rules + '\n\nNEW BUS MESSAGES for you:\n[helper:harbor]: Hello!\n[studio-mac:harbor]: Contract for card #42. Repair the violet bridge']);
    write('empty', [rules, row('Ready to work.', 'assistant'), lessons, budget]);
    await history.update();
    for (const id of [...preambles.map((_, i) => 'seat' + i), 'separate', 'direct', 'batch']) {
      assert.equal(chat(id).title, '#42 Repair the violet bridge');
      assert.equal(chat(id).seat, 'codex-21');
    }
    assert.equal(chat('empty').title, 'codex-21, no task yet');
    assert.ok(history.search({ query: 'violet' }).hits.every(hit => hit.seat === 'codex-21'));
  }));
  test(`seat identity uses cwd first and only initial runner text as fallback (${backend || 'sqlite'})`, () => fixture(backend, async ({ history, write, chat, main }) => {
    write('fallback', [rules + '\n\n' + contract], main);
    write('priority', [rules.replace('codex-21:', 'claude-7:') + '\n\n' + contract]);
    write('ordinary', ['Rules: you are designing a bridge. Explain this phrase.', rules], main);
    write('later', ['Plan the violet bridge', rules + '\n\n' + contract], main);
    write('wrong-project', [rules.replace(':harbor ', ':other ')], main);
    const takeover = 'You have just taken over via handoff. Recap now per your instructions.';
    write('handoff', [takeover + '\n\nRepair the violet bridge'], main);
    await history.update();
    for (const id of ['fallback', 'priority']) assert.equal(chat(id).seat, 'codex-21');
    for (const id of ['ordinary', 'later', 'wrong-project', 'handoff']) assert.ok(!Object.hasOwn(chat(id), 'seat'));
    assert.equal(chat('ordinary').title, 'Rules: you are designing a bridge. Explain this phrase.');
    assert.equal(chat('later').title, 'Plan the violet bridge');
    assert.equal(chat('handoff').title, 'Repair the violet bridge');
  }));
  test(`old indexes migrate once and retain missing transcripts (${backend || 'sqlite'})`, () => fixture(backend, async ({ history, write, chat }) => {
    write('available', [rules + '\n\n' + contract, 'Violet bridge details']);
    const gone = write('gone', [rules + '\n\n' + contract, 'Violet bridge details']);
    await history.update();
    const entries = history.store.entries('chat').map(([id, value]) => {
      const { seat: _seat, contractTitle: _contractTitle, titleStarted: _titleStarted, project: _project, ...old } = value;
      return ['chat', id, { ...old, title: rules.slice(0, 160) }];
    });
    for (const [path, source] of history.store.entries('source')) {
      const { seat: _seat, project: _project, ...old } = source;
      entries.push(['source', path, { ...old, identity: { id: old.identity.id } }]);
    }
    history.store.write({ entries: [...entries, ['meta', 'format', 4], ['meta', 'titles', 0]] });
    rmSync(gone);
    assert.equal((await history.update()).indexing, false);
    assert.equal(chat('available').title, '#42 Repair the violet bridge');
    assert.equal(chat('gone').title, '#42 Repair the violet bridge');
    assert.equal(history.show({ chat: 'codex:gone' }).total, 2);
    assert.equal((await history.update()).of, 0);
    const incremental = write('incremental', [rules]);
    await history.update();
    assert.equal(chat('incremental').title, 'codex-21, no task yet');
    appendFileSync(incremental, JSON.stringify(row(contract)) + '\n');
    await history.update();
    assert.equal(chat('incremental').title, '#42 Repair the violet bridge');
    const secret = 'sk-' + 'a'.repeat(24);
    write('secret', ['Contract for card #43. Replace ' + secret]);
    write('comma', ['NEW BUS MESSAGE for you:\n[studio-mac:harbor]: Contract, card #45 (read it). Repair the green bridge']);
    write('colon', ['NEW BUS MESSAGE for you:\n[studio-mac:harbor]: Contract: card #46, repair the grey bridge']);
    write('context', ['NEW BUS MESSAGE for you:\n[studio-mac:harbor]: Contract for card #44. Base: origin/main at abc123. Commit on your seat branch.\n\nGOAL: Repair the amber bridge']);
    await history.update();
    assert.ok(!chat('secret').title.includes(secret));
    assert.equal(chat('context').title, '#44 Repair the amber bridge');
    assert.equal(chat('comma').title, '#45 Repair the green bridge');
    assert.equal(chat('colon').title, '#46 repair the grey bridge');
  }));
}

test('Claude, both Kimi stores and OpenCode retain the seat working folder', () => fixture(undefined, async ({ history, cwd, env }) => {
  const home = env.HOME, text = 'Contract for card #42. Repair the violet bridge';
  lines(join(home, '.claude/projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'), 'seat.jsonl'), [
    { cwd, sessionId: 'seat', timestamp: at, message: { role: 'user', content: text } },
  ]);
  const hash = createHash('md5').update(cwd).digest('hex');
  lines(join(home, '.kimi/sessions', hash, 'seat/context.jsonl'), [{ role: 'user', timestamp: at, content: text }]);
  const wire = join(home, '.kimi-code/sessions/wire');
  json(join(wire, 'state.json'), { id: 'wire', cwd });
  lines(join(wire, 'agents/main/wire.jsonl'), [{ type: 'context.append_message', message: { role: 'user', content: text } }]);
  const dbPath = join(home, '.local/share/opencode/opencode.db');
  mkdirSync(join(home, '.local/share/opencode'), { recursive: true });
  const db = sqlite(dbPath);
  try {
    db.exec('CREATE TABLE session(id TEXT, directory TEXT,parent_id TEXT,time_created INTEGER,time_updated INTEGER); CREATE TABLE message(id TEXT,session_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT); CREATE TABLE part(id TEXT,message_id TEXT,time_created INTEGER,time_updated INTEGER,data TEXT);');
    db.exec(`INSERT INTO session VALUES('seat',${quote(cwd)},NULL,1,1); INSERT INTO message VALUES('m','seat',1,1,'{"role":"user"}'); INSERT INTO part VALUES('p','m',1,1,${quote(JSON.stringify({ type: 'text', text }))});`);
  } finally { db.close(); }
  await history.update();
  assert.equal(history.list().total, 4);
  for (const chat of history.list().chats) {
    assert.equal(chat.seat, 'codex-21');
    assert.equal(chat.title, '#42 Repair the violet bridge');
  }
}));
