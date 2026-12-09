import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { canonicalHash, currentEvidence } from '../../lib/dispatcher/snapshot.mjs';
import { PACING_PREVIOUS_SQL } from '../../lib/dispatcher/operations.mjs';
import { pgTest as test, postgresConnection } from './pg-fixture.mjs';

const REVISIONS = 20_000;
const KEYS = [['account', 'a1'], ['machine', 'm1'], ['machine', 'm2'], ['seat', 's1'], ['seat', 's2'], ['seat', 's3']];

async function fixture(t) {
  const connection = await postgresConnection();
  const schema = `scale_${randomBytes(8).toString('hex')}`;
  const admin = new pg.Pool(connection);
  await admin.query(`CREATE SCHEMA ${schema}`);
  const pool = new pg.Pool({ ...connection, options: `-c search_path=${schema}` });
  t.after(async () => { await pool.end(); await admin.query(`DROP SCHEMA ${schema} CASCADE`); await admin.end(); });
  const durableStore = new PgStore({ pool });
  await durableStore.init();
  await durableStore.upsertIdentity('local', { pubkey: 'owner', kind: 'human', scopes: [{ project: '*', role: 'owner' }] });
  await migrateDispatcher({ store: durableStore });
  return pool;
}

// Older revisions carry a stale hash on purpose: only the newest row of a key may ever be returned.
async function seed(pool, [kind, id], { expiresAtMs = 20_000, observedAtMs = 9_000 } = {}) {
  await pool.query(`INSERT INTO dispatcher_evidence
    (org_id,kind,id,revision,source,source_ref,observed_at_ms,expires_at_ms,registered_by,registered_at_ms,hash,row)
    SELECT 'local',$1,$2,n,'test','ref',1000,2000000,'owner',1000,'stale',jsonb_build_object('n',n)
    FROM generate_series(1,$3::int) n`, [kind, id, REVISIONS - 1]);
  const row = { n: REVISIONS, key: `${kind}:${id}` };
  await pool.query(`INSERT INTO dispatcher_evidence
    (org_id,kind,id,revision,source,source_ref,observed_at_ms,expires_at_ms,registered_by,registered_at_ms,hash,row)
    VALUES('local',$1,$2,$3,'test','ref',$4,$5,'owner',1000,$6,$7)`,
    [kind, id, REVISIONS, observedAtMs, expiresAtMs, canonicalHash(row), row]);
}

function largestNode(plan) {
  const own = Number(plan['Actual Rows'] || 0) * Number(plan['Actual Loops'] || 1);
  return Math.max(own, ...(plan.Plans || []).map(largestNode));
}

test('current evidence reads the newest revision per key without walking every stored revision', async t => {
  const pool = await fixture(t);
  for (const key of KEYS.slice(0, 4)) await seed(pool, key);
  await seed(pool, KEYS[4], { expiresAtMs: 9_500 });      // newest revision already expired
  await seed(pool, KEYS[5], { observedAtMs: 15_000 });    // newest revision observed in the future
  await pool.query('ANALYZE dispatcher_evidence');

  const statements = [];
  const client = { query: (sql, params) => { statements.push([sql, params]); return pool.query(sql, params); } };
  const records = await currentEvidence(client, 'local', 10_001);

  assert.deepEqual(records.map(r => [r.kind, r.id, Number(r.revision)]),
    KEYS.slice(0, 4).map(([kind, id]) => [kind, id, REVISIONS]), 'newest revision of each live key, in key order');
  assert.deepEqual(await currentEvidence(pool, 'another-org', 10_001), [], 'another org sees nothing');

  // Timing would flake under load, so count rows instead: no plan node may touch more than a few rows per key.
  assert.equal(statements.length, 1);
  const [sql, params] = statements[0];
  const explained = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
  const touched = largestNode(explained.rows[0]['QUERY PLAN'][0].Plan);
  assert.ok(touched <= KEYS.length * 4, `a plan node handled ${touched} rows for ${KEYS.length} keys of ${REVISIONS} revisions each`);
});

test('current evidence on an empty table is empty', async t => {
  const pool = await fixture(t);
  assert.deepEqual(await currentEvidence(pool, 'local', 10_001), []);
});

test('the pacing lookup finds an account\'s newest sample without scanning the audit log', async t => {
  const pool = await fixture(t);
  await pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','e'||n,n,jsonb_build_object('action','evidence-registered','n',n) FROM generate_series(1,60000) n`);
  await pool.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row)
    SELECT 'local','p'||n,n,jsonb_build_object('action','pacing-sample','accountId','acct-'||(n%20),'atMs',n)
    FROM generate_series(1,2000) n`);
  await pool.query('ANALYZE dispatcher_audit');

  const found = (await pool.query(PACING_PREVIOUS_SQL, ['local', 'acct-7'])).rows[0].row;
  assert.deepEqual([found.accountId, found.atMs], ['acct-7', 1987], 'the newest sample of that account');
  assert.equal((await pool.query(PACING_PREVIOUS_SQL, ['local', 'acct-none'])).rows.length, 0);

  const explained = await pool.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${PACING_PREVIOUS_SQL}`, ['local', 'acct-7']);
  const touched = largestNode(explained.rows[0]['QUERY PLAN'][0].Plan);
  assert.ok(touched <= 100, `a plan node handled ${touched} rows of a 62000 row log`);
});
