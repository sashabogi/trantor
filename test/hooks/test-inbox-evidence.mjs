#!/usr/bin/env node
// #18521: exact render receipts need native model output AFTER them, never mere file activity.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { ledgerPaths, recordRendered, renderedBefore, lastModelOutputAt } from '../../hooks/lib/inbox-ledger.mjs';
import '../drill-env.mjs';

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'inbox-evidence-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const since = Date.now() - 1000, at = since + 200, until = since + 900;
  const cwd = join(home, 'seat'); mkdirSync(cwd);
  const paths = ledgerPaths('codex-25:trantor', '', join(home, '.agent-bus'));
  recordRendered(paths, [{ id: 1 }, { id: 4 }], 'inbox', at);
  recordRendered(paths, [{ id: 7 }], 'stop', at + 500);
  return { home, cwd, since, at, until, paths };
}
const rows = (path, items) => writeFileSync(path, items.map(item => JSON.stringify(item)).join('\n') + '\n');

test('exact ids, strict ordering, old entries and partial writes', t => {
  const f = fixture(t);
  appendFileSync(f.paths.renderedFile, JSON.stringify({ upTo: 999, at: f.at }) + '\n' + '{partial');
  assert.deepEqual([...renderedBefore(f.paths, f.since, f.at + 1)], [1, 4]);
  assert.deepEqual([...renderedBefore(f.paths, f.since, f.at)], []);
  assert.deepEqual([...renderedBefore(f.paths, f.at + 1, f.until)], [7]);
  assert.deepEqual([...renderedBefore(f.paths, f.since, 0)], []);
});

test('Claude: final words and tool calls count; tool results, sidechains and late writes do not', t => {
  const f = fixture(t), transcriptDir = join(f.home, 'claude'); mkdirSync(transcriptDir);
  const file = join(transcriptDir, 'own.jsonl');
  const row = (type, at, extra = {}) => ({ type, timestamp: new Date(at).toISOString(), ...extra });
  rows(file, [row('assistant', f.at + 10, { message: { role: 'assistant', content: [{ type: 'text', text: 'Read it.' }] } }),
    row('user', f.until, { message: { role: 'user', content: [{ type: 'tool_result', content: 'late' }] } }),
    row('assistant', f.until, { isSidechain: true, message: { role: 'assistant', content: [{ type: 'text', text: 'worker' }] } })]);
  const output = lastModelOutputAt({ ...f, driver: 'claude', transcriptDir, sid: 'own' });
  assert.equal(output, f.at + 10);
  assert.deepEqual([...renderedBefore(f.paths, f.since, output)], [1, 4]);
  assert.equal(lastModelOutputAt({ ...f, driver: 'claude', transcriptDir, sid: 'other' }), 0);
  appendFileSync(file, JSON.stringify(row('assistant', f.at + 20, { message: { role: 'assistant', content: [{ type: 'tool_use', id: 'call' }] } })) + '\n');
  assert.equal(lastModelOutputAt({ ...f, driver: 'claude', transcriptDir, sid: 'own' }), f.at + 20);
});

test('Codex: only the seat rollout model records, not later results or token counts', t => {
  const f = fixture(t), day = new Date(f.until);
  const dir = join(f.home, '.codex', 'sessions', String(day.getFullYear()), String(day.getMonth()+1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  mkdirSync(dir, { recursive: true });
  const row = (type, at, payload) => ({ timestamp: new Date(at).toISOString(), type, payload });
  rows(join(dir, 'rollout-own.jsonl'), [row('session_meta', f.since, { cwd: f.cwd }),
    row('response_item', f.at + 10, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Read.' }] }),
    row('response_item', f.until, { type: 'function_call_output', output: 'late' }),
    row('event_msg', f.until, { type: 'token_count' })]);
  rows(join(dir, 'rollout-sibling.jsonl'), [row('session_meta', f.since, { cwd: '/other-seat' }),
    row('response_item', f.until, { type: 'message', role: 'assistant' })]);
  assert.equal(lastModelOutputAt({ ...f, driver: 'codex' }), f.at + 10);
});

test('Kimi: main model content/tool calls count, tool results and turn end do not', t => {
  const f = fixture(t);
  const wd = `wd_seat_${createHash('sha256').update(f.cwd).digest('hex').slice(0,12)}`;
  const dir = join(f.home, '.kimi-code', 'sessions', wd, 'own', 'agents', 'main'); mkdirSync(dir, { recursive: true });
  const row = (type, at, event, agentId = 'main') => ({ type, time: at, agentId, event });
  rows(join(dir, 'wire.jsonl'), [row('context.append_loop_event', f.at + 10, { type: 'content.part', part: { type: 'text', text: 'Read.' } }),
    row('context.append_loop_event', f.until, { type: 'tool.result' }), row('turn.ended', f.until),
    row('context.append_loop_event', f.until, { type: 'tool.call' }, 'worker')]);
  assert.equal(lastModelOutputAt({ ...f, driver: 'kimi', sid: 'own' }), f.at + 10);
  assert.equal(lastModelOutputAt({ ...f, driver: 'kimi', sid: 'other' }), 0);
  // current Kimi files carry no agentId, the folder already names the main agent
  rows(join(dir, 'wire.jsonl'), [{ type: 'context.append_loop_event', time: f.at + 20, event: { type: 'content.part', part: { type: 'text', text: 'Read.' } } }]);
  assert.equal(lastModelOutputAt({ ...f, driver: 'kimi', sid: 'own' }), f.at + 20);
});

test('OpenCode: assistant creation in the exact session, not completion or user records', t => {
  const f = fixture(t), path = join(f.home, 'oc.db'), db = new DatabaseSync(path);
  db.exec('CREATE TABLE message(id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part(message_id TEXT, data TEXT)');
  const put = db.prepare('INSERT INTO message VALUES(?,?,?,?)');
  put.run('a', 'ses_own', f.at + 10, JSON.stringify({ role: 'assistant', time: { completed: f.until } }));
  put.run('u', 'ses_own', f.until, JSON.stringify({ role: 'user' }));
  put.run('o', 'ses_other', f.until, JSON.stringify({ role: 'assistant' }));
  put.run('empty', 'ses_own', f.until, JSON.stringify({ role: 'assistant' }));
  db.prepare('INSERT INTO part VALUES(?,?)').run('a', JSON.stringify({ type: 'text', text: 'Read.' }));
  db.close();
  assert.equal(lastModelOutputAt({ ...f, driver: 'opencode', sid: 'ses_own', db: path }), f.at + 10);
  assert.equal(lastModelOutputAt({ ...f, driver: 'opencode', sid: 'ses_missing', db: path }), 0);
});
