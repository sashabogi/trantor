import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import pg from 'pg';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { setTimeout as pause } from 'node:timers/promises';
import { PgStore } from '../../lib/store-pg.mjs';
import { pgTest, postgresConnection } from '../dispatcher/pg-fixture.mjs';
import { createReaper } from '../../hub/reaper.mjs';
import { createDuty } from '../../hub/duty.mjs';
import { createOverseer } from '../../hub/overseer.mjs';
import * as capture from '../../hub/capture-availability.mjs';
import { maintenanceJob, measuredJob } from '../../hub/maintenance.mjs';
import { createEventRuntime } from '../../hub/events.mjs';

pgTest('minute jobs yield on a private live-sized ledger and retain maintenance effects', async t => {
  assert.ok(!process.env.DISPATCHER_TEST_DATABASE_URL && !process.env.RELAY_TEST_PG_URL);
  const pool = new pg.Pool(await postgresConnection());
  t.after(() => pool.end());
  const store = new PgStore({ pool });
  await store.init();
  const state = await store.loadSnapshot('local');
  const at = Date.now();
  state.tasks = Array.from({ length: 1800 }, (_, i) => ({ id: i + 1, project: 'fixture', status: 'done', source: 'capture',
    ts: at - 1e6, updated: at - 1e6, title: `Task ${i}`, history: [],
    log: Array.from({ length: 40 }, (_, j) => ({ by: 'fixture', ts: at - 1e6, text: `note ${i}/${j} ` + 'x'.repeat(1024) })) }));
  state.events = Array.from({ length: 20000 }, (_, i) => ({ id: i + 1, ts: at - 1e6, type: 'updated', taskId: 1, project: 'fixture' }));
  state.peers = Object.fromEntries(Array.from({ length: 31 }, (_, i) => [`seat-${i}:fixture`,
    { lastSeen: at, project: 'fixture', kind: 'agent', deliveredUpTo: 6000, _on: true }]));
  state.messages = Array.from({ length: 5000 }, (_, i) => ({ id: i + 1, ts: at - 1e6 + i, project: 'fixture',
    from: `seat-${i % 31}:fixture`, to: `seat-${(i + 1) % 31}:fixture`, text: `#${i % 1800 + 1} testing: synthetic report`,
    ...(i > 31 && { re: i - 30 }) }));
  for (const task of state.tasks.slice(0, 300)) { task.status = 'doing'; task.assignee = 'gone:fixture'; }
  state.messages.push({ id: 5001, ts: at - 1e6, from: 'seat-0:fixture', to: 'gone:fixture', project: 'fixture', text: 'Synthetic contract' });
  state.peers['seat-30:fixture'].lastSeen = at - 600000;
  state.handoffLog = [{ id: 'handoff', project: 'fixture', session: 'old:fixture', ts: at - 900000 }];
  await store.saveDelta('local', {}, state);
  const loaded = await store.loadSnapshot('local');
  assert.equal(loaded.tasks.length, 1800);
  assert.equal(loaded.events.length, 20000);
  const phases = {};
  const ctx = { state: loaded, machineReports: () => [], now: () => at, markDirty() {}, canon: x => x,
    diagnostics: { recordStep() {}, recordDuration(name, ms) { phases[name] = Math.max(phases[name] || 0, ms); } },
    copyTask(task) { const copy = JSON.parse(JSON.stringify(task)); loaded.tasks[loaded.tasks.indexOf(task)] = copy; return copy; },
    appendTaskLog(task, by, text, ts) { task.log.push({ by, text, ts }); },
    ONLINE_MS: 300000, PEER_TTL_MS: 21600000, PEER_FORGET_MS: 30 * 86400000,
    FOCUS_OFFLINE_MS: 300000, FOCUS_IDLE_MS: 21600000, REAP_GRACE_MS: 900000,
    TODO_STALE_MS: 14 * 86400000, REAP_INTERVAL_MS: 60000, CONTRACT_ABANDON_MS: 3600000,
    CONTRACT_WINDOW_MS: 86400000, OVERSEER_TICK_MS: 60000 };
  Object.assign(ctx, createEventRuntime(ctx));
  const duty = createDuty(ctx);
  Object.assign(ctx, { duty, hubSend: duty.hubSend });
  const reaper = createReaper(ctx), overseer = createOverseer(ctx);
  const jobs = { captureTick: capture.reconcileCaptureAvailabilitySteps
    ? maintenanceJob('captureTick', ctx.diagnostics, () => capture.reconcileCaptureAvailabilitySteps(ctx))
    : () => capture.reconcileCaptureAvailability(ctx), prunePeers: reaper.prunePeers, sweepPresence: ctx.sweepPresence,
    reapStaleCards: reaper.reapStaleCards, reapAbandonedContracts: reaper.reapAbandonedContracts,
    handoffTick: reaper.handoffTick, dutyTick: duty.dutyTick, overseerTick: measuredJob(ctx.diagnostics, 'overseerTick', overseer.overseerTick) };
  const lag = monitorEventLoopDelay({ resolution: 1 }); lag.enable();
  const durations = {};
  try {
    await pause(10);
    for (const [name, sync] of Object.entries(jobs)) {
      if (!sync) continue; // older base does not export handoffTick
      const start = performance.now();
      await (reaper.maintenance?.[name] || duty.maintenance?.[name] || sync)();
      durations[name] = performance.now() - start;
    }
    await pause(10);
    console.log(JSON.stringify({ cards: loaded.tasks.length, events: loaded.events.length, peers: 31,
      messages: 5001, maxLagMs: lag.max / 1e6, durations, phases }));
    assert.ok(loaded.tasks.slice(0, 300).every(task => task.status === 'stale'));
    assert.ok(loaded.contractReap['5001']);
    assert.equal(loaded.peers['seat-30:fixture']._on, false);
    if (reaper.handoffTick) assert.equal(loaded.handoffLog[0].checked, true);
    assert.ok(lag.max / 1e6 < 100, `minute jobs blocked for ${lag.max / 1e6}ms`);
  } finally { lag.disable(); reaper.stop?.(); duty.stop?.(); overseer.stop?.(); }
});
