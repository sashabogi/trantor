import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { historyTitle } from '../../lib/history/text.mjs';
import { openHistory } from '../../lib/history/index.mjs';
import { createPhoneHistoryRuntime } from '../../hub/routes/phone-history.mjs';
import { lines, json, at } from './fixtures.mjs';
const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const kickoff = 'You have just taken over via handoff. Recap now per your instructions.';
const row = text => ({ type: 'response_item', timestamp: at, payload: { role: 'user', content: text } });
async function fixture(options, run) {
  const home = mkdtempSync(join(root, '.agent-bus-out/own-history-'));
  const main = join(home, 'development/harbor'), bus = join(home, 'bus');
  const seat = join(bus, 'worktrees/harbor/codex-21');
  for (const path of [main, seat]) mkdirSync(path, { recursive: true });
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, TRANTOR_DEV_ROOT: join(home, 'development') };
  const history = openHistory('harbor', { env, ...options });
  const write = (id, texts, cwd = main, source) => lines(join(home, '.codex/sessions', id + '.jsonl'), [
    { type: 'session_meta', payload: { id, cwd, source } }, ...texts.map(row),
  ]);
  try { await run({ history, write, seat, bus, env }); }
  finally { history.close(); rmSync(home, { recursive: true, force: true }); }
}
for (const options of [{}, { fts: false }, { backend: 'scan' }]) {
  const backend = JSON.stringify(options);
  test(`own list pages and search filter before limits and counts ${backend}`, () => fixture(options, async ({ history, write, seat }) => {
    // Equal timestamps exercise the chat-ID tie breaker with three crew chats between each own chat.
    for (let i = 0; i < 61; i++) {
      const prefix = String(i).padStart(3, '0');
      for (let j = 0; j < 3; j++) write(prefix + '-crew-' + j, ['Amber bridge amber bridge'], seat);
      write(prefix + '-own', ['Amber bridge']);
    }
    write('helper', ['Amber bridge'], undefined, { subagent: 'thread_spawn' });
    await history.update();
    const first = history.list({ excludeSeats: true, limit: 50 });
    assert.equal(first.total, 61);
    assert.equal(first.chats.length, 50);
    assert.ok(first.chats.every(c => !c.seat && c.chat.endsWith('-own')));
    const last = history.list({ excludeSeats: true, before: first.next, limit: 50 });
    assert.equal(last.total, 61);
    assert.equal(last.chats.length, 11);
    assert.equal(last.next, null);
    assert.equal(new Set([...first.chats, ...last.chats].map(c => c.chat)).size, 61);
    for (const excludeSeats of [false, undefined]) assert.equal(history.list({ excludeSeats }).total, 244);
    const result = history.search({ query: 'amber', excludeSeats: true, limit: 50 });
    assert.equal(result.total, 61);
    assert.equal(result.chats, 61);
    assert.equal(result.hits.length, 50);
    assert.ok(result.hits.every(h => !h.seat && h.chat.endsWith('-own')));
    assert.equal(history.search({ query: 'amber' }).total, 244);
  }));
  test(`automatic titles prefer real words, then the claimed handoff task; migrate and append ${backend}`, () => fixture(options, async ({ history, write, bus }) => {
    const automatic = [kickoff, 'You were just woken via Trantor. Read your inbox.', 'MECHANICAL DUTY NUDGE REQUIREMENT: check the queue.', '<cross-session-message>Check the queue</cross-session-message>', 'Continue'];
    for (let i = 0; i < automatic.length; i++) write('real-' + i, [automatic[i], 'Choose the amber bridge']);
    const fallback = write('fallback', [kickoff]);
    const missing = write('missing', [kickoff, 'Choose a copper lantern']);
    write('structured', [kickoff, '<trantor-handoff id="one">## TASK\nWrong envelope title</trantor-handoff>']);
    json(join(bus, 'handoffs/one.json'), { projectName: 'harbor', session_id: 'predecessor', claim: { agent: 'codex', session_id: 'fallback' }, summary: '## TASK\nRepair the violet bridge.\n\n## STATE\nChecking cables.' });
    json(join(bus, 'handoffs/two.json'), { projectName: 'harbor', claim: { agent: 'codex', session_id: 'structured' }, state: { task: 'Paint the silver lighthouse' }, summary: '## TASK\nAn outdated task' });
    json(join(bus, 'handoffs/other.json'), { projectName: 'other', claim: { agent: 'codex', session_id: 'fallback' }, state: { task: 'Wrong project task' } });
    await history.update();
    const chat = id => history.list().chats.find(c => c.chat === 'codex:' + id);
    for (let i = 0; i < automatic.length; i++) assert.equal(chat('real-' + i).title, 'Choose the amber bridge');
    assert.equal(chat('fallback').title, 'Repair the violet bridge.');
    assert.equal(chat('structured').title, 'Paint the silver lighthouse');
    const old = history.store.entries('chat').map(([id, value]) => ['chat', id, { ...value, title: kickoff, personTitle: true }]);
    history.store.write({ entries: [...old, ['meta', 'titles', 1]] });
    rmSync(missing);
    await history.update();
    assert.equal(chat('fallback').title, 'Repair the violet bridge.');
    assert.equal(chat('real-0').title, 'Choose the amber bridge');
    assert.equal(chat('missing').title, 'Choose a copper lantern');
    assert.equal((await history.update()).of, 0);
    appendFileSync(fallback, JSON.stringify(row('Add a path by the river')) + '\n');
    await history.update();
    assert.equal(chat('fallback').title, 'Add a path by the river');
    assert.equal(history.show({ chat: 'codex:fallback' }).total, 2);
  }));
}
test('CLI accepts the opt-in for list and search, leaving defaults inclusive', () => fixture({}, async ({ history, write, seat, env }) => {
  write('own', ['Amber bridge']); write('crew', ['Amber bridge'], seat);
  await history.update();
  for (const op of ['list', 'search']) {
    const args = [join(root, 'bin/cli.mjs'), 'history', op, '--project', 'harbor', '--json', ...(op === 'search' ? ['--query', 'amber'] : [])];
    const run = extra => spawnSync(process.execPath, [...args, ...extra], { cwd: root, env, encoding: 'utf8', timeout: 15000 });
    const filtered = run(['--exclude-seats']);
    assert.equal(filtered.status, 0, filtered.stderr);
    assert.equal(JSON.parse(filtered.stdout).total, 1);
    assert.equal(JSON.parse(run([]).stdout).total, 2);
  }
}));

test('hub carries optional excludeSeats through claims; absent and false preserve the contract', async () => {
  const runtime = createPhoneHistoryRuntime({ state: { chatHosts: { harbor: { host: 'mac' } } }, pushEventToStreams() {} });
  const call = async (path, body, mac = false) => {
    let response;
    await runtime.route({ req: { method: 'POST' }, res: { setHeader() {} }, q: {}, P: path,
      auth: { pubkey: mac ? 'mac-key' : 'phone-key', identity: { name: mac ? 'mac' : 'phone' } },
      ctx: { body: async () => body, json: (_res, status, data) => { response = { status, data }; }, canon: p => p, scopeAllows: () => true } });
    return response;
  };
  for (const op of ['list', 'search']) for (const excludeSeats of [true, false, undefined]) {
    const question = { project: 'harbor', op, query: 'amber' };
    if (excludeSeats !== undefined) question.excludeSeats = excludeSeats;
    const asked = await call('/phone/history', question);
    assert.equal(asked.status, 200);
    const claim = await call('/phone/history/claim', { id: asked.data.id }, true);
    assert.equal(claim.data.request.excludeSeats, excludeSeats);
    await call('/phone/history/answer', { id: asked.data.id, status: 'no-answer' }, true);
  }
  assert.equal((await call('/phone/history', { project: 'harbor', op: 'list', excludeSeats: 'true' })).status, 400);
});

const automaticTitles = [
  ['person', `${kickoff} ${kickoff}`],
  ['person', 'pickup from where you left off'],
  ['person', 'pickup from the previous session'],
  ['person', 'Reply with exactly: ok'],
  ['agent', "I'll run `trantor claim`."],
  ['agent', 'I will run trantor claim first.'],
  ['agent', 'I’ll read the handoff.'],
  ['agent', 'Let me read the handoff first.'],
  ['agent', "I'll run `trantor claim` and read the handoff."],
];
for (const [role, text] of automaticTitles) {
  test(`automatic title is skipped: ${text}`, () => {
    assert.equal(historyTitle({ role, text }), '');
  });
}
test('takeover stripping retains appended human words and substantive claim discussion', () => {
  assert.equal(historyTitle({ role: 'person', text: `${kickoff} ${kickoff} ${kickoff} Paint the amber gate` }), 'Paint the amber gate');
  for (const text of ["I'll read the handoff and repair the amber gate.", 'The trantor claim command failed because the handoff expired.']) {
    assert.equal(historyTitle({ role: 'agent', text }), text);
  }
  assert.equal(historyTitle({ role: 'person', text: 'Reply with exactly: ok when the amber gate opens' }), 'Reply with exactly: ok when the amber gate opens');
});
for (const options of [{}, { backend: 'scan' }]) {
  test(`repeated takeover and automatic turns yield to the next person, including migration ${JSON.stringify(options)}`, () => fixture(options, async ({ history, write }) => {
    const repeated = `${kickoff} ${kickoff}`;
    const path = write('repeated', [repeated, repeated]);
    for (const [role, text] of automaticTitles.slice(1)) {
      appendFileSync(path, JSON.stringify({ ...row(text), payload: { role: role === 'person' ? 'user' : 'assistant', content: text } }) + '\n');
    }
    await history.update();
    assert.equal(history.list().chats[0].title, 'Untitled chat');
    appendFileSync(path, JSON.stringify(row('Paint the amber gate')) + '\n');
    await history.update();
    assert.equal(history.list().chats[0].title, 'Paint the amber gate');
    const old = history.store.get('chat', 'codex:repeated');
    history.store.write({ entries: [['chat', 'codex:repeated', { ...old, title: kickoff, personTitle: true }], ['meta', 'titles', 1]] });
    rmSync(path);
    await history.update();
    assert.equal(history.list().chats[0].title, 'Paint the amber gate');
    assert.equal(history.store.get('meta', 'titles'), 2);
  }));
}
