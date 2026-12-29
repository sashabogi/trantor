import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { kimiTurnError } from '../../lib/turn-usage.mjs';
import { classifyFailure } from '../../lib/classify-failure.mjs';
import { isBoundedPark } from '../../lib/turn-policy.mjs';

const output = new URL('../../.agent-bus-out/', import.meta.url);
mkdirSync(output, { recursive: true });
const banner = 'error: failed to run prompt: Prompt turn ended with reason: failed';
const quota = { type: 'turn.ended', time: 1500, reason: 'failed', error: {
  name: 'APIProviderQuotaExhaustedError', code: 'provider.api_error',
  message: "You've reached your weekly (7-day) usage limit. Your quota will reset when the current 7-day window ends.",
  details: { statusCode: 429 },
} };
function fixture(t, rows) {
  const root = mkdtempSync(new URL('kimi-error-', output).pathname);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, 'wd_seat', 'session_own', 'agents', 'main');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'wire.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n{partial');
  return root;
}

test('real quota specimen changes bounded crash retries to exhausted hold', t => {
  const root = fixture(t, [quota]);
  assert.equal(classifyFailure(1, banner).reason, 'crashed');
  const error = kimiTurnError(root, 'session_own', 1000, 2000);
  assert.match(error, /429/);
  const result = classifyFailure(1, `${banner}\n${error}`);
  assert.equal(result.reason, 'exhausted');
  assert.equal(isBoundedPark(result.reason), false);
});

test('session and time bounds exclude stale, future and unrelated evidence', t => {
  const root = fixture(t, [quota]);
  assert.equal(kimiTurnError(root, 'session_sibling', 1000, 2000), null);
  assert.equal(kimiTurnError(root, '', 1000, 2000), null);
  assert.equal(kimiTurnError(root, 'session_own', 1600, 2000), null);
  assert.equal(kimiTurnError(root, 'session_own', 1000, 1400), null);
  assert.equal(kimiTurnError(root, 'session_own', 2000, 1000), null);
});

test('later success and quoted tool output cannot masquerade as terminal errors', t => {
  const root = fixture(t, [quota, { type: 'turn.ended', time: 1700, reason: 'completed' },
    { type: 'context.append_message', time: 1800, error: quota.error }]);
  assert.equal(kimiTurnError(root, 'session_own', 1000, 2000), null);
});

test('runner enriches both classification inputs only for a failed Kimi exit', t => {
  const root = fixture(t, [quota]);
  const source = readFileSync(new URL('../../bin/crew-runner.mjs', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('  const realExit ='), source.indexOf('  let effExit = agyRecord?.error ? realExit || 1 : realExit;'));
  for (const [driver, exit, expected] of [['kimi', 1, 'exhausted'], ['kimi', 0, 'crashed'], ['codex', 1, 'crashed']]) {
    const context = { DRIVER: driver, agyRecord: null, r: { status: exit }, ownOut: banner, lastErrText: banner,
      sid: 'session_own', t0: 1000, TURN_DIR: '/seat', Date: { now: () => 2000 },
      homedir: () => root, join: () => root, kimiTurnError, redactKeys: value => value };
    runInNewContext(block, context);
    assert.equal(classifyFailure(1, context.ownOut).reason, expected);
    assert.equal(classifyFailure(1, context.lastErrText).reason, expected);
  }
});
