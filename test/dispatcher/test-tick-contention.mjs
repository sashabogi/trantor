import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createDispatcherTick } from '../../lib/dispatcher/store.mjs';

test('busy episodes log once and recover without changing admission readiness', async () => {
  let now = 0;
  let failure = { code: 'admission_busy' };
  let closures = 0;
  const logs = [];
  const tick = createDispatcherTick({ clock: () => now, log: line => logs.push(line),
    dispatcher: { tick: async () => { if (failure) throw failure; },
      store: { closeAdmission: () => closures++ } } });
  await tick();
  now = 1000;
  failure = null;
  await tick();
  assert.equal(closures, 0);
  assert.deepEqual(logs, ['[trantor] dispatcher contention started: admission_busy',
    '[trantor] dispatcher contention recovered after 1000ms']);
  failure = { code: 'admission_busy' };
  for (let i = 0; i < 20; i++) { now += 1000; await tick(); }
  assert.equal(logs.length, 3);
  failure = null;
  now += 1000;
  await tick();
  assert.match(logs[3], /recovered after 20000ms/);
  assert.equal(closures, 0);
  failure = new Error('connection lost');
  await tick();
  assert.equal(closures, 1);
  assert.match(logs[4], /unavailable: store_failure/);
});

test('overlapping timer callbacks never start another dispatcher tick', async () => {
  let finish;
  let calls = 0;
  const tick = createDispatcherTick({ dispatcher: { tick: () => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  } } });
  const first = tick();
  await tick();
  assert.equal(calls, 1);
  finish();
  await first;
});
