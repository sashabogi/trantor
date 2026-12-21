// #15489: Kimi's weekly limit reads exhausted (weekly) on the first failure, parks until the
// weekly window ends, and the balances row shows the spent weekly window instead of "100% left".
// Fixtures are shaped from a real weekly-limited seat (wire.jsonl and /usages answer).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdtempSync, mkdirSync, copyFileSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { kimiTurnError, kimiWorkdirWires } from '../../lib/turn-usage.mjs';
import { classifyFailure, verdictFor, quotaWindow, quotaEvidence } from '../../lib/classify-failure.mjs';
import { PARKING_REASONS, isBoundedPark, parseResetAt, quotaResetAt } from '../../lib/turn-policy.mjs';
import { fetchBalances, fmtBalance, kimiWeeklyWindow } from '../../lib/balances.mjs';

const FIXTURES = new URL('./fixtures/', import.meta.url);
const WEEKLY_WIRE = new URL('kimi-weekly-wire.jsonl', FIXTURES).pathname;
const GENERIC_WIRE = new URL('kimi-generic-failure-wire.jsonl', FIXTURES).pathname;
// #17509: the recorded answer is dated Dec 2026. Shift it relative to now so these assertions hold
// whenever the suite runs — once the fixture's reset had really passed, fmtReset said "soon" for a
// window that had already rolled over, and the suite went time-bombed instead of red.
const RAW_USAGES = JSON.parse(readFileSync(new URL('kimi-usages-weekly.json', FIXTURES), 'utf8'));
const SHIFT = Date.now() - Date.parse('2026-12-10T19:00:00Z');
const shift = (iso) => new Date(Date.parse(iso) + SHIFT).toISOString();
const USAGES = {
  ...RAW_USAGES,
  usage: { ...RAW_USAGES.usage, resetTime: shift(RAW_USAGES.usage.resetTime) },
  limits: RAW_USAGES.limits.map((l) => ({ ...l, detail: { ...l.detail, resetTime: shift(l.detail.resetTime) } })),
  usages: {
    limit_5h: { ...RAW_USAGES.usages.limit_5h, reset_time: shift(RAW_USAGES.usages.limit_5h.reset_time) },
    limit_7d: { ...RAW_USAGES.usages.limit_7d, reset_time: shift(RAW_USAGES.usages.limit_7d.reset_time) },
  },
};
const WEEKLY_RESET = shift(RAW_USAGES.usage.resetTime);
const BANNER = 'kimi version 2.7.2\nerror: failed to run prompt: Prompt turn ended with reason: failed\nSee log: /root/.kimi-code/logs/kimi-code.log';
const T_END = 1796929185371;
const SINCE = T_END - 4000, UNTIL = T_END + 1000;
const SEAT_CWD = '/srv/worktrees/trantor/kimi-10';
const SIBLING_CWD = '/srv/worktrees/trantor/kimi-11';

const output = new URL('../../.agent-bus-out/', import.meta.url);
mkdirSync(output, { recursive: true });

const wdName = (cwd) => `wd_${cwd.split('/').at(-1)}_${createHash('sha256').update(cwd).digest('hex').slice(0, 12)}`;

function sessions(t, layout) {
  const root = mkdtempSync(new URL('kimi-weekly-', output).pathname);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const { cwd, session, wire, mtime } of layout) {
    const dir = join(root, wdName(cwd), session, 'agents', 'main');
    mkdirSync(dir, { recursive: true });
    if (Array.isArray(wire)) writeFileSync(join(dir, 'wire.jsonl'), wire.map(row => JSON.stringify(row)).join('\n') + '\n');
    else copyFileSync(wire, join(dir, 'wire.jsonl'));
    const at = (mtime ?? T_END) / 1000;
    utimesSync(join(dir, 'wire.jsonl'), at, at);
  }
  return root;
}

test('the wd hash matches the real kimi session layout (sha256 of the cwd, 12 hex chars)', () => {
  assert.equal(wdName('/tmp'), 'wd_tmp_e9671acd2448');
});

test('weekly wire, known sid: first failure is exhausted (weekly), parks, is never a bounded retry', t => {
  const root = sessions(t, [{ cwd: SEAT_CWD, session: 'session_own', wire: WEEKLY_WIRE }]);
  assert.equal(classifyFailure(1, BANNER).reason, 'crashed', 'the banner alone says nothing');
  const error = kimiTurnError(root, 'session_own', SINCE, UNTIL, SEAT_CWD);
  assert.match(error, /provider\.api_error/);
  const result = classifyFailure(1, `${BANNER}\n${error}`);
  assert.deepEqual([result.reason, result.window], ['exhausted', 'weekly']);
  assert.ok(PARKING_REASONS.has(result.reason) && !isBoundedPark(result.reason), 'parks on the first failure, no retry ladder');
  assert.equal(verdictFor(1, 1, false, `${BANNER}\n${error}`),
    'classified exhausted (weekly) because reached your weekly (7-day) usage limit');
  assert.equal(quotaEvidence(`${BANNER}\n${error}`),
    "weekly window spent: You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.");
  assert.equal(parseResetAt(error), 0, 'the message names no reset time, so balances must supply it');
});

test('no sid (turn died before the resume hint): the newest wire in the seat workdir is read', t => {
  const root = sessions(t, [
    { cwd: SEAT_CWD, session: 'session_old', wire: GENERIC_WIRE, mtime: T_END - 60_000 },
    { cwd: SEAT_CWD, session: 'session_new', wire: WEEKLY_WIRE },
  ]);
  assert.equal(kimiWorkdirWires(root, SEAT_CWD, SINCE).length, 1, 'a wire older than the turn is out');
  const error = kimiTurnError(root, '', SINCE, UNTIL, SEAT_CWD);
  assert.equal(classifyFailure(1, `${BANNER}\n${error}`).window, 'weekly');
});

test('a stale sid whose wire holds no failed turn falls back to the seat workdir', t => {
  const root = sessions(t, [
    { cwd: SEAT_CWD, session: 'session_stale', wire: [{ type: 'turn.ended', reason: 'completed', time: T_END - 60_000 }], mtime: T_END - 60_000 },
    { cwd: SEAT_CWD, session: 'session_new', wire: WEEKLY_WIRE },
  ]);
  const error = kimiTurnError(root, 'session_stale', SINCE, UNTIL, SEAT_CWD);
  assert.match(error, /weekly \(7-day\)/);
});

test('a sibling seat\'s weekly wire is never read', t => {
  const root = sessions(t, [{ cwd: SIBLING_CWD, session: 'session_sib', wire: WEEKLY_WIRE }]);
  assert.equal(kimiTurnError(root, '', SINCE, UNTIL, SEAT_CWD), null);
  assert.equal(kimiTurnError(root, '', SINCE, UNTIL), null, 'no cwd, no sid: nothing is guessed');
});

test('a generic provider failure is not a weekly wall', t => {
  const root = sessions(t, [{ cwd: SEAT_CWD, session: 'session_own', wire: GENERIC_WIRE }]);
  const error = kimiTurnError(root, 'session_own', SINCE, UNTIL, SEAT_CWD);
  assert.match(error, /APIProviderError: provider\.api_error: 400/);
  const result = classifyFailure(1, `${BANNER}\n${error}`);
  assert.equal(result.window, undefined);
  assert.notEqual(result.reason, 'exhausted');
  assert.equal(quotaWindow('the disk sweep runs on a weekly cadence; 7-day logs are kept'), null);
});

test('balances: the weekly window wins over a fresh 5h window', () => {
  const minutes = (l) => Number(l.window.duration);
  assert.deepEqual(kimiWeeklyWindow(USAGES, minutes), { remainingPct: 0, resetTime: WEEKLY_RESET });
  const ratioOnly = { usages: { limit_7d: { used_ratio: 0.4, reset_time: 'r' } } };
  assert.deepEqual(kimiWeeklyWindow(ratioOnly, minutes), { remainingPct: 60, resetTime: 'r' });
  assert.equal(kimiWeeklyWindow({ usage: { resetTime: 'x' } }, minutes), null, 'no weekly figure: null, never a guess');
});

test('balances: the collector row reads the spent weekly window, and the park reset comes from it', async t => {
  const api = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(USAGES));
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  t.after(() => api.close());
  const home = mkdtempSync(new URL('kimi-weekly-home-', output).pathname);
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { KIMI_API_KEY: 'test-key', KIMI_CODE_BASE_URL: `http://127.0.0.1:${api.address().port}` };
  const [row] = await fetchBalances(env, { only: ['kimi'], home });
  assert.equal(row.ok, true);
  assert.equal(row.remainingPct, 0);
  assert.equal(row.window, '7-day');
  assert.equal(row.detail, '0% left in 7-day window (5h window 100% left)');
  assert.match(fmtBalance(row), /: 0% left in 7-day window · resets /);
  assert.doesNotMatch(fmtBalance(row), /100% left/);
  assert.equal(quotaResetAt([row], Date.now()), Date.parse(WEEKLY_RESET));
});
