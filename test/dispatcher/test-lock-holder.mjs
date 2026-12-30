import assert from 'node:assert/strict';
import pg from 'pg';
import { randomUUID } from 'node:crypto';
import { PgStore } from '../../lib/store-pg.mjs';
import { createHubDiagnostics } from '../../lib/hub-diagnostics.mjs';
import { createDispatcherTick, DISPATCHER_ADMISSION_LOCK_SQL } from '../../lib/dispatcher/store.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

pgTest('contention names the local step despite unrelated diagnostics and logs once per episode', async t => {
  const pool = new pg.Pool(await postgresConnection());
  t.after(() => pool.end());
  const diagnostics = createHubDiagnostics({ log() {} });
  const durable = new PgStore({ pool, diagnostics });
  await durable.init(); await migrateDispatcher({ store: durable });
  const store = durable.createDispatcherStore();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let failure;
  await assert.rejects(store.locked('local', async () => {
    diagnostics.recordStep('dispatcher.fixture.refresh');
    now += 501;
  }), error => { failure = error; return error.code === 'admission_busy'; });
  diagnostics.recordStep('unrelated.request');
  const logs = [];
  const tick = createDispatcherTick({ dispatcher: { store, async tick() { if (failure) throw failure; } }, log: line => logs.push(line) });
  await tick(); await tick();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /waiting=operation-budget holder=local .*step=dispatcher.fixture.refresh heldMs=501 state=held/);
  failure = null; await tick();
  assert.match(logs[1], /contention recovered/);
});

pgTest('a different Postgres transaction holding admission is identified without logging SQL values', async t => {
  const pool = new pg.Pool(await postgresConnection());
  t.after(() => pool.end());
  const durable = new PgStore({ pool });
  await durable.init(); await migrateDispatcher({ store: durable });
  const store = durable.createDispatcherStore();
  const org = randomUUID();
  // A historical local holder must not hide a CURRENT external holder.
  await store.locked(org, async () => {});
  const blocker = await pool.connect();
  const lines = [];
  try {
    await blocker.query('BEGIN');
    await blocker.query(DISPATCHER_ADMISSION_LOCK_SQL, [`dispatcher:${org}`]);
    await blocker.query("SELECT 'private-fixture-value' AS value");
    const tick = createDispatcherTick({ dispatcher: { store, tick: () => store.locked(org, async () => {}) }, log: line => lines.push(line) });
    await tick(); await tick();
    assert.equal(lines.length, 1);
    assert.match(lines[0], new RegExp(`holder=postgres pid=${blocker.processID} step=sql.select heldMs=unknown transactionMs=\\d+`));
    assert.ok(!lines[0].includes('private-fixture-value'));
    await blocker.query('ROLLBACK');
    await tick();
    assert.match(lines[1], /contention recovered/);
  } finally { await blocker.query('ROLLBACK'); blocker.release(); }
});
