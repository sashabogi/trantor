import { DISPATCHER_MIGRATION_ID, DISPATCHER_MIGRATION_LOCK_SQL,
  DISPATCHER_SCHEMA_VERSION } from './store.mjs';

export function legacyAttemptProjection(turn) {
  return { provenance: 'legacy', executionAttemptId: turn.execution_attempt_id ?? null,
    generation: turn.execution_generation == null ? null : Number(turn.execution_generation),
    segmentId: turn.execution_segment_id ?? null, acceptance: null };
}

// One committed batch is one checkpoint. Late v1 rows use legacyAttemptProjection on read, even behind the cursor.
export async function backfillAttempts({ transaction, batchSize = 1000, nowMs = Date.now() }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError('backfill batch size must be between 1 and 1000');
  }
  return transaction(async client => {
    await client.query(DISPATCHER_MIGRATION_LOCK_SQL);
    const previous = (await client.query('SELECT checkpoint,completed_at_ms FROM dispatcher_migrations WHERE id=$1',
      [DISPATCHER_MIGRATION_ID])).rows[0];
    if (previous?.completed_at_ms != null) return { ...previous.checkpoint, complete: true };
    const checkpoint = previous?.checkpoint || { lastKey: null, scanned: 0 };
    const rows = (await client.query(`SELECT org_id,id,md5(row::text) AS raw_hash,
      execution_attempt_id,execution_generation,execution_segment_id FROM turns
      WHERE ($1::text IS NULL OR (org_id COLLATE "C",id COLLATE "C") > ($1 COLLATE "C",$2 COLLATE "C"))
      ORDER BY org_id COLLATE "C",id COLLATE "C" LIMIT $3`,
    [checkpoint.lastKey?.orgId ?? null, checkpoint.lastKey?.id ?? null, batchSize])).rows;
    if (rows.length) {
      await client.query(`INSERT INTO dispatcher_legacy_turns(org_id,id,raw_hash,provenance,row)
        SELECT org_id,id,raw_hash,'legacy',projection FROM jsonb_to_recordset($1::jsonb)
          AS r(org_id text,id text,raw_hash text,projection jsonb)
        ON CONFLICT(org_id,id) DO NOTHING`,
      [JSON.stringify(rows.map(row => ({ ...row, projection: legacyAttemptProjection(row) })))]);
    }
    const complete = rows.length < batchSize;
    const last = rows.at(-1);
    const next = { lastKey: last ? { orgId: last.org_id, id: last.id } : checkpoint.lastKey,
      scanned: checkpoint.scanned + rows.length };
    if (complete) {
      const result = (await client.query(`SELECT count(*)::bigint AS count,
        count(*) FILTER (WHERE t.id IS NULL OR p.raw_hash <> md5(t.row::text))::bigint AS changed
        FROM dispatcher_legacy_turns p LEFT JOIN turns t USING(org_id,id)`)).rows[0];
      if (Number(result.changed) !== 0 || Number(result.count) !== next.scanned) {
        throw new Error('dispatcher legacy backfill conservation mismatch');
      }
    }
    await client.query(`INSERT INTO dispatcher_migrations(id,schema_version,checkpoint,completed_at_ms)
      VALUES($1,$2,$3,$4) ON CONFLICT(id) DO UPDATE SET schema_version=EXCLUDED.schema_version,
      checkpoint=EXCLUDED.checkpoint,completed_at_ms=EXCLUDED.completed_at_ms`,
    [DISPATCHER_MIGRATION_ID, DISPATCHER_SCHEMA_VERSION, next, complete ? nowMs : null]);
    return { ...next, complete };
  }, { isolation: 'serializable' });
}
