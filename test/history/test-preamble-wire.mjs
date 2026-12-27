// The history titles recognise a seat's start text by these markers, so what the runner sends has to begin with them.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as payload from '../../bin/crew-payload.mjs';
import * as markers from '../../lib/crew-preamble.mjs';

const seat = { session: 'codex-21:harbor', turnDir: '/work/harbor', proj: 'harbor' };

test('the markers keep the words seats have always received', () => {
  assert.equal(markers.RULES_PREFIX, 'Rules: you are ');
  assert.equal(markers.RUNTIME_PREFIX, 'Runtime: you are ');
  assert.equal(markers.LESSONS_PREFIX, 'LESSONS from previous crews (hard-won — follow them):');
  assert.equal(markers.BUDGET_PREFIX, 'RUNNER BUDGET — ');
  assert.equal(markers.BUS_MESSAGE, 'NEW BUS MESSAGE for you:');
  assert.equal(markers.BUS_MESSAGES, 'NEW BUS MESSAGES for you:');
});

test('rules and lessons begin with their marker', () => {
  assert.ok(payload.seatRules(seat).startsWith('Rules: you are codex-21:harbor on the trantor crew. Goal:'));
  assert.ok(payload.leanRules(seat).startsWith('Runtime: you are codex-21:harbor, a seat on the trantor crew for project harbor'));
  const lessons = payload.pickLessons([{ scope: 'global', text: 'Check the violet bridge' }], 'bridge');
  assert.ok(lessons.text.trimStart().startsWith(markers.LESSONS_PREFIX), lessons.text);
});

test('the runner sends budget and wake text with their marker', () => {
  const source = readFileSync(new URL('../../bin/crew-runner.mjs', import.meta.url), 'utf8');
  const budget = source.match(/const budget = (`[^\n]+`);\n {2}const built/)[1];
  const wake = source.match(/\? (`[^\n]+`)\n/gu).find(line => line.includes('wakeCapped.text')).slice(2).trim();
  for (const [count, first] of [[1, markers.BUS_MESSAGE], [2, markers.BUS_MESSAGES]]) {
    const context = { ...markers, time: 'turn box: 20m.', tokens: 'per-card token budget: disabled.', CLOCKS: { watchdogMs: 600000 },
      duration: () => '10m', wakeForTurn: Array(count), wakeCapped: { text: '[studio-mac:harbor]: Repair the bridge' } };
    assert.ok(runInNewContext(budget, context).startsWith('RUNNER BUDGET — turn box: 20m.'));
    assert.equal(runInNewContext(wake, context), first + '\n[studio-mac:harbor]: Repair the bridge\n');
  }
});
