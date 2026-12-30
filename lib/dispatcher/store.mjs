import { randomUUID } from 'node:crypto';
import { observeDiagnosticSteps } from '../hub-diagnostics.mjs';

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
CREATE TABLE IF NOT EXISTS dispatcher_locks (
  org_id TEXT PRIMARY KEY, revision BIGINT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatcher_control (
  org_id TEXT NOT NULL, scope TEXT NOT NULL, enabled BOOLEAN NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY(org_id, scope)
);
CREATE TABLE IF NOT EXISTS dispatcher_escrow_reservations (
  org_id TEXT NOT NULL, override_id TEXT NOT NULL, account_id TEXT NOT NULL,
  window_id TEXT NOT NULL, unit TEXT NOT NULL, amount BIGINT NOT NULL CHECK(amount >= 0),
  row JSONB NOT NULL, PRIMARY KEY(org_id,override_id)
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
  command TEXT NOT NULL CHECK (command IN ('launch','resume','observe','stop')),
  state TEXT NOT NULL CHECK (state IN ('ready','claimed','complete','poison')),
  delivery_count INTEGER NOT NULL CHECK (delivery_count >= 0), next_at_ms BIGINT NOT NULL,
  claimed_by TEXT, claim_expires_at_ms BIGINT, last_error TEXT, payload_hash TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY (org_id, id),
  FOREIGN KEY (org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
ALTER TABLE dispatcher_outbox DROP CONSTRAINT IF EXISTS dispatcher_outbox_command_check;
ALTER TABLE dispatcher_outbox ADD CONSTRAINT dispatcher_outbox_command_check
  CHECK (command IN ('launch','resume','observe','stop'));
ALTER TABLE dispatcher_outbox DROP CONSTRAINT IF EXISTS dispatcher_outbox_org_id_launch_token_command_key;
CREATE UNIQUE INDEX IF NOT EXISTS dispatcher_outbox_active_command
  ON dispatcher_outbox(org_id, launch_token, command) WHERE state IN ('ready','claimed');
CREATE INDEX IF NOT EXISTS dispatcher_outbox_ready ON dispatcher_outbox(state, next_at_ms);
ALTER TABLE dispatcher_outbox ADD COLUMN IF NOT EXISTS observe_only BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE dispatcher_outbox ADD COLUMN IF NOT EXISTS unresolved_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE dispatcher_outbox ADD COLUMN IF NOT EXISTS claim_sequence BIGINT NOT NULL DEFAULT 0;
ALTER TABLE dispatcher_outbox ADD COLUMN IF NOT EXISTS not_started_proof JSONB;
CREATE TABLE IF NOT EXISTS dispatcher_scheduling (
  org_id TEXT PRIMARY KEY, revision BIGINT NOT NULL CHECK (revision >= 0),
  admissions BIGINT NOT NULL CHECK (admissions >= 0), row JSONB NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatcher_audit (
  org_id TEXT NOT NULL, id TEXT NOT NULL, at_ms BIGINT NOT NULL, row JSONB NOT NULL,
  PRIMARY KEY (org_id, id)
);
-- newest row of one action without scanning the whole log (#15196)
CREATE INDEX IF NOT EXISTS dispatcher_audit_action_recent ON dispatcher_audit(org_id, (row->>'action'), at_ms DESC);
-- monotonic per-org rollout audit sequence so pruning never regresses ordering (#15199)
ALTER TABLE dispatcher_locks ADD COLUMN IF NOT EXISTS audit_sequence BIGINT NOT NULL DEFAULT 0;
INSERT INTO dispatcher_locks(org_id, revision, audit_sequence)
  SELECT org_id, 0, COALESCE(MAX((row->>'sequence')::bigint), 0)
  FROM dispatcher_audit
  WHERE row ? 'sequence' AND (row->>'sequence') ~ '^[0-9]+$'
  GROUP BY org_id
ON CONFLICT(org_id) DO UPDATE
  SET audit_sequence = GREATEST(dispatcher_locks.audit_sequence, EXCLUDED.audit_sequence);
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
CREATE TABLE IF NOT EXISTS dispatcher_attempt_generations (
  org_id TEXT NOT NULL, attempt_id TEXT NOT NULL, generation BIGINT NOT NULL CHECK (generation > 0),
  launch_token TEXT NOT NULL, fenced BOOLEAN NOT NULL DEFAULT FALSE, row JSONB NOT NULL,
  PRIMARY KEY(org_id, attempt_id, generation), UNIQUE(org_id, launch_token),
  FOREIGN KEY(org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id)
);
CREATE TABLE IF NOT EXISTS dispatcher_window_balances (
  org_id TEXT NOT NULL, account_id TEXT NOT NULL, window_id TEXT NOT NULL,
  revision BIGINT NOT NULL CHECK (revision > 0), row JSONB NOT NULL,
  PRIMARY KEY(org_id, account_id, window_id)
);
CREATE TABLE IF NOT EXISTS dispatcher_breakers (
  org_id TEXT NOT NULL, id TEXT NOT NULL, scope_hash TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY(org_id, id), UNIQUE(org_id, scope_hash)
);
CREATE TABLE IF NOT EXISTS dispatcher_account_bindings (
  org_id TEXT NOT NULL, seat_id TEXT NOT NULL, revision BIGINT NOT NULL CHECK (revision > 0),
  account_id TEXT, frozen BOOLEAN NOT NULL, row JSONB NOT NULL, PRIMARY KEY(org_id, seat_id)
);
CREATE TABLE IF NOT EXISTS dispatcher_account_freezes (
  org_id TEXT NOT NULL, account_id TEXT NOT NULL, reason TEXT NOT NULL, row JSONB NOT NULL,
  PRIMARY KEY(org_id, account_id)
);
CREATE TABLE IF NOT EXISTS dispatcher_binding_liabilities (
  org_id TEXT NOT NULL, id TEXT NOT NULL, lease_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('held','settled')), row JSONB NOT NULL,
  PRIMARY KEY(org_id,id), FOREIGN KEY(org_id,lease_id) REFERENCES dispatcher_leases(org_id,id)
);
CREATE TABLE IF NOT EXISTS dispatcher_reconciliations (
  org_id TEXT NOT NULL, id TEXT NOT NULL, evidence_hash TEXT NOT NULL, row JSONB NOT NULL,
  PRIMARY KEY(org_id,id)
);
CREATE TABLE IF NOT EXISTS dispatcher_account_binding_repairs (
  org_id TEXT NOT NULL, id TEXT NOT NULL, seat_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('reconciling','applied','expired','conflicted')),
  expires_at_ms BIGINT NOT NULL, row JSONB NOT NULL, PRIMARY KEY(org_id, id),
  FOREIGN KEY(org_id, seat_id) REFERENCES dispatcher_account_bindings(org_id, seat_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatcher_binding_repair_active
  ON dispatcher_account_binding_repairs(org_id, seat_id) WHERE state='reconciling';
CREATE TABLE IF NOT EXISTS dispatcher_budget_asks (
  org_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, attempt_id TEXT NOT NULL,
  generation BIGINT NOT NULL, stop_episode TEXT NOT NULL, expires_at_ms BIGINT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('stopping','pending','approved','stopped','expired','superseded')),
  row JSONB NOT NULL, PRIMARY KEY(org_id, id), UNIQUE(org_id, attempt_id, generation, stop_episode),
  FOREIGN KEY(org_id, attempt_id, generation)
    REFERENCES dispatcher_attempt_generations(org_id, attempt_id, generation)
);
CREATE TABLE IF NOT EXISTS dispatcher_idempotency (
  org_id TEXT NOT NULL, project TEXT NOT NULL, route TEXT NOT NULL, key TEXT NOT NULL,
  request_hash TEXT NOT NULL, response JSONB NOT NULL, created_at_ms BIGINT NOT NULL,
  PRIMARY KEY(org_id, project, route, key)
);
CREATE UNIQUE INDEX IF NOT EXISTS identities_org_pubkey ON identities(org_id, pubkey);
CREATE TABLE IF NOT EXISTS dispatcher_bridge_grants (
  org_id TEXT NOT NULL, grant_id TEXT NOT NULL, approved_by TEXT NOT NULL,
  expires_at_ms BIGINT, revoked_at_ms BIGINT, row JSONB NOT NULL,
  PRIMARY KEY(org_id, grant_id),
  FOREIGN KEY(org_id, approved_by) REFERENCES identities(org_id, pubkey)
);
CREATE TABLE IF NOT EXISTS dispatcher_shadow_grants (
  org_id TEXT NOT NULL, grant_id TEXT NOT NULL, approved_by TEXT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY(org_id, grant_id),
  FOREIGN KEY(org_id, approved_by) REFERENCES identities(org_id, pubkey)
);
CREATE TABLE IF NOT EXISTS dispatcher_evidence (
  org_id TEXT NOT NULL, kind TEXT NOT NULL, id TEXT NOT NULL, revision BIGINT NOT NULL CHECK(revision>0),
  source TEXT NOT NULL, source_ref TEXT NOT NULL, observed_at_ms BIGINT NOT NULL,
  expires_at_ms BIGINT NOT NULL, registered_by TEXT NOT NULL, registered_at_ms BIGINT NOT NULL,
  hash TEXT NOT NULL, row JSONB NOT NULL, PRIMARY KEY(org_id,kind,id,revision),
  FOREIGN KEY(org_id,registered_by) REFERENCES identities(org_id,pubkey),
  CHECK(expires_at_ms>observed_at_ms)
);
ALTER TABLE dispatcher_evidence ADD COLUMN IF NOT EXISTS grant_id TEXT;
CREATE TABLE IF NOT EXISTS dispatcher_verifier_grants (
  org_id TEXT NOT NULL, id TEXT NOT NULL, identity_id TEXT NOT NULL,
  project TEXT NOT NULL, machine TEXT NOT NULL, allowed_drill_spec_ids JSONB NOT NULL,
  expires_at_ms BIGINT NOT NULL, granted_by TEXT NOT NULL, revoked_at_ms BIGINT,
  revision BIGINT NOT NULL CHECK (revision > 0), row JSONB NOT NULL,
  PRIMARY KEY(org_id, id), FOREIGN KEY(org_id, identity_id) REFERENCES identities(org_id, pubkey),
  CHECK (jsonb_typeof(allowed_drill_spec_ids)='array')
);
CREATE INDEX IF NOT EXISTS dispatcher_verifier_identity
  ON dispatcher_verifier_grants(org_id, identity_id, project);
CREATE TABLE IF NOT EXISTS dispatcher_verification_jobs (
  org_id TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, attempt_id TEXT NOT NULL,
  artifact_hash TEXT NOT NULL, tested_sha TEXT, card_revision BIGINT NOT NULL CHECK (card_revision >= 0),
  drill_spec_id TEXT NOT NULL, registry_hash TEXT NOT NULL, probe_ids JSONB NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued','running','stopping','reconciling','passed','failed','cancelled')),
  verifier_grant_id TEXT, grant_revision BIGINT, nonce_hash TEXT, claim_sequence BIGINT,
  lease_expires_at_ms BIGINT, last_beat_ms BIGINT, process_identity JSONB, stop_proof_id TEXT,
  result_hash TEXT, acceptance_id TEXT, created_at_ms BIGINT NOT NULL, updated_at_ms BIGINT NOT NULL,
  row JSONB NOT NULL, PRIMARY KEY(org_id, id),
  FOREIGN KEY(org_id, attempt_id) REFERENCES dispatcher_attempts(org_id, id),
  FOREIGN KEY(org_id, verifier_grant_id) REFERENCES dispatcher_verifier_grants(org_id, id),
  FOREIGN KEY(org_id, acceptance_id) REFERENCES dispatcher_acceptances(org_id, id) DEFERRABLE INITIALLY DEFERRED,
  CHECK (jsonb_typeof(probe_ids)='array'),
  CHECK (state <> 'queued' OR (verifier_grant_id IS NULL AND grant_revision IS NULL AND nonce_hash IS NULL
    AND claim_sequence IS NULL AND lease_expires_at_ms IS NULL AND last_beat_ms IS NULL
    AND process_identity IS NULL AND stop_proof_id IS NULL AND result_hash IS NULL AND acceptance_id IS NULL)),
  CHECK (state <> 'running' OR (verifier_grant_id IS NOT NULL AND grant_revision IS NOT NULL
    AND grant_revision > 0 AND nonce_hash IS NOT NULL AND claim_sequence IS NOT NULL AND claim_sequence > 0
    AND lease_expires_at_ms IS NOT NULL AND last_beat_ms IS NOT NULL AND result_hash IS NULL AND acceptance_id IS NULL)),
  CHECK (state NOT IN ('passed','failed') OR (result_hash IS NOT NULL AND acceptance_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS dispatcher_verification_job_active
  ON dispatcher_verification_jobs(org_id, attempt_id, artifact_hash, card_revision, drill_spec_id, registry_hash)
  WHERE state IN ('queued','running','stopping','reconciling');
ALTER TABLE dispatcher_acceptances ADD COLUMN IF NOT EXISTS job_id TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS dispatcher_acceptance_job ON dispatcher_acceptances(org_id, job_id);
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='dispatcher_acceptance_job_fk'
    AND conrelid='dispatcher_acceptances'::regclass) THEN
    ALTER TABLE dispatcher_acceptances ADD CONSTRAINT dispatcher_acceptance_job_fk
      FOREIGN KEY(org_id, job_id) REFERENCES dispatcher_verification_jobs(org_id, id) DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;
CREATE OR REPLACE FUNCTION dispatcher_verification_result_immutable() RETURNS trigger AS $$
BEGIN
  IF OLD.result_hash IS NOT NULL AND (NEW.result_hash IS DISTINCT FROM OLD.result_hash
    OR NEW.acceptance_id IS DISTINCT FROM OLD.acceptance_id) THEN
    RAISE EXCEPTION 'verification result is immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS dispatcher_verification_result_immutable ON dispatcher_verification_jobs;
CREATE TRIGGER dispatcher_verification_result_immutable BEFORE UPDATE ON dispatcher_verification_jobs
  FOR EACH ROW EXECUTE FUNCTION dispatcher_verification_result_immutable();
CREATE TABLE IF NOT EXISTS dispatcher_legacy_turns (
  org_id TEXT NOT NULL, id TEXT NOT NULL, raw_hash TEXT NOT NULL,
  provenance TEXT NOT NULL CHECK(provenance='legacy'), row JSONB NOT NULL,
  PRIMARY KEY(org_id, id), FOREIGN KEY(org_id, id) REFERENCES turns(org_id, id)
);
`;

export const DISPATCHER_ADMISSION_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

export class DispatcherStoreError extends Error {
  constructor(code, status, cause) {
    super(code, { cause });
    this.code = code;
    this.status = status;
  }
}

// The injected hook owns BEGIN, COMMIT, ROLLBACK and serialization retries; callbacks contain only PG work.
export function createDispatcherStore({ pool, transaction, diagnostics }) {
  if (!pool || !transaction) throw new TypeError('dispatcher requires a PG pool and transaction hook');
  let available = true;
  const recovered = new Set();
  const queues = new Map();
  const holders = new Map();
  const recentHolders = new Map();
  const snapshotHolder = (orgId, recent) => {
    const holder = holders.get(orgId) || (recent && recentHolders.get(orgId));
    return holder ? { ...holder, heldMs: (holder.endedAt ?? Date.now()) - holder.startedAt } : null;
  };
  function busy(orgId, phase, cause, recent = false) {
    const error = new DispatcherStoreError('admission_busy', 503, cause);
    error.contention = { orgId, phase, holder: snapshotHolder(orgId, recent) };
    return error;
  }
  // SQL values and full query text never enter the diagnostic log.
  function queryStep(sql) {
    const text = String(sql?.text || sql || '');
    const verb = text.match(/^\s*(SELECT|INSERT|UPDATE|DELETE|WITH|SET)\b/i)?.[1]?.toLowerCase() || 'query';
    const table = text.match(/\b(?:FROM|INTO|UPDATE)\s+(dispatcher_[a-z_]+|tasks|kv|peers)\b/i)?.[1];
    return `sql.${verb}${table ? '.' + table : ''}`;
  }
  async function runLocked(orgId, operation) {
    let holder;
    try {
      diagnostics?.recordStep("dispatcher.lock.acquire");
      return await transaction(async client => {
        // The transaction hook may retry after rollback; the old attempt no
        // longer owns the advisory lock while this one waits to acquire it.
        if (holder) {
          holder.state = 'retry-released'; holder.endedAt = Date.now();
          recentHolders.set(orgId, holder); holders.delete(orgId); holder = null;
        }
        await client.query("SET LOCAL lock_timeout='250ms'");
        await client.query("SET LOCAL statement_timeout='750ms'");
        await client.query(DISPATCHER_ADMISSION_LOCK_SQL, [`dispatcher:${orgId}`]);
        holder = { pid: client.processID ?? null, startedAt: Date.now(), step: 'dispatcher.lock.revision', state: 'held' };
        holders.set(orgId, holder);
        // SERIALIZABLE snapshots can precede the advisory-lock wait; this write forces a retry of stale snapshots.
        await client.query(`INSERT INTO dispatcher_locks(org_id,revision) VALUES($1,1)
          ON CONFLICT(org_id) DO UPDATE SET revision=dispatcher_locks.revision+1`, [orgId]);
        const started = Date.now();
        diagnostics?.recordStep("dispatcher.lock.operation");
        const scoped = Object.create(client);
        scoped.query = (...args) => {
          holder.step = queryStep(args[0]);
          return client.query(...args);
        };
        const result = await observeDiagnosticSteps(name => { holder.step = name; }, () => operation(scoped));
        if (Date.now() - started > 500) throw busy(orgId, 'operation-budget');
        holder.lastWorkStep = holder.step;
        holder.step = 'dispatcher.lock.commit';
        return result;
      }, { isolation: 'serializable' });
    } catch (error) {
      if (['55P03', '57014', '40001', '40P01'].includes(error.code)) {
        throw busy(orgId, holder ? 'operation-query' : 'acquire', error);
      }
      if (!error.status && !['23503', '23505', '23514'].includes(error.code)) {
        available = false;
        recovered.clear();
      }
      throw error;
    } finally {
      if (holder) {
        holder.endedAt = Date.now(); holder.state = 'released';
        recentHolders.set(orgId, holder);
        if (holders.get(orgId) === holder) holders.delete(orgId);
      }
    }
  }
  async function locked(orgId, operation) {
    const started = Date.now();
    diagnostics?.recordStep("dispatcher.lock.queue");
    const previous = queues.get(orgId);
    const pending = (previous || Promise.resolve()).catch(() => {}).then(() => {
      if (Date.now() - started > 250) throw busy(orgId, 'queue-budget', undefined, !!previous);
      return runLocked(orgId, operation);
    });
    queues.set(orgId, pending);
    try { return await pending; }
    finally { if (queues.get(orgId) === pending) queues.delete(orgId); }
  }
  return {
    pool, locked,
    async contentionDetails(error) {
      const detail = error.contention;
      if (!detail) return 'holder=unknown';
      const local = detail.holder;
      if (local) return `waiting=${detail.phase} holder=local pid=${local.pid ?? 'unknown'} step=${local.step} heldMs=${local.heldMs} state=${local.state}${local.lastWorkStep ? ` lastWorkStep=${local.lastWorkStep}` : ''}`;
      // A different process (including the task-write fence) can own this lock.
      // pg_stat_activity exposes transaction age, NOT exact lock acquisition age.
      if (!pool.idleCount) return `waiting=${detail.phase} holder=sample-unavailable-pool-busy`;
      try {
        const result = await pool.query({ text: `SELECT a.pid, a.query,
          EXTRACT(EPOCH FROM (clock_timestamp()-a.xact_start))*1000 AS transaction_ms
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
          WHERE l.locktype='advisory' AND l.granted AND l.objsubid=1
            AND l.database=(SELECT oid FROM pg_database WHERE datname=current_database())
            AND l.classid=((hashtextextended($1,0)>>32)&4294967295)::oid
            AND l.objid=(hashtextextended($1,0)&4294967295)::oid LIMIT 1`,
          values: [`dispatcher:${detail.orgId}`], query_timeout: 250 });
        const row = result.rows[0];
        return row ? `waiting=${detail.phase} holder=postgres pid=${row.pid} step=${queryStep(row.query)} heldMs=unknown transactionMs=${Math.round(row.transaction_ms)}`
          : `waiting=${detail.phase} holder=none-at-sample`;
      } catch { return `waiting=${detail.phase} holder=sample-unavailable`; }
    },
    isReady: orgId => available && recovered.has(orgId),
    closeAdmission: () => { available = false; recovered.clear(); },
    markRecovered: orgId => { available = true; recovered.add(orgId); },
    async attempt(orgId, id) {
      const result = await pool.query('SELECT row FROM dispatcher_attempts WHERE org_id=$1 AND id=$2', [orgId, id]);
      return result.rows[0]?.row || null;
    },
    async audit(client, orgId, record) {
      await client.query('INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES($1,$2,$3,$4)',
        [orgId, randomUUID(), record.atMs, record]);
    },
  };
}

// Busy ticks leave readiness alone: every admission still obtains its own bounded lock.
export function createDispatcherTick({ dispatcher, clock = Date.now, log = console.error }) {
  let ticking = false;
  let busySince = null;
  return async () => {
    if (ticking) return;
    ticking = true;
    try {
      await dispatcher.tick();
      if (busySince !== null) {
        log(`[trantor] dispatcher contention recovered after ${clock() - busySince}ms`);
        busySince = null;
      }
    } catch (error) {
      if (error.code === 'admission_busy') {
        if (busySince === null) {
          busySince = clock();
          const holder = dispatcher.store.contentionDetails ? `; ${await dispatcher.store.contentionDetails(error)}` : '';
          log(`[trantor] dispatcher contention started: admission_busy${holder}`);
        }
      } else {
        dispatcher.store.closeAdmission();
        log(`[trantor] dispatcher unavailable: ${error.code || 'store_failure'}`);
      }
    } finally { ticking = false; }
  };
}
