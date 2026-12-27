import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { freePort } from '../lib/test-hub.mjs';
import { hubTicks, TICKS_PRELOAD } from '../lib/hub-ticks.mjs';
import { ended, eventually } from '../lib/waits.mjs';
import { drillEnv } from '../drill-env.mjs';
import { generate, signRequest } from '../../lib/identity.mjs';
import { openHistory } from '../../lib/history/index.mjs';
import { json, lines, at } from '../history/fixtures.mjs';

const root = resolve(import.meta.dirname, '../..');
mkdirSync(join(root, '.agent-bus-out'), { recursive: true });
const dir = mkdtempSync(join(root, '.agent-bus-out/phone-history-'));
const fixtureHome = mkdtempSync(join(root, '.agent-bus-out/phone-history-mac-'));
const port = await freePort(), publicPort = await freePort();
const base = `http://127.0.0.1:${port}`, publicBase = `http://127.0.0.1:${publicPort}`;
let logs = '', proc, clock, passed = 0;
const streams = [];
function check(value, message) { assert.ok(value, message); console.log(`ok ${++passed} - ${message}`); }
async function boot() {
  proc = spawn(process.execPath, ['--import', TICKS_PRELOAD, join(root, 'hub.mjs')], {
    cwd: root, env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: join(dir, 'bus'), RELAY_DATA_DIR: dir, RELAY_PORT: String(port),
      RELAY_PUBLIC_PORT: String(publicPort), RELAY_AUTH: 'enforce', RELAY_ENROLL: 'invite',
      RELAY_BOOTSTRAP_TOKEN: 'history-test', RELAY_STORE: 'json', TRANTOR_NO_UPDATE_CHECK: '1' },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  clock = hubTicks(proc);
  proc.stdout.on('data', data => { logs += data; });
  proc.stderr.on('data', data => { logs += data; });
  await eventually(async () => proc.exitCode !== null || proc.signalCode !== null
    || (await fetch(publicBase + '/health')).ok, 'the isolated history hub to listen');
  assert.equal(proc.exitCode, null, logs);
  assert.equal(proc.signalCode, null, logs);
}
async function stop() {
  for (const stream of streams.splice(0)) { stream.abort.abort(); await stream.read; }
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill('SIGTERM');
  const timer = setTimeout(() => proc.kill('SIGKILL'), 5000);
  await ended(proc);
  clearTimeout(timer);
}
process.on('exit', () => { if (proc?.exitCode === null && proc?.signalCode === null) proc.kill('SIGKILL'); });
const realNow = Date.now;
function signed(key, method, path, body) {
  Date.now = () => realNow() + clock.ahead;
  try { return signRequest(key, { method, path, body }); } finally { Date.now = realNow; }
}
async function request(key, path, data, publicOnly = false) {
  const method = data === undefined ? 'GET' : 'POST', body = data === undefined ? undefined : JSON.stringify(data);
  const headers = { 'content-type': 'application/json' };
  if (key) Object.assign(headers, signed(key, method, path, body));
  const res = await fetch((publicOnly ? publicBase : base) + path, { method, body, headers });
  return { status: res.status, data: await res.json(), cache: res.headers.get('cache-control') };
}
async function openStream(key, name) {
  const path = `/stream?events=1&session=${name}`;
  const abort = new AbortController();
  const res = await fetch(base + path, { headers: signed(key, 'GET', path), signal: abort.signal });
  assert.equal(res.status, 200);
  const stream = { abort, text: '' };
  stream.read = (async () => {
    try { for await (const bytes of res.body) stream.text += Buffer.from(bytes).toString(); }
    catch (error) { if (!abort.signal.aborted) throw error; }
  })();
  streams.push(stream);
  await eventually(() => stream.text.includes(': connected'), 'the signed stream to connect');
  return stream;
}
const phonePath = id => `/phone/history?id=${id}`;
const progress = { indexing: false, done: 0, of: 0 };
const emptyList = { chats: [], total: 0, next: null, ...progress };
try {
  await boot();
  const owner = generate();
  assert.equal((await request(owner, '/enroll', { name: 'studio-mac', kind: 'human', token: 'history-test' })).status, 200);
  async function enroll(name, project, role) {
    const invitation = await request(owner, '/invite', { scopes: [{ project, role }] });
    assert.equal(invitation.status, 200);
    const key = generate();
    assert.equal((await request(key, '/enroll', { name, kind: 'human', token: invitation.data.token })).status, 200);
    return key;
  }
  const phone = await enroll('phone', 'alpha', 'approver');
  const sibling = await enroll('second-phone', 'alpha', 'approver');
  const other = await enroll('other-phone', 'beta', 'approver');
  const writer = await enroll('writer', 'alpha', 'write');
  const reader = await enroll('reader', 'alpha', 'read');
  const mac2 = await enroll('studio-second', 'alpha', 'owner');
  const wrongOwner = await enroll('other-owner', 'beta', 'owner');
  const publish = (key, project = 'alpha') => request(key, '/session/chat', { project, session: 'chat-session', total: 0, turns: [] });
  assert.equal((await publish(owner)).status, 200);
  const s1 = await openStream(owner, 'studio-mac'), s2 = await openStream(mac2, 'studio-second');
  const sp = await openStream(sibling, 'second-phone'), so = await openStream(other, 'other-phone');
  assert.equal((await publish(owner)).status, 200);
  await eventually(() => sp.text.includes('chat.updated') && s2.text.includes('chat.updated'), 'ordinary project stream updates');
  check(!so.text.includes('chat.updated'), 'ordinary events keep existing readable-project routing');
  const question = { project: 'alpha', op: 'search', query: 'private-question-18519-needle', limit: 50 };
  for (const key of [null, writer, reader, other]) {
    check((await request(key, '/phone/history', question, true)).status === (key ? 403 : 401), 'public asking refuses unsigned, insufficient or wrong-project rights');
  }
  for (const data of [{ op: 'list' }, { project: '*', op: 'list' }, { project: 'all', op: 'list' },
    { project: 'alpha', op: 'forget' }, { project: 'alpha', op: 'show' }, { ...question, query: '' },
    { ...question, query: 12 }, { ...question, limit: 51 }, { ...question, limit: 0 },
    { project: 'alpha', op: 'show', chat: 'c', around: 0 }, { ...question, query: 'x'.repeat(4097) }]) {
    check((await request(owner, '/phone/history', data)).status === 400, 'invalid history question refused');
  }
  check((await request(phone, '/phone/history', { ...question, _op: 'cached' })).status === 400, 'operation cache cannot retain history requests');
  const asked = await request(phone, '/phone/history', question, true);
  check(asked.status === 200 && Object.keys(asked.data).join() === 'id' && asked.cache === 'no-store', 'public signed question returns only ID without caching');
  const id = asked.data.id;
  await eventually(() => s1.text.includes(id), 'the addressed Mac to receive the history event');
  const event = s1.text.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6))).find(e => e.id === id);
  check(event.type === 'history.requested' && event.host === 'studio-mac' && !s1.text.includes(question.query), 'stream announces only destination and ID, never the question');
  check(!s2.text.includes(id) && !sp.text.includes(id) && !so.text.includes(id), 'second Mac and phone keys receive no history event');
  check((await request(phone, phonePath(id), undefined, true)).data.status === 'waiting', 'phone polls waiting over public address');
  for (const key of [sibling, other, owner]) check((await request(key, phonePath(id))).status === 404, 'only requesting key can read question');
  check((await request(null, phonePath(id), undefined, true)).status === 401, 'unsigned poll refused');
  check((await request(writer, phonePath(id))).status === 403, 'writer cannot poll approver history');
  check((await request(phone, phonePath('unknown'))).status === 404, 'unknown ID reveals no question');
  for (const key of [phone, writer, reader, mac2, wrongOwner]) {
    check((await request(key, '/phone/history/claim', { id, project: 'beta', host: 'studio-mac' })).status === 403, 'claim requires addressed signed Mac and stored project owner scope');
    check((await request(key, '/phone/history/answer', { id, answer: emptyList })).status === 403, 'answer requires addressed signed Mac and stored project owner scope');
  }
  check((await request(owner, '/phone/history/claim', { id }, true)).status === 404, 'public listener exposes phone routes only');
  check((await request(owner, '/phone/history/answer', { id, answer: emptyList }, true)).status === 404, 'public listener excludes Mac answer route');
  check((await request(owner, '/phone/history/answer', { id, answer: emptyList })).status === 409, 'answer before claim refused');
  check((await request(owner, '/phone/history/claim', { id, _op: 'claim-cache' })).status === 400, 'claim cannot leak through generic operation cache');
  const claim = await request(owner, '/phone/history/claim', { id });
  check(claim.status === 200 && claim.cache === 'no-store' && claim.data.request.query === question.query, 'addressed Mac claims full question');
  check((await request(owner, '/phone/history/claim', { id, renew: true })).status === 409, 'repeat claim and renewal refused');
  check((await request(owner, '/phone/history/answer', { id, status: 'done' })).status === 400, 'missing answer refused');
  check((await request(owner, '/phone/history/answer', { id, status: 'no-answer', answer: emptyList })).status === 400, 'ambiguous answer and no-answer refused');
  const hit = { chat: 'c', turn: 1, role: 'person', at: 'time', text: 'private-answer-18519-needle', title: 'Past chat', seat: 'codex-21' };
  const answer = { hits: [hit], total: 1, chats: 1, ...progress };
  for (const bad of [emptyList, { ...answer, hits: Array(51).fill(hit) }, { ...answer, hits: [{ ...hit, turn: 0 }] }, { ...answer, hits: [{ ...hit, role: 'user' }] }]) {
    check((await request(owner, '/phone/history/answer', { id, answer: bad })).status === 400, 'answer shape and hit bound enforced');
  }
  for (const seat of ['', 'x'.repeat(61), 'seat/name', 'seat.name', 21, null]) {
    check((await request(owner, '/phone/history/answer', { id, answer: { ...answer, hits: [{ ...hit, seat }] } })).status === 400, 'invalid search seat refused');
  }
  check((await request(owner, '/phone/history/answer', { id, answer: { ...answer, hits: [{ ...hit, text: 'ü'.repeat(140000) }] } })).status === 413, 'answer byte cap counts UTF-8 bytes');
  check((await request(owner, '/phone/history/answer', { id, answer })).status === 200, 'search answer accepted');
  const result = await request(phone, phonePath(id), undefined, true);
  check(result.data.status === 'done' && result.cache === 'no-store', 'public poll returns done without caching');
  assert.deepEqual(result.data.answer, answer);
  check((await request(sibling, phonePath(id))).status === 404, 'other key cannot read completed answer');
  check((await request(owner, '/phone/history/answer', { id, answer })).status === 409, 'repeat answer refused');
  check(!(await request(owner, '/events?project=alpha')).data.events.some(e => e.type === 'history.requested'), 'transient stream notice never enters event log');
  check(!(await request(owner, '/session/prompts?project=alpha')).data.prompts.some(p => p.text?.includes(question.query)), 'history bypasses durable crew prompt queue');
  const prompt = await request(phone, '/session/prompt', { project: 'alpha', text: 'Ordinary prompt' }, true);
  check(prompt.status === 200 && (await request(owner, '/session/prompt/claim', { id: prompt.data.id, host: 'studio-mac' })).status === 200, 'existing prompt queue still accepts and claims ordinary prompts');

  const ask = async (data = { project: 'alpha', op: 'list' }, key = phone) => {
    const response = await request(key, '/phone/history', data);
    assert.equal(response.status, 200, JSON.stringify(response.data));
    return response.data.id;
  };
  const fixtureCwd = join(fixtureHome, 'development', 'alpha');
  mkdirSync(fixtureCwd, { recursive: true });
  for (const name of ['handed', 'open', 'stopped', 'ended']) {
    const rows = [
      { type: 'user', sessionId: name, cwd: fixtureCwd, timestamp: at, message: { role: 'user', content: 'Find the violet bridge' } },
      { type: 'assistant', timestamp: at, message: { role: 'assistant', content: 'The violet bridge is ready.' } },
      { type: 'user', timestamp: at, message: { role: 'user', content: '<teammate-message teammate_id="helper">Violet bridge checked</teammate-message>' } },
    ];
    if (name === 'stopped') rows.push({ type: 'user', timestamp: at, message: { role: 'user', content: 'Check the violet bridge again' } });
    lines(join(fixtureHome, '.claude/projects', fixtureCwd.replace(/[^a-zA-Z0-9]/g, '-'), `${name}.jsonl`), rows);
  }
  const fixtureBus = join(fixtureHome, '.agent-bus');
  json(join(fixtureBus, 'handoffs/handed.json'), { projectName: 'alpha', session_id: 'handed' });
  json(join(fixtureBus, 'seat-state-fixture-alpha.json'), { project: 'alpha', sid: 'open', agent: 'claude', persona: 'fixture' });
  json(join(fixtureBus, 'turnstate-fixture-alpha.json'), { phase: 'working', since: Date.now() });
  const history = openHistory('alpha', { env: { ...drillEnv(), HOME: fixtureHome, AGENT_BUS_DIR: fixtureBus,
    TRANTOR_DEV_ROOT: join(fixtureHome, 'development') } });
  try {
    await history.update();
    assert.deepEqual(new Set(history.list().chats.map(chat => chat.ended)), new Set(['handed-over', 'open', 'stopped', 'ended']));
    assert.deepEqual(new Set(history.show({ chat: 'claude:ended' }).turns.map(turn => turn.role)), new Set(['person', 'agent', 'note']));
    for (const query of [{ op: 'list' }, { op: 'show', chat: 'claude:ended' }, { op: 'search', query: 'violet' }]) {
      const realId = await ask({ project: 'alpha', ...query, futureQuestionField: 'discard' });
      const claimed = await request(owner, '/phone/history/claim', { id: realId });
      assert.equal(claimed.status, 200);
      assert.ok(!('futureQuestionField' in claimed.data.request));
      const realAnswer = history[query.op](claimed.data.request);
      const items = query.op === 'list' ? 'chats' : query.op === 'show' ? 'turns' : 'hits';
      assert.ok(realAnswer[items].length > 0);
      const extended = { ...realAnswer, futureAnswerField: 'discard',
        [items]: realAnswer[items].map(item => ({ ...item, futureItemField: 'discard' })) };
      const accepted = await request(owner, '/phone/history/answer', { id: realId, answer: extended });
      check(accepted.status === 200, `real openHistory ${query.op} answer accepted, including unknown fields`);
      const polled = await request(phone, phonePath(realId), undefined, true);
      assert.equal(polled.data.status, 'done');
      assert.deepEqual(polled.data.answer, realAnswer);
      check(true, `real openHistory ${query.op} round trips unchanged with extra fields dropped`);
    }
  } finally { history.close(); }
  const show = await ask({ project: 'alpha', op: 'show', chat: 'c', around: 50 });
  check((await request(owner, '/phone/history/claim', { id: show })).data.request.limit === 100, 'show default requests 100 turns');
  const turns = Array.from({ length: 100 }, (_, i) => ({ turn: i + 1, role: 'agent', at: 'time', text: 'turn' }));
  for (const bad of [{ chat: 'c', total: 101, turns: [...turns, turns[0]], ...progress }, { chat: 'wrong', total: 100, turns, ...progress }]) {
    check((await request(owner, '/phone/history/answer', { id: show, answer: bad })).status === 400, 'show rejects over 100 turns and mismatched chat');
  }
  const showAnswer = { chat: 'c', total: 100, turns, ...progress };
  check((await request(owner, '/phone/history/answer', { id: show, answer: showAnswer })).status === 200, '100-turn answer accepted');
  assert.deepEqual((await request(phone, phonePath(show))).data.answer, showAnswer);
  const list = await ask();
  check((await request(owner, '/phone/history/claim', { id: list })).data.request.limit === 50, 'list default requests 50 chats');
  const chat = { chat: 'c', agent: 'codex', title: 'A chat', seat: 'codex-21', startedAt: '', endedAt: '', turns: 1, ended: 'ended' };
  check((await request(owner, '/phone/history/answer', { id: list, answer: { ...emptyList, chats: Array(51).fill(chat) } })).status === 400, 'list bounded to 50 chats');
  for (const ended of [true, 'unknown']) {
    check((await request(owner, '/phone/history/answer', { id: list, answer: { ...emptyList, chats: [{ ...chat, ended }] } })).status === 400, 'invalid lifecycle value refused');
  }
  for (const seat of ['', 'x'.repeat(61), 'seat/name', 'seat.name', 21, null]) {
    check((await request(owner, '/phone/history/answer', { id: list, answer: { ...emptyList, chats: [{ ...chat, seat }] } })).status === 400, 'invalid list seat refused');
  }
  const listAnswer = { ...emptyList, chats: [chat], total: 1, next: 'cursor' };
  check((await request(owner, '/phone/history/answer', { id: list, answer: listAnswer })).status === 200, 'list answer preserves chat metadata and cursor');
  assert.deepEqual((await request(phone, phonePath(list))).data.answer, listAnswer);
  const disabled = await ask();
  await request(owner, '/phone/history/claim', { id: disabled });
  const off = { enabled: false, message: 'History is off (history.enabled=false).' };
  check((await request(owner, '/phone/history/answer', { id: disabled, answer: off })).status === 200, 'history disabled result passes through');
  assert.deepEqual((await request(phone, phonePath(disabled))).data.answer, off);
  const failed = await ask();
  await request(owner, '/phone/history/claim', { id: failed });
  check((await request(owner, '/phone/history/answer', { id: failed, status: 'no-answer' })).status === 200
    && (await request(phone, phonePath(failed))).data.status === 'no-answer', 'Mac can report no answer without logged error text');

  await clock.tick('persist');
  const persisted = readFileSync(join(dir, 'bus.json'), 'utf8');
  const state = JSON.parse(persisted);
  check(state.chatHosts.alpha.host === 'studio-mac' && Object.keys(state.identities).length > 0, 'persistence check reads a populated hub database snapshot');
  const privateText = [question.query, hit.text, 'violet'];
  function scan(path) {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) scan(file);
      else {
        const content = readFileSync(file, 'utf8');
        assert.ok(!privateText.some(text => content.includes(text)), `private history in ${entry.name}`);
      }
    }
  }
  scan(dir);
  check(!persisted.includes(id) && !privateText.some(text => logs.includes(text)), 'question, answer and request ID absent from database, files and captured stdout/stderr');

  const unclaimed = await ask();
  await clock.later(15001);
  check((await request(phone, phonePath(unclaimed))).data.status === 'no-answer', '15 seconds without claim gives no-answer');
  check((await request(owner, '/phone/history/claim', { id: unclaimed })).status === 409, 'claim after deadline refused');
  check((await request(owner, '/phone/history/answer', { id: unclaimed, answer: emptyList })).status === 409, 'unclaimed late answer refused');
  const late = await ask();
  await request(owner, '/phone/history/claim', { id: late });
  await clock.later(15001);
  check((await request(phone, phonePath(late))).data.status === 'waiting', 'claimed work may finish beyond claim deadline');
  await clock.later(105000);
  check((await request(owner, '/phone/history/answer', { id: late, answer: emptyList })).status === 404, 'claimed answer after retention deadline refused');
  check((await request(phone, phonePath(id))).status === 404, 'completed question and answer expire');
  const noHost = await ask({ project: 'beta', op: 'list' }, other);
  await clock.later(15001);
  check((await request(other, phonePath(noHost))).data.status === 'no-answer', 'project without a saved Mac gives no-answer');

  assert.equal((await publish(mac2)).status, 200);
  const moved = await ask();
  await eventually(() => s2.text.includes(moved), 'newest project Mac to receive request');
  check((await request(owner, '/phone/history/claim', { id: moved })).status === 403, 'previous Mac cannot claim after project moves');
  check((await request(mac2, '/phone/history/claim', { id: moved })).status === 200, 'last Mac carrying project can claim');
  assert.equal((await publish(owner)).status, 200);
  check((await request(owner, '/phone/history/answer', { id: moved, answer: emptyList })).status === 403, 'new project destination cannot take an existing claim');
  check((await request(mac2, '/phone/history/answer', { id: moved, answer: emptyList })).status === 200, 'original addressed Mac completes its existing claim');
  await clock.later(120001);
  const keptClaim = await ask();
  assert.equal((await request(owner, '/phone/history/claim', { id: keptClaim })).status, 200);
  const keptUnclaimed = await ask({ project: 'alpha', op: 'show', chat: 'pending' });
  const otherKey = await ask(undefined, sibling);
  assert.equal((await request(owner, '/phone/history/claim', { id: otherKey })).status, 200);
  assert.equal((await request(owner, '/phone/history/answer', { id: otherKey, answer: emptyList })).status, 200);
  const typed = [];
  const searchAnswer = { hits: [], total: 0, chats: 0, ...progress };
  for (const query of ['v', 'vi', 'vio', 'viol', 'viole', 'violet', 'violet b', 'violet br', 'violet bri', 'violet brid', 'violet bridg', 'violet bridge']) {
    const typedId = await ask({ project: 'alpha', op: 'search', query });
    typed.push(typedId);
    assert.equal((await request(owner, '/phone/history/claim', { id: typedId })).status, 200);
    assert.equal((await request(owner, '/phone/history/answer', { id: typedId, answer: searchAnswer })).status, 200);
    assert.equal((await request(phone, phonePath(typedId))).data.status, 'done');
  }
  check(true, 'twelve completed searches while typing do not consume the waiting limit');
  for (const typedId of typed.slice(0, -6)) assert.equal((await request(phone, phonePath(typedId))).status, 404);
  for (const typedId of typed.slice(-6)) assert.equal((await request(phone, phonePath(typedId))).data.status, 'done');
  check(true, 'oldest finished answers evicted first, retaining eight rows including waiting ones');
  check((await request(phone, phonePath(keptClaim))).data.status === 'waiting'
    && (await request(phone, phonePath(keptUnclaimed))).data.status === 'waiting', 'retention eviction preserves both claimed and unclaimed waiting requests');
  check((await request(sibling, phonePath(otherKey))).data.status === 'done', "retention eviction never removes another key's completed answer");
  assert.equal((await request(owner, '/phone/history/answer', { id: keptClaim, answer: emptyList })).status, 200);
  check((await request(phone, phonePath(keptClaim))).data.status === 'done', 'preserved claim still accepts its answer');
  await clock.later(120001);
  const noAnswers = [];
  for (let i = 0; i < 8; i++) {
    const noAnswerId = await ask();
    noAnswers.push(noAnswerId);
    assert.equal((await request(owner, '/phone/history/claim', { id: noAnswerId })).status, 200);
    assert.equal((await request(owner, '/phone/history/answer', { id: noAnswerId, status: 'no-answer' })).status, 200);
  }
  const afterFailure = await ask();
  check((await request(phone, phonePath(noAnswers[0]))).status === 404
    && (await request(phone, phonePath(noAnswers[1]))).data.status === 'no-answer'
    && (await request(phone, phonePath(afterFailure))).data.status === 'waiting', 'no-answer rows release capacity and oldest is evicted');
  await clock.later(120001);
  const waiting = [];
  for (let i = 0; i < 8; i++) waiting.push(await ask());
  for (const waitingId of waiting.slice(0, 4)) assert.equal((await request(owner, '/phone/history/claim', { id: waitingId })).status, 200);
  check((await request(phone, '/phone/history', { project: 'alpha', op: 'list' })).status === 429, 'eight claimed and unclaimed waiting requests still enforce the per-key limit');
  assert.equal((await request(owner, '/phone/history/answer', { id: waiting[3], answer: emptyList })).status, 200);
  const slot = await ask();
  check((await request(phone, phonePath(waiting[3]))).status === 404
    && (await request(phone, phonePath(waiting[0]))).data.status === 'waiting'
    && (await request(phone, phonePath(slot))).data.status === 'waiting', 'finishing one request immediately releases a slot without dropping older waiting work');

  await clock.later(120001);
  const firstAtCapacity = await request(phone, '/phone/history', { project: 'alpha', op: 'list' });
  check(firstAtCapacity.status === 200, 'expired rows release per-key capacity');
  for (let i = 1; i < 8; i++) await ask();
  for (let i = 0; i < 15; i++) {
    const key = await enroll(`capacity-phone-${i}`, 'alpha', 'approver');
    for (let j = 0; j < 8; j++) await ask(undefined, key);
  }
  check((await request(sibling, '/phone/history', { project: 'alpha', op: 'list' })).status === 429, 'global retained question count bounded');
  assert.equal((await request(owner, '/phone/history/claim', { id: firstAtCapacity.data.id })).status, 200);
  assert.equal((await request(owner, '/phone/history/answer', { id: firstAtCapacity.data.id, answer: emptyList })).status, 200);
  const atCapacity = await ask();
  check((await request(phone, phonePath(firstAtCapacity.data.id))).status === 404
    && (await request(phone, phonePath(atCapacity))).data.status === 'waiting', 'oldest finished own answer can be evicted even when global capacity is full');
  await clock.tick('persist');
  scan(dir);
  check(!privateText.some(text => logs.includes(text)), 'refusals and expiry do not log private contents');
  const outstanding = await request(phone, '/phone/history', { project: 'alpha', op: 'list' });
  assert.equal(outstanding.status, 429);
  await clock.later(120001);
  const restartId = await ask();
  await stop();
  await boot();
  check((await request(phone, phonePath(restartId))).status === 404, 'restart retains identity but loses all history questions');
} finally {
  if (proc) await stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(fixtureHome, { recursive: true, force: true });
}
console.log(`${passed} passed, 0 failed`);
