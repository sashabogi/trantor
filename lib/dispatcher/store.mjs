export const DISPATCHER_MIGRATION_ID = 'dispatcher-v1';
export const DISPATCHER_SCHEMA_VERSION = 1;

// The integration runner owns BEGIN/COMMIT and holds this transaction lock through all DDL.
export const DISPATCHER_MIGRATION_LOCK_SQL = "SELECT pg_advisory_xact_lock(hashtextextended('dispatcher-v1', 0))";
export const DISPATCHER_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS dispatcher_migrations (
  id TEXT PRIMARY KEY,
  schema_version INTEGER NOT NULL CHECK (schema_version > 0),
  checkpoint JSONB NOT NULL,
  completed_at_ms BIGINT
);
CREATE TABLE IF NOT EXISTS dispatcher_policies (
  org_id TEXT NOT NULL, version TEXT NOT NULL, hash TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, version)
);
CREATE TABLE IF NOT EXISTS dispatcher_snapshots (
  org_id TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL,
  policy_version TEXT NOT NULL, as_of_ms BIGINT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, policy_version) REFERENCES dispatcher_policies(org_id, version)
);
CREATE TABLE IF NOT EXISTS dispatcher_decisions (
  org_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL,
  snapshot_id TEXT NOT NULL, policy_version TEXT NOT NULL, created_at_ms BIGINT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, snapshot_id) REFERENCES dispatcher_snapshots(org_id, id),
  FOREIGN KEY (org_id, policy_version) REFERENCES dispatcher_policies(org_id, version)
);
CREATE TABLE IF NOT EXISTS dispatcher_attempts (
  org_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, card BIGINT NOT NULL,
  card_revision BIGINT NOT NULL CHECK (card_revision >= 0),
  decision_id TEXT NOT NULL, lease_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0),
  idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, launch_token TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reserved','launching','running','awaiting_acceptance',
    'stopping','reconciling','paused','accepted','failed','cancelled','expired')),
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  UNIQUE (org_id, project, idempotency_key), UNIQUE (org_id, launch_token),
  FOREIGN KEY (org_id, decision_id) REFERENCES dispatcher_decisions(org_id, id)
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatcher_attempts_active_card
  ON dispatcher_attempts(org_id, project, card)
  WHERE state NOT IN ('accepted','failed','cancelled','expired');
CREATE TABLE IF NOT EXISTS dispatcher_leases (
  org_id TEXT NOT NULL, id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0),
  state TEXT NOT NULL CHECK (state IN ('held','quarantined','reconciled','released')),
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE TABLE IF NOT EXISTS dispatcher_claims (
  org_id TEXT NOT NULL, id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0), repo_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('seat','file','tree','port','service','machine-slot')),
  key TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('read','write')),
  state TEXT NOT NULL CHECK (state IN ('held','quarantined')),
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE INDEX IF NOT EXISTS dispatcher_claims_resource ON dispatcher_claims(org_id, kind, key);
CREATE TABLE IF NOT EXISTS dispatcher_usage (
  org_id TEXT NOT NULL, event_id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  account_id TEXT NOT NULL, request_id TEXT NOT NULL, generation BIGINT NOT NULL CHECK (generation > 0),
  row JSONB NOT NULL, PRIMARY KEY (org_id, event_id),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE TABLE IF NOT EXISTS dispatcher_acceptances (
  org_id TEXT NOT NULL, id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE TABLE IF NOT EXISTS dispatcher_outbox (
  org_id TEXT NOT NULL, id TEXT NOT NULL, attempt_id TEXT NOT NULL,
  generation BIGINT NOT NULL CHECK (generation > 0), launch_token TEXT NOT NULL,
  command TEXT NOT NULL CHECK (command IN ('launch','observe','stop')),
  state TEXT NOT NULL CHECK (state IN ('ready','claimed','complete','poison')),
  delivery_count INTEGER NOT NULL CHECK (delivery_count >= 0), next_at_ms BIGINT NOT NULL,
  claimed_by TEXT, claim_expires_at_ms BIGINT, last_error TEXT, payload_hash TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  UNIQUE (org_id, launch_token, command),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE INDEX IF NOT EXISTS dispatcher_outbox_ready ON dispatcher_outbox(state, next_at_ms);
CREATE TABLE IF NOT EXISTS dispatcher_scheduling (
  org_id TEXT PRIMARY KEY, revision BIGINT NOT NULL CHECK (revision >= 0),
  admissions BIGINT NOT NULL CHECK (admissions >= 0), row JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatcher_audit (
  org_id TEXT NOT NULL, id TEXT NOT NULL, at_ms BIGINT NOT NULL, row JSONB NOT NULL,
  PRIMARY KEY (org_id, id)
);
ALTER TABLE turns ADD COLUMN IF NOT EXISTS execution_attempt_id TEXT;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS execution_generation BIGINT;
ALTER TABLE turns ADD COLUMN IF NOT EXISTS execution_segment_id TEXT;
CREATE INDEX IF NOT EXISTS turns_execution_attempt ON turns(org_id, execution_attempt_id, ts);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'turns_execution_link'
    AND conrelid = 'turns'::regclass) THEN
    ALTER TABLE turns ADD CONSTRAINT turns_execution_link CHECK (
      (execution_attempt_id IS NULL AND execution_generation IS NULL AND execution_segment_id IS NULL)
      OR (execution_attempt_id IS NOT NULL AND execution_generation IS NOT NULL AND execution_generation > 0)
    );
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'turns_execution_attempt_fk'
    AND conrelid = 'turns'::regclass) THEN
    ALTER TABLE turns ADD CONSTRAINT turns_execution_attempt_fk
      FOREIGN KEY (org_id, execution_attempt_id) REFERENCES dispatcher_attempts(org_id, id);
  END IF;
END $$;
`;
