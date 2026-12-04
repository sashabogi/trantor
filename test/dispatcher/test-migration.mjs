import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freePort } from '../lib/test-hub.mjs';
import pg from 'pg';
import { DISPATCHER_MIGRATION_ID, DISPATCHER_SCHEMA_VERSION,
  DISPATCHER_MIGRATION_LOCK_SQL, DISPATCHER_SCHEMA_SQL, createDispatcherStore } from '../../lib/dispatcher/store.mjs';
import { backfillAttempts, legacyAttemptProjection } from '../../lib/dispatcher/migrate-attempts.mjs';

async function migrationDatabase(t) {
  const configured = process.env.DISPATCHER_TEST_DATABASE_URL || process.env.RELAY_TEST_PG_URL;
  if (configured) return configured;
  for (const binary of ['postgres', 'initdb', 'pg_ctl']) {
    const probe = spawnSync(binary, ['--version'], { encoding: 'utf8' });
    if (probe.error?.code === 'ENOENT') {
      t.skip(`Live PostgreSQL migration skipped: ${binary} missing from PATH; install PostgreSQL server binaries or set DISPATCHER_TEST_DATABASE_URL`);
      return null;
    }
    assert.equal(probe.status, 0, `${binary} failed: ${probe.error?.message || probe.stderr}`);
  }
  const output = fileURLToPath(new URL('../../.agent-bus-out/', import.meta.url));
  mkdirSync(output, { recursive: true });
  const cluster = mkdtempSync(join(output, 'dispatcher-migration-'));
  const data = join(cluster, 'pg-data');
  t.after(() => {
    if (existsSync(join(data, 'postmaster.pid'))) {
      execFileSync('pg_ctl', ['-D', data, '-w', '-m', 'fast', 'stop'], { stdio: 'pipe' });
    }
    rmSync(cluster, { recursive: true, force: true });
  });
  execFileSync('initdb', ['-D', data, '-U', 'trantor', '-A', 'trust', '--no-locale', '-E', 'UTF8'], { stdio: 'pipe' });
  const port = await freePort();
  execFileSync('pg_ctl', ['-D', data, '-o', `-h 127.0.0.1 -p ${port} -k ''`,
    '-l', join(cluster, 'pg.log'), '-w', 'start'], { stdio: 'pipe' });
  return `postgres://trantor@127.0.0.1:${port}/postgres`;
}

test('dispatcher-v1 additive PostgreSQL migration', async t => {
  const databaseUrl = await migrationDatabase(t);
  if (!databaseUrl) return;
  const client = new pg.Client({ connectionString: databaseUrl });
  const schema = `dispatcher_test_${randomBytes(8).toString('hex')}`;
  await client.connect();
  try {
    await client.query(`CREATE SCHEMA ${schema}`);
    await client.query(`SET search_path TO ${schema}`);
    await client.query(`CREATE TABLE turns (
      org_id TEXT NOT NULL, id TEXT NOT NULL, ts BIGINT NOT NULL, row JSONB NOT NULL,
      PRIMARY KEY(org_id,id))`);
    await client.query('CREATE TABLE identities(pubkey TEXT PRIMARY KEY, org_id TEXT NOT NULL)');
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
    const transaction = async operation => {
      await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
      try {
        const result = await operation(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    };
    await t.test('verifier grants reject identities from another organization and invalid job states', async () => {
      await client.query("INSERT INTO identities VALUES ('verifier','org'),('foreign-verifier','other')");
      const grant = identity => client.query(`INSERT INTO dispatcher_verifier_grants
        VALUES ('org','grant',$1,'project','host','["drill"]',90000,'owner',NULL,1,'{}')`, [identity]);
      await assert.rejects(grant('foreign-verifier'), { code: '23503' });
      await grant('verifier');
      const job = (id, state) => client.query(`INSERT INTO dispatcher_verification_jobs
        (org_id,id,project,attempt_id,artifact_hash,card_revision,drill_spec_id,registry_hash,probe_ids,
          state,created_at_ms,updated_at_ms,row)
        VALUES('org',$1,'project','a1','artifact',1,'drill','registry','[]',$2,1000,1000,'{}')`, [id, state]);
      await assert.rejects(job('invalid', 'running'), { code: '23514' });
      await assert.rejects(job('invalid', 'passed'), { code: '23514' });
      await job('job', 'queued');
      await assert.rejects(job('duplicate', 'queued'), { code: '23505' });
      await transaction(async c => {
        await c.query(`INSERT INTO dispatcher_acceptances(org_id,id,attempt_id,row,job_id)
          VALUES('org','acceptance','a1','{}','job')`);
        await c.query(`UPDATE dispatcher_verification_jobs SET state='passed',result_hash='result',
          acceptance_id='acceptance' WHERE id='job'`);
      });
      await assert.rejects(client.query("UPDATE dispatcher_verification_jobs SET result_hash='changed' WHERE id='job'"), { code: '23514' });
    });
    await t.test('generation history and poison outbox history survive new commands', async () => {
      await client.query(`INSERT INTO dispatcher_attempt_generations VALUES('org','a1',1,'launch1',true,'{}')`);
      await assert.rejects(client.query(`INSERT INTO dispatcher_attempt_generations
        VALUES('org','a1',2,'launch1',false,'{}')`), { code: '23505' });
      const command = (id, state) => client.query(`INSERT INTO dispatcher_outbox
        VALUES('org',$1,'a1',1,'launch1','observe',$2,0,1000,NULL,NULL,NULL,'hash','{}')`, [id, state]);
      await command('poison', 'poison');
      await command('repair', 'ready');
      await assert.rejects(command('duplicate', 'ready'), { code: '23505' });
      assert.equal((await client.query('SELECT count(*)::int AS n FROM dispatcher_outbox')).rows[0].n, 2);
    });
    await t.test('backfill checkpoints roll back, resume, and preserve raw telemetry and null acceptance', async () => {
      await client.query(`INSERT INTO turns(org_id,id,ts,row)
        SELECT 'org','turn-' || n,1000,jsonb_build_object('n',n) FROM generate_series(1,4) n`);
      const before = (await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns ORDER BY org_id,id')).rows;
      const interrupted = operation => transaction(async c => { await operation(c); throw new Error('interrupted'); });
      await assert.rejects(backfillAttempts({ transaction: interrupted, batchSize: 2 }), /interrupted/);
      assert.equal((await client.query('SELECT count(*)::int AS n FROM dispatcher_legacy_turns')).rows[0].n, 0);
      const first = await backfillAttempts({ transaction, batchSize: 2 });
      assert.equal(first.scanned, 2);
      assert.equal(first.complete, false);
      let result;
      do { result = await backfillAttempts({ transaction, batchSize: 2, nowMs: 2000 }); } while (!result.complete);
      assert.equal(result.scanned, 5);
      assert.deepEqual(await backfillAttempts({ transaction }), result);
      assert.deepEqual((await client.query('SELECT org_id,id,md5(row::text) AS hash FROM turns ORDER BY org_id,id')).rows, before);
      const projections = (await client.query('SELECT row FROM dispatcher_legacy_turns')).rows;
      assert.ok(projections.every(p => p.row.provenance === 'legacy' && p.row.acceptance === null));
      assert.deepEqual(legacyAttemptProjection({}), { provenance: 'legacy', executionAttemptId: null,
        generation: null, segmentId: null, acceptance: null });
    });
    await t.test('transaction wrapper sets lock/timeouts and keeps admission closed until recovery', async () => {
      const store = createDispatcherStore({ pool: client, transaction });
      assert.equal(store.isReady('org'), false);
      store.markRecovered('org');
      assert.equal(store.isReady('org'), true);
      assert.equal(store.isReady('other'), false);
      await store.locked('org', async c => {
        assert.equal((await c.query('SHOW lock_timeout')).rows[0].lock_timeout, '250ms');
        assert.equal((await c.query('SHOW statement_timeout')).rows[0].statement_timeout, '750ms');
        await store.audit(c, 'org', { atMs: 2000, action: 'test' });
      });
      const failing = createDispatcherStore({ pool: client, transaction: async () => { throw Object.assign(new Error('offline'), { code: '08006' }); } });
      failing.markRecovered('org');
      await assert.rejects(failing.locked('org', () => {}), /offline/);
      assert.equal(failing.isReady('org'), false);
    });
  } finally {
    try {
      await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    } finally {
      await client.end();
    }
  }
});
