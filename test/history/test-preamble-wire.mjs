import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import * as payload from '../../bin/crew-payload.mjs';
import * as markers from '../../lib/crew-preamble.mjs';
const root = new URL('../../', import.meta.url);
const base = file => execFileSync('git', ['show', `71231404:${file}`], { cwd: root, encoding: 'utf8', timeout: 10000 });
const oldPayload = await import('data:text/javascript;base64,' + Buffer.from(base('bin/crew-payload.mjs')).toString('base64'));
test('full and lean rules and lesson composition are byte-identical to the base', () => {
  for (const seat of [{}, { session: 'codex-21:harbor', turnDir: '/work/harbor', proj: 'harbor' }]) {
    assert.equal(payload.seatRules(seat), oldPayload.seatRules(seat));
    assert.equal(payload.leanRules(seat), oldPayload.leanRules(seat));
    for (const variant of ['full', 'lean']) {
      const options = { variant, seat, rules: payload.seatRules(seat), lessonsRaw: [{ scope: 'global', text: 'Check the violet bridge' }], trigger: 'bridge' };
      assert.deepEqual(payload.seatContract(options), oldPayload.seatContract(options));
    }
  }
});
test('runner budget and singular/plural wake text are byte-identical to the base', () => {
  const before = base('bin/crew-runner.mjs');
  const after = readFileSync(new URL('bin/crew-runner.mjs', root), 'utf8');
  const budget = source => source.match(/const budget = (`[^\n]+`);\n  const built/)[1];
  const wake = source => source.match(/\? (`[^\n]+`)\n/gu).find(line => line.includes('wakeCapped.text')).slice(2).trim();
  for (const count of [0, 1, 2, 10]) {
    const context = { ...markers, time: 'turn box: 20m; ceiling: 60m.', tokens: 'per-card token budget: disabled.',
      CLOCKS: { watchdogMs: 600000 }, duration: () => '10m', wakeForTurn: Array(count), wakeCapped: { text: '[studio-mac:harbor]: Repair the bridge' } };
    assert.equal(runInNewContext(budget(after), context), runInNewContext(budget(before), context));
    assert.equal(runInNewContext(wake(after), context), runInNewContext(wake(before), context));
  }
});
