import '../isolate-bus.mjs';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { pgTest, postgresConnection } from './pg-fixture.mjs';

async function fixture(t) {
  assert.ok(!process.env.DISPATCHER_TEST_DATABASE_URL && !process.env.RELAY_TEST_PG_URL);
  const connection = await postgresConnection();
  const schema = `migration_lock_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const store = new PgStore({ pool });
  await store.init();
  await migrateDispatcher({ store });
  return { store, pool };
}

pgTest('migration fails boundedly on an open transaction and leaves the previous schema intact', async t => {
  const { store, pool } = await fixture(t);
  await pool.query('CREATE OR REPLACE FUNCTION dispatcher_board_changed() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NULL; END $$');
  const definition = async () => (await pool.query("SELECT prosrc FROM pg_proc WHERE oid='dispatcher_board_changed()'::regprocedure")).rows[0].prosrc;
  const before = await definition();
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT * FROM tasks');
  let released = false;
  const release = async () => { if (!released) { released = true; await blocker.query('ROLLBACK'); blocker.release(); } };
  // Baseline safety valve: its migration has no timeout at all.
  const timer = setTimeout(() => { void release(); }, 2500);
  try {
    const start = performance.now();
    await assert.rejects(migrateDispatcher({ store }), { code: 'dispatcher_migration_busy' });
    assert.ok(performance.now() - start < 2000, 'three short attempts must terminate before the blocker is released');
    assert.equal(released, false);
    assert.equal(await definition(), before, 'DDL preceding the blocked statement rolled back');
  } finally { clearTimeout(timer); await release(); }
  await migrateDispatcher({ store });
  assert.notEqual(await definition(), before, 'retry after the blocker closes applies the upgrade');
});

pgTest('migration retries a short lock conflict and succeeds without intervention', async t => {
  const { store, pool } = await fixture(t);
  const blocker = await pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT * FROM tasks');
  let attempts = 0;
  const transaction = store.transaction.bind(store);
  // The conflict ends when the second try starts, so a slow machine can't miss the first one.
  store.transaction = async (...args) => { if (++attempts === 2) await release(); return transaction(...args); };
  let released = false;
  const release = async () => { if (!released) { released = true; await blocker.query('ROLLBACK'); blocker.release(); } };
  try { await migrateDispatcher({ store }); }
  finally { await release(); }
  assert.ok(attempts >= 3, 'at least two DDL attempts and one checkpoint transaction');
});
