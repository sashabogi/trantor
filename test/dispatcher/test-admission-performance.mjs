import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { fixture } from './b5-fixture.mjs';
import { createAdmission } from '../../lib/dispatcher/admission.mjs';
import { createDispatcherStore } from '../../lib/dispatcher/store.mjs';

test('1000 admissions, 20 concurrent clients, two projects and two hub stores meet p95/p99', async t => {
  const times = { accepted: [], denied: [] };
  for (let round = 0; round < 50; round++) {
    await t.test(`contention batch ${round + 1}`, async batch => {
      const f = await fixture(batch, { count: 2, remaining: 200, projects: ['p','q'] });
      const secondStore = createDispatcherStore({ pool: f.pool, transaction: f.transaction });
      secondStore.markRecovered('org');
      const second = createAdmission({ store: secondStore, readAuthority: f.readAuthority, clock: f.clock });
      const result = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
        const request = f.request(index % 2 + 1, `batch-${round}-client-${index}`);
        const engine = index % 2 ? second : f.admission;
        const started = performance.now();
        try {
          const response = await engine.dispatch('org', request, f.actor);
          times.accepted.push(performance.now() - started);
          assert.equal(response.replayed, false);
          return true;
        } catch (error) {
          times.denied.push(performance.now() - started);
          assert.ok(['schedule_changed','attempt_conflict','budget_deferred','resource_conflict','admission_busy'].includes(error.code), error.code);
          return false;
        }
      }));
      assert.equal(result.filter(Boolean).length, 1);
      const leases = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows;
      assert.equal(leases.length, 1);
      assert.equal(leases[0].row.holds[0].amount, 200);
    });
  }
  assert.equal(times.accepted.length + times.denied.length, 1000);
  for (const [kind, samples] of Object.entries(times)) {
    samples.sort((a,b) => a - b);
    const p95 = samples[Math.ceil(samples.length * 0.95) - 1];
    const p99 = samples[Math.ceil(samples.length * 0.99) - 1];
    t.diagnostic(`${kind}: n=${samples.length} p95=${p95.toFixed(1)}ms p99=${p99.toFixed(1)}ms (lock wait and commit included)`);
    assert.ok(p95 < 1000 && p99 < 2000);
  }
});
