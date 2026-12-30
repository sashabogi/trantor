import assert from 'node:assert/strict';
import { test } from 'node:test';
import { maintenanceJob } from '../../hub/maintenance.mjs';
import { captureWaiting } from '../../hub/capture-waiting.mjs';

test('timer slices are named, coalesce overlapping calls and allow the loop to run', async () => {
  const names = [];
  const diagnostics = { recordStep(name) { names.push(name); }, recordDuration() {} };
  let visits = 0, heartbeat = false;
  const job = maintenanceJob('fixture', diagnostics, function* () {
    for (let i = 0; i < 10; i++) { visits++; yield; }
  });
  const first = job();
  assert.equal(job(), first);
  queueMicrotask(() => { heartbeat = true; });
  assert.equal(visits, 0, 'timer work yields before scanning');
  await first;
  assert.equal(heartbeat, true);
  assert.equal(visits, 10);
  assert.deepEqual(names, ['maintenance.fixture']);
  await job();
  assert.equal(visits, 20, 'completion allows the next tick');
});

test('completed Capture cards retain their waiting projection without reading the ledger', () => {
  const ctx = { get state() { throw new Error('completed card walked the ledger'); } };
  assert.deepEqual(captureWaiting(ctx, { status: 'done', tryIt: { id: 'old' }, assignee: 'seat:fixture' }),
    { key: 'null:null::', waiting_on: null, waiting_since: null, waiting_request: null });
});
