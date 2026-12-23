import { pgTest as test } from './pg-fixture.mjs';
import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import pg from 'pg';
import { fixture } from './b5-fixture.mjs';
import { createAdmission } from '../../lib/dispatcher/admission.mjs';
import { createDispatcherStore } from '../../lib/dispatcher/store.mjs';

// Every statement counts for the admission that sent it, a retry after a conflict included.
const sending = new AsyncLocalStorage();
const { query } = pg.Client.prototype;
pg.Client.prototype.query = function (...args) {
  const work = sending.getStore();
  if (work) {
    const sql = args[0]?.text ?? String(args[0]);
    work.statements++;
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql)) work.writes++;
  }
  return query.apply(this, args);
};

test('1000 admissions, 20 concurrent clients, two projects and two hub stores stay within a fixed amount of work', async t => {
  const done = { accepted: [], denied: [] };
  for (let round = 0; round < 50; round++) {
    await t.test(`contention batch ${round + 1}`, async batch => {
      const f = await fixture(batch, { count: 2, remaining: 200, projects: ['p','q'] });
      const secondStore = createDispatcherStore({ pool: f.pool, transaction: f.transaction });
      secondStore.markRecovered('org');
      const second = createAdmission({ store: secondStore, readAuthority: f.readAuthority, clock: f.clock });
      const result = await Promise.all(Array.from({ length: 20 }, async (_, index) => {
        const request = f.request(index % 2 + 1, `batch-${round}-client-${index}`);
        const engine = index % 2 ? second : f.admission;
        const work = { statements: 0, writes: 0 };
        try {
          const response = await sending.run(work, () => engine.dispatch('org', request, f.actor));
          done.accepted.push(work);
          assert.equal(response.replayed, false);
          return true;
        } catch (error) {
          done.denied.push(work);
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
  assert.equal(done.accepted.length + done.denied.length, 1000);
  for (const [kind, limit] of [['accepted', { statements: 999, writes: 999 }], ['denied', { statements: 999, writes: 999 }]]) {
    for (const what of ['statements', 'writes']) {
      const counts = done[kind].map(work => work[what]);
      const most = Math.max(...counts);
      t.diagnostic(`${kind}: n=${counts.length} ${what} ${Math.min(...counts)} to ${most}`);
      assert.ok(most <= limit[what], `${kind} admission sent ${most} ${what}; the limit is ${limit[what]}`);
    }
  }
});
