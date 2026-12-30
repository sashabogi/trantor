import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { setTimeout as pause } from 'node:timers/promises';
import { createHubDiagnostics } from '../../lib/hub-diagnostics.mjs';
import { PerformanceObserver } from 'node:perf_hooks';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { snapshotInstances } from '../../hub/store.mjs';
import { PgStore } from '../../lib/store-pg.mjs';

// the suite runner starts plain node, without --expose-gc
setFlagsFromString('--expose-gc');
const collect = runInNewContext('gc');
const ballast = Array.from({ length: 64 }, (_, i) => new Array(1_000_000).fill(i));
const retainedMB = Math.round(process.memoryUsage().heapUsed / 1048576);
assert.ok(retainedMB >= 480);
const lines = [], collections = [];
const observer = new PerformanceObserver(list => collections.push(...list.getEntries().map(e => ({ kind: e.detail.kind, ms: e.duration }))));
observer.observe({ entryTypes: ['gc'] });
// Lower threshold to exercise the real asynchronous observer delivery on fast machines.
const diagnostics = createHubDiagnostics({ lagThresholdMs: 1, sampleIntervalMs: 50, logIntervalMs: 0, log: line => lines.push(line) });
diagnostics.start();
const report = { retainedMB, phases: {} };
try {
  await pause(50);
  collect();
  await pause(100);
  assert.ok(lines.some(line => /slowestSync=gc\./.test(line)), JSON.stringify(lines));
  const tasks = Array.from({ length: 1806 }, (_, i) => ({ id: i + 1, project: 'fixture', status: 'todo',
    log: Array.from({ length: 40 }, (_, j) => ({ text: `note ${i}/${j} ` + 'x'.repeat(1000) })) }));
  const meta = { projectMeta: { fixture: { notes: 'm'.repeat(1_500_000) } }, instances: {},
    liveItems: Array.from({ length: 100 }, (_, i) => ({ id: i, entries: [{ size: 60 * 1048576, sha256: 'a'.repeat(64) }], log: [] })) };
  const client = { query: async () => ({ rows: [], rowCount: 1 }), release() {} };
  const store = new PgStore({ pool: { connect: async () => client } });
  const before = { ...meta, tasks, messages: [], events: [] };
  const measure = async (name, operation) => {
    const values = [];
    for (let i = 0; i < 20; i++) {
      const start = performance.now();
      await operation();
      values.push(performance.now() - start);
      await pause(1);
    }
    report.phases[name] = { maxMs: Math.max(...values), meanMs: values.reduce((a,b) => a+b, 0)/values.length };
  };
  await measure('snapshot metadata roundtrip (1.5 MB)', () => JSON.parse(JSON.stringify(meta)));
  await measure('Live view clone (100 metadata rows, no file bytes)', () => structuredClone(meta.liveItems));
  await measure('unchanged instance snapshot', () => snapshotInstances(meta.instances));
  await measure('PG delta preparation + stubbed IO (1806 shared tasks)', () => store.saveDelta('local', before, { ...before, tasks: tasks.slice(), seq: 1 }));
  report.collections = collections;
  report.heapMB = Math.round(process.memoryUsage().heapUsed / 1048576);
  report.gcNamed = lines.filter(line => /slowestSync=gc\./.test(line)).length;
  assert.equal(ballast[63][999999], 63, 'retain ballast throughout workload');
} finally { diagnostics.stop(); observer.disconnect(); }
console.log(JSON.stringify(report));
