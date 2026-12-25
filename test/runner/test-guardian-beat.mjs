#!/usr/bin/env node
// #17965: each machine's guardian status travels with its heartbeat into `trantor capacity`.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { machineHealthRows, recordMachineBeat, resetMachinesForTest } from '../../lib/capacity-machines.mjs';
import { Guardian } from '../../lib/guardian/rules.mjs';
import { createGuardianRuntime } from '../../lib/guardian/runtime.mjs';
import { guardianBeat, guardianLine } from '../../lib/guardian/summary.mjs';
import { healthPayload } from '../../lib/machine-health.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const HOUR = 3_600_000, MB = 1024 ** 2;
const orphan = { pid: 20, ppid: 1, start: 's20', startedAt: 0, rss: 50 * MB, command: 'node',
  env: { TRANTOR_RUN_MARKS: 'aa' } };
const os = { cpus: () => [{}], loadavg: () => [0], totalmem: () => 100, freemem: () => 50 };

function bus(t) {
  mkdirSync(join(ROOT, '.agent-bus-out'), { recursive: true });
  const dir = mkdtempSync(join(ROOT, '.agent-bus-out', 'beat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a dry-run guardian reports what is left and what it holds', async t => {
  const dir = bus(t);
  const runtime = createGuardianRuntime({ bus: dir, now: () => HOUR, snapshot: () => [{ ...orphan }], health: () => ({}), log: () => {} });
  await runtime.tick();
  assert.deepEqual(guardianBeat({ bus: dir, now: HOUR }),
    { mode: 'dry-run', leftovers: 1, leftoverBytes: 50 * MB, stopped24h: 0, named: ['node ×1 (0.0 GiB, Trantor run aa)'] });
});

test('processes stopped in the last 24 hours are counted, older ones are not', async () => {
  let now = HOUR;
  const subject = new Guardian({ config: { dryRun: false }, now: () => now, signal: () => {}, inspect: () => ({ ...orphan }) });
  const first = await subject.sample([{ ...orphan }]);
  assert.equal(first.stopped24h, 1);
  const restarted = new Guardian({ config: { dryRun: false }, now: () => now, signal: () => {}, inspect: () => null, saved: subject.saved() });
  now += 23 * HOUR;
  assert.equal((await restarted.sample([])).stopped24h, 1);
  now += 2 * HOUR;
  assert.equal((await restarted.sample([])).stopped24h, 0);
});

test('a machine without a guardian says off, and a silent one stale', t => {
  const dir = bus(t);
  assert.deepEqual(guardianBeat({ bus: dir }), { mode: 'off' });
  writeFileSync(join(dir, 'resource-guardian-status.json'), JSON.stringify({ ts: 1000, dryRun: false }));
  assert.equal(guardianBeat({ bus: dir, now: HOUR }).mode, 'stale');
});

test('the heartbeat carries it and the hub keeps only what it understands', () => {
  resetMachinesForTest();
  const status = { mode: 'enforcing', leftovers: 2, leftoverBytes: 3 * MB, stopped24h: 4 };
  const beat = healthPayload({ ...os, guardian: () => ({ ...status, extra: 'x' }) }, 'box');
  assert.equal(recordMachineBeat(beat, 1000), true);
  assert.deepEqual(machineHealthRows(1000)[0].guardian, status);
  // A sender from before this field must not erase what another sender on the machine just said.
  recordMachineBeat(healthPayload(os, 'box'), 2000);
  assert.deepEqual(machineHealthRows(2000)[0].guardian, status);
  recordMachineBeat(healthPayload({ ...os, guardian: () => ({ mode: '<script>' }) }, 'other'), 1000);
  assert.equal(machineHealthRows(1000).find(row => row.machine === 'other').guardian, null);
  resetMachinesForTest();
});

test('capacity prints one plain line', () => {
  assert.equal(guardianLine(null), 'guardian unknown');
  assert.equal(guardianLine({ mode: 'off' }), 'guardian not running');
  assert.equal(guardianLine({ mode: 'dry-run', leftovers: 7, leftoverBytes: 3 * 1024 * MB, stopped24h: 0 }),
    'guardian dry-run · leftovers 7 (3.0 GiB) · stopped in 24 h 0');
});
