#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { PgStore } from '../lib/store-pg.mjs';
import { DISPATCHER_MIGRATION_ID, DISPATCHER_MIGRATION_LOCK_SQL,
  DISPATCHER_SCHEMA_SQL, DISPATCHER_SCHEMA_VERSION } from '../lib/dispatcher/store.mjs';
import { backfillAttempts } from '../lib/dispatcher/migrate-attempts.mjs';
import { DISPATCHER_INTEGRATION_SQL } from '../lib/store-contract.mjs';

export async function migrateDispatcher({ store, batchSize = 1000, onCheckpoint = () => {} }) {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) {
    throw new RangeError('batch size must be between 1 and 1000');
  }
  const transaction = store.transaction.bind(store);
  await transaction(async client => {
    await client.query(DISPATCHER_MIGRATION_LOCK_SQL);
    await client.query(DISPATCHER_SCHEMA_SQL);
    await client.query(DISPATCHER_INTEGRATION_SQL);
    await client.query(`INSERT INTO dispatcher_migrations(id,schema_version,checkpoint,completed_at_ms)
      VALUES($1,$2,$3,NULL) ON CONFLICT(id) DO NOTHING`,
    [DISPATCHER_MIGRATION_ID, DISPATCHER_SCHEMA_VERSION, { lastKey: null, scanned: 0 }]);
  });
  let checkpoint;
  do {
    checkpoint = await backfillAttempts({ transaction, batchSize });
    await onCheckpoint(checkpoint);
  } while (!checkpoint.complete);
  return checkpoint;
}

async function main() {
  const { values } = parseArgs({ options: { 'batch-size': { type: 'string', default: '1000' },
    help: { type: 'boolean', default: false } } });
  if (values.help) {
    process.stdout.write('Usage: node bin/migrate-dispatcher.mjs [--batch-size 1..1000]\nUses RELAY_DATABASE_URL or DATABASE_URL for an initialized PostgreSQL hub.\n');
    return;
  }
  const url = process.env.RELAY_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('RELAY_DATABASE_URL or DATABASE_URL is required');
  const { default: pg } = await import('pg');
  const pool = new pg.Pool({ connectionString: url });
  try {
    await migrateDispatcher({ store: new PgStore({ pool }), batchSize: Number(values['batch-size']),
      onCheckpoint: checkpoint => process.stdout.write(`${JSON.stringify(checkpoint)}\n`) });
  } finally { await pool.end(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { process.stderr.write(`Dispatcher migration failed: ${error.message}\n`); process.exitCode = 1; });
}
