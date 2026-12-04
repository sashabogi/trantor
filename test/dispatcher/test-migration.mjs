import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { DISPATCHER_MIGRATION_ID, DISPATCHER_SCHEMA_VERSION,
  DISPATCHER_MIGRATION_LOCK_SQL, DISPATCHER_SCHEMA_SQL } from '../../lib/dispatcher/store.mjs';

const databaseUrl = process.env.DISPATCHER_TEST_DATABASE_URL;

test('dispatcher-v1 additive PostgreSQL migration', async t => {
  assert.ok(databaseUrl, 'Set DISPATCHER_TEST_DATABASE_URL to an isolated PostgreSQL test instance');
  const client = new pg.Client({ connectionString: databaseUrl });
  const schema = `dispatcher_test_${randomBytes(8).toString('hex')}`;
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE turns (
      org_id TEXT NOT NULL, id TEXT NOT NULL, ts BIGINT NOT NULL, row JSONB NOT NULL,
      PRIMARY KEY(org_id,id))`);
    await client.query(`INSERT INTO turns VALUES ('org','legacy',1000,'{"attempt":{"outcome":"completed"}}')`);
    const original = (await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns')).rows;
    await t.test('DDL rolls back atomically when interrupted', async () => {
      await client.query('BEGIN');
      await client.query(DISPATCHER_MIGRATION_LOCK_SQL);
      await client.query(DISPATCHER_SCHEMA_SQL);
      await client.query('ROLLBACK');
      assert.equal((await client.query("SELECT to_regclass('dispatcher_attempts') AS name")).rows[0].name, null);
      assert.deepEqual((await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns')).rows, original);
    });
    await t.test('repeated DDL preserves legacy IDs/raw hashes and null links', async () => {
      for (let run = 0; run < 2; run++) {
        await client.query('BEGIN');
        await client.query(DISPATCHER_MIGRATION_LOCK_SQL);
        await client.query(DISPATCHER_SCHEMA_SQL);
        await client.query('COMMIT');
      }
      assert.deepEqual((await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns')).rows, original);
      const links = (await client.query('SELECT execution_attempt_id,execution_generation,execution_segment_id FROM turns')).rows[0];
      assert.deepEqual(Object.values(links), [null, null, null]);
      assert.equal((await client.query('SELECT count(*)::int AS count FROM dispatcher_migrations')).rows[0].count, 0);
      assert.equal(DISPATCHER_MIGRATION_ID, 'dispatcher-v1');
      assert.equal(DISPATCHER_SCHEMA_VERSION, 1);
    });
    await t.test('turn links reject missing generation, dangling segment and absent attempt', async () => {
      await assert.rejects(client.query("UPDATE turns SET execution_generation=1"), { code: '23514' });
      await assert.rejects(client.query("UPDATE turns SET execution_segment_id='unbound'"), { code: '23514' });
      await assert.rejects(client.query("UPDATE turns SET execution_attempt_id='missing'"), { code: '23514' });
      await assert.rejects(client.query("UPDATE turns SET execution_attempt_id='missing',execution_generation=1"), { code: '23503' });
    });
    await client.query("INSERT INTO dispatcher_policies VALUES ('org','p1','hash','{}')");
    await client.query("INSERT INTO dispatcher_snapshots VALUES ('org','s1','hash','p1',1000,'{}')");
    await client.query("INSERT INTO dispatcher_decisions VALUES ('org','d1','project','s1','p1',1000,'{}')");
    const insertAttempt = (id, card, key, token) => client.query(`INSERT INTO dispatcher_attempts
      (org_id,id,project,card,card_revision,decision_id,lease_id,generation,idempotency_key,request_hash,launch_token,state,row)
      VALUES ('org',$1,'project',$2,1,'d1','l1',1,$3,'hash',$4,'reserved','{}')`, [id, card, key, token]);
    await insertAttempt('a1', 1, 'key1', 'launch1');
    await t.test('unique admission identities and active card prevent duplicate reservations', async () => {
      await assert.rejects(insertAttempt('a2', 1, 'key2', 'launch2'), { code: '23505' });
      await assert.rejects(insertAttempt('a2', 2, 'key1', 'launch2'), { code: '23505' });
      await assert.rejects(insertAttempt('a2', 2, 'key2', 'launch1'), { code: '23505' });
      await client.query("UPDATE dispatcher_attempts SET state='failed' WHERE id='a1'");
      await insertAttempt('a2', 1, 'key2', 'launch2');
      await assert.rejects(insertAttempt('a3', 3, 'key1', 'launch3'), { code: '23505' });
    });
    await t.test('authenticated links can reference an attempt only in the same organization', async () => {
      await client.query("UPDATE turns SET execution_attempt_id='a1',execution_generation=1");
      await assert.rejects(client.query(`INSERT INTO turns VALUES
        ('other','turn',1000,'{}','a1',1,NULL)`), { code: '23503' });
      assert.deepEqual((await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns')).rows, original);
    });
  } finally {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await client.end();
  }
});
