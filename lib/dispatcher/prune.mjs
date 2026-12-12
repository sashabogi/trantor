import { setTimeout as delay } from 'node:timers/promises';

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const VALID_MODES = new Set(['off', 'dryrun', 'on']);
const EPHEMERAL_EVIDENCE_KINDS = new Set(['machine', 'ledger', 'model']);

export const PROTECTED_AUDIT_ACTIONS = Object.freeze(new Set([
  'rollout-drill',
  'policy-activated',
  'rollout-approved',
  'rollout-frozen',
  'rollout-baseline',
]));

export const RETENTION_POLICY = Object.freeze({
  evidence: Object.freeze({
    accountQuota: Object.freeze({ maxAgeMs: 14 * DAY_MS, cap: 2000 }),
    accountPrepaid: Object.freeze({ maxAgeMs: 1 * DAY_MS, cap: 100 }),
    seat: Object.freeze({ maxAgeMs: 14 * DAY_MS, cap: 200 }),
    ephemeral: Object.freeze({ maxAgeMs: 1 * DAY_MS, cap: 100 }),
    authority: Object.freeze({ maxAgeMs: 90 * DAY_MS, cap: 50 }),
  }),
  audit: Object.freeze({
    rolloutShadowMaxAgeMs: 30 * DAY_MS,
    evidenceRegistered: Object.freeze({ maxAgeMs: 7 * DAY_MS, cap: 20_000 }),
    pacingSample: Object.freeze({ maxAgeMs: 7 * DAY_MS, cap: 500 }),
    boardProjectedMaxAgeMs: 14 * DAY_MS,
    defaultOpsMaxAgeMs: 90 * DAY_MS,
  }),
});

export function resolvePruneMode({ env = process.env, config = null, log = console.error } = {}) {
  const raw = env?.RELAY_DISPATCHER_PRUNE ?? config?.dispatcherPrune;
  const normalized = String(raw ?? '').trim().toLowerCase();
  if (!normalized) return 'dryrun';
  if (VALID_MODES.has(normalized)) return normalized;
  log(`[trantor] dispatcher prune: unknown mode "${String(raw).slice(0, 40)}", defaulting to dryrun`);
  return 'dryrun';
}

export function seatPruneRevisions(rows, cutoffMs, cap) {
  if (rows.length <= 1) return [];
  const keep = new Set([rows[rows.length - 1].revision]);
  let anchor = null;
  for (const row of rows) {
    const beatMs = row.lastBeatMs ?? row.observedAtMs;
    if (beatMs <= cutoffMs) anchor = row.revision;
  }
  keep.add(anchor ?? rows[0].revision);
  let inWindowKept = 0;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    const beatMs = row.lastBeatMs ?? row.observedAtMs;
    const inWindow = row.observedAtMs >= cutoffMs || beatMs >= cutoffMs;
    if (inWindow && inWindowKept < cap) {
      keep.add(row.revision);
      inWindowKept++;
    }
    if (i > 0 && inWindow && row.accountId !== rows[i - 1].accountId) {
      keep.add(row.revision);
    }
  }
  return rows.filter(row => !keep.has(row.revision)).map(row => row.revision);
}

function formatBreakdown(counts) {
  const entries = Object.entries(counts)
    .filter(([, count]) => count > 0)
    .sort(([a], [b]) => a.localeCompare(b));
  return entries.length ? entries.map(([name, count]) => `${name}=${count}`).join(', ') : 'none';
}

export function formatPruneSummary(result) {
  const verb = result.mode === 'on' ? 'deleted' : 'would delete';
  const batchPart = result.mode === 'on' ? ` batches=${result.batches}` : '';
  const stoppedPart = result.aborted ? ` (stopped: ${result.aborted})` : '';
  return `[trantor] dispatcher prune (${result.mode}): ${verb} evidence=${result.evidence.total} (${formatBreakdown(result.evidence.byKind)}) audit=${result.audit.total} (${formatBreakdown(result.audit.byAction)})${batchPart} in ${result.durationMs}ms${stoppedPart}`;
}

async function listEvidenceKeys(pool, orgId) {
  return (await pool.query(`WITH RECURSIVE keys AS (
      (SELECT kind,id FROM dispatcher_evidence WHERE org_id=$1 ORDER BY kind,id LIMIT 1)
      UNION ALL
      SELECT next.kind,next.id FROM keys CROSS JOIN LATERAL (
        SELECT kind,id FROM dispatcher_evidence e WHERE e.org_id=$1 AND (e.kind,e.id)>(keys.kind,keys.id)
        ORDER BY kind,id LIMIT 1) next)
    SELECT kind,id FROM keys`, [orgId])).rows;
}

async function listAuditActions(pool, orgId) {
  return (await pool.query(`WITH RECURSIVE actions AS (
      (SELECT row->>'action' AS action FROM dispatcher_audit
        WHERE org_id=$1 AND row->>'action' IS NOT NULL ORDER BY row->>'action' LIMIT 1)
      UNION ALL
      SELECT next.action FROM actions CROSS JOIN LATERAL (
        SELECT a.row->>'action' AS action FROM dispatcher_audit a
        WHERE a.org_id=$1 AND a.row->>'action' IS NOT NULL AND (a.row->>'action') > actions.action
        ORDER BY a.row->>'action' LIMIT 1) next)
    SELECT action FROM actions`, [orgId])).rows.map(r => r.action);
}

async function isQuotaAccount(pool, orgId, accountId) {
  const row = (await pool.query(`SELECT EXISTS (
      SELECT 1 FROM (
        SELECT row FROM dispatcher_evidence
        WHERE org_id=$1 AND kind='account' AND id=$2
        ORDER BY revision DESC LIMIT 5
      ) recent,
      jsonb_array_elements(COALESCE(recent.row->'windows', '[]'::jsonb)) w
      WHERE w->>'unit' = 'quotaMillionths'
    ) AS is_quota`, [orgId, accountId])).rows[0];
  return Boolean(row?.is_quota);
}

async function evidenceCandidatesForKey(pool, orgId, kind, id, nowMs) {
  if (kind === 'seat') {
    const rule = RETENTION_POLICY.evidence.seat;
    const rows = (await pool.query(`SELECT revision, observed_at_ms,
        row->>'accountId' AS account_id,
        CASE WHEN row->>'lastBeatMs' ~ '^[0-9]+$' THEN (row->>'lastBeatMs')::bigint ELSE NULL END AS last_beat_ms
      FROM dispatcher_evidence
      WHERE org_id=$1 AND kind='seat' AND id=$2
      ORDER BY revision ASC`, [orgId, id])).rows.map(row => ({
      revision: String(row.revision),
      observedAtMs: Number(row.observed_at_ms),
      accountId: row.account_id ?? null,
      lastBeatMs: row.last_beat_ms == null ? null : Number(row.last_beat_ms),
    }));
    return { bucket: 'seat', revisions: seatPruneRevisions(rows, nowMs - rule.maxAgeMs, rule.cap) };
  }
  let bucket = kind;
  let rule;
  if (kind === 'account') {
    const quota = await isQuotaAccount(pool, orgId, id);
    bucket = quota ? 'account_quota' : 'account_prepaid';
    rule = quota ? RETENTION_POLICY.evidence.accountQuota : RETENTION_POLICY.evidence.accountPrepaid;
  } else if (EPHEMERAL_EVIDENCE_KINDS.has(kind)) {
    rule = RETENTION_POLICY.evidence.ephemeral;
  } else {
    rule = RETENTION_POLICY.evidence.authority;
  }
  const cutoffMs = nowMs - rule.maxAgeMs;
  const rows = (await pool.query(`SELECT revision FROM (
      SELECT revision, observed_at_ms, ROW_NUMBER() OVER (ORDER BY revision DESC) AS rn
      FROM dispatcher_evidence
      WHERE org_id=$1 AND kind=$2 AND id=$3
    ) ranked
    WHERE ranked.rn > 1 AND (ranked.observed_at_ms < $4 OR ranked.rn > $5)
    ORDER BY ranked.revision ASC`, [orgId, kind, id, cutoffMs, rule.cap])).rows;
  return { bucket, revisions: rows.map(r => String(r.revision)) };
}

async function activeShadowCohort(pool, orgId) {
  const policy = (await pool.query(`SELECT p.row FROM dispatcher_authority_state a
    JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version
    WHERE a.org_id=$1`, [orgId])).rows[0]?.row;
  if (!policy) return { version: '', projects: [] };
  const projects = Object.entries(policy.modeByProject || {})
    .filter(([, mode]) => mode === 'shadow')
    .map(([project]) => project);
  return { version: String(policy.version || ''), projects };
}

async function auditCandidatesForAction(pool, orgId, action, nowMs, shadow) {
  if (PROTECTED_AUDIT_ACTIONS.has(action)) return [];
  const rules = RETENTION_POLICY.audit;
  if (action === 'evidence-registered') {
    const cutoffMs = nowMs - rules.evidenceRegistered.maxAgeMs;
    return (await pool.query(`SELECT id FROM (
        SELECT id, at_ms, ROW_NUMBER() OVER (ORDER BY at_ms DESC, id DESC) AS rn
        FROM dispatcher_audit
        WHERE org_id=$1 AND row->>'action'='evidence-registered'
      ) ranked
      WHERE ranked.at_ms < $2 OR ranked.rn > $3`,
    [orgId, cutoffMs, rules.evidenceRegistered.cap])).rows.map(r => r.id);
  }
  if (action === 'pacing-sample') {
    const cutoffMs = nowMs - rules.pacingSample.maxAgeMs;
    return (await pool.query(`SELECT id FROM (
        SELECT id, at_ms,
          ROW_NUMBER() OVER (PARTITION BY row->>'accountId' ORDER BY at_ms DESC, id DESC) AS rn
        FROM dispatcher_audit
        WHERE org_id=$1 AND row->>'action'='pacing-sample'
      ) ranked
      WHERE ranked.rn > 1 AND (ranked.at_ms < $2 OR ranked.rn > $3)`,
    [orgId, cutoffMs, rules.pacingSample.cap])).rows.map(r => r.id);
  }
  if (action === 'rollout-shadow') {
    const cutoffMs = nowMs - rules.rolloutShadowMaxAgeMs;
    return (await pool.query(`SELECT id FROM dispatcher_audit
      WHERE org_id=$1 AND row->>'action'='rollout-shadow'
        AND at_ms < $2
        AND NOT (row->>'project' = ANY($3::text[]) AND row->>'policyVersion' = $4)`,
    [orgId, cutoffMs, shadow.projects, shadow.version])).rows.map(r => r.id);
  }
  if (action === 'rollout-rating') {
    const cutoffMs = nowMs - rules.rolloutShadowMaxAgeMs;
    return (await pool.query(`SELECT id FROM dispatcher_audit
      WHERE org_id=$1 AND row->>'action'='rollout-rating'
        AND at_ms < $2
        AND NOT EXISTS (
          SELECT 1 FROM dispatcher_audit s
          WHERE s.org_id=$1 AND s.row->>'action'='rollout-shadow'
            AND s.row->>'id' = dispatcher_audit.row->>'tickId'
            AND (s.at_ms >= $2 OR (s.row->>'project' = ANY($3::text[]) AND s.row->>'policyVersion' = $4))
        )`,
    [orgId, cutoffMs, shadow.projects, shadow.version])).rows.map(r => r.id);
  }
  const maxAgeMs = action === 'board-projected' ? rules.boardProjectedMaxAgeMs : rules.defaultOpsMaxAgeMs;
  return (await pool.query(`SELECT id FROM dispatcher_audit
    WHERE org_id=$1 AND row->>'action'=$2 AND at_ms < $3`,
  [orgId, action, nowMs - maxAgeMs])).rows.map(r => r.id);
}

async function runLockedBatch({ store, orgId, operation, maxRetries, yieldMs }) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      return await store.locked(orgId, operation);
    } catch (error) {
      if (error?.code !== 'admission_busy') throw error;
      if (attempt === maxRetries) return null;
      await delay(Math.max(1, yieldMs) * attempt * 5);
    }
  }
  return null;
}

export async function pruneDispatcherTables({
  store, orgId, mode = 'dryrun', clock = Date.now, batchSize = 500, yieldMs = 10, maxRetries = 5, log = console.error,
}) {
  if (!VALID_MODES.has(mode)) throw new RangeError(`invalid prune mode: ${mode}`);
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 5000) {
    throw new RangeError('batchSize must be an integer between 1 and 5000');
  }
  const startedMs = performance.now();
  const nowMs = clock();
  const result = {
    mode, orgId, atMs: nowMs, durationMs: 0, batches: 0, aborted: null,
    evidence: { total: 0, byKind: {} },
    audit: { total: 0, byAction: {} },
    summary: '',
  };
  if (mode === 'off') return result;

  const { pool } = store;
  const keys = await listEvidenceKeys(pool, orgId);
  for (const { kind, id } of keys) {
    const { bucket, revisions } = await evidenceCandidatesForKey(pool, orgId, kind, id, nowMs);
    if (!revisions.length) continue;
    if (mode === 'dryrun') {
      result.evidence.byKind[bucket] = (result.evidence.byKind[bucket] || 0) + revisions.length;
      result.evidence.total += revisions.length;
      continue;
    }
    for (let offset = 0; offset < revisions.length; offset += batchSize) {
      const chunk = revisions.slice(offset, offset + batchSize);
      const deleted = await runLockedBatch({
        store, orgId, maxRetries, yieldMs,
        operation: async client => {
          const res = await client.query(`DELETE FROM dispatcher_evidence
            WHERE org_id=$1 AND kind=$2 AND id=$3
              AND revision = ANY($4::bigint[])
              AND revision < (SELECT MAX(revision) FROM dispatcher_evidence WHERE org_id=$1 AND kind=$2 AND id=$3)`,
          [orgId, kind, id, chunk]);
          return res.rowCount;
        },
      });
      if (deleted === null) { result.aborted = 'admission_busy'; break; }
      result.batches++;
      if (deleted > 0) {
        result.evidence.byKind[bucket] = (result.evidence.byKind[bucket] || 0) + deleted;
        result.evidence.total += deleted;
      }
      if (yieldMs > 0 && offset + batchSize < revisions.length) await delay(yieldMs);
    }
    if (result.aborted) break;
  }

  if (!result.aborted) {
    const shadow = await activeShadowCohort(pool, orgId);
    const actions = await listAuditActions(pool, orgId);
    for (const action of actions) {
      const ids = await auditCandidatesForAction(pool, orgId, action, nowMs, shadow);
      if (!ids.length) continue;
      if (mode === 'dryrun') {
        result.audit.byAction[action] = (result.audit.byAction[action] || 0) + ids.length;
        result.audit.total += ids.length;
        continue;
      }
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const chunk = ids.slice(offset, offset + batchSize);
        const deleted = await runLockedBatch({
          store, orgId, maxRetries, yieldMs,
          operation: async client => {
            const res = await client.query(
              'DELETE FROM dispatcher_audit WHERE org_id=$1 AND id = ANY($2::text[])',
              [orgId, chunk]);
            return res.rowCount;
          },
        });
        if (deleted === null) { result.aborted = 'admission_busy'; break; }
        result.batches++;
        if (deleted > 0) {
          result.audit.byAction[action] = (result.audit.byAction[action] || 0) + deleted;
          result.audit.total += deleted;
        }
        if (yieldMs > 0 && offset + batchSize < ids.length) await delay(yieldMs);
      }
      if (result.aborted) break;
    }
  }

  result.durationMs = Math.round(performance.now() - startedMs);
  result.summary = formatPruneSummary(result);
  log(result.summary);
  return result;
}

export function createDispatcherPruner({
  store, orgId, mode = 'dryrun', intervalMs = HOUR_MS, initialDelayMs = 30_000,
  clock = Date.now, batchSize = 500, yieldMs = 10, maxRetries = 5, log = console.error,
}) {
  let running = false;
  let initialTimer = null;
  let intervalTimer = null;

  async function runOnce() {
    if (mode === 'off' || running) return null;
    running = true;
    try {
      return await pruneDispatcherTables({ store, orgId, mode, clock, batchSize, yieldMs, maxRetries, log });
    } catch (error) {
      log(`[trantor] dispatcher prune (${mode}) failed: ${error?.code || error?.message || 'unknown'}`);
      return null;
    } finally {
      running = false;
    }
  }

  function start() {
    if (mode === 'off' || initialTimer || intervalTimer) return;
    if (initialDelayMs >= 0) {
      initialTimer = setTimeout(() => { initialTimer = null; void runOnce(); }, initialDelayMs);
      initialTimer.unref?.();
    }
    intervalTimer = setInterval(() => { void runOnce(); }, intervalMs);
    intervalTimer.unref?.();
  }

  function stop() {
    if (initialTimer) { clearTimeout(initialTimer); initialTimer = null; }
    if (intervalTimer) { clearInterval(intervalTimer); intervalTimer = null; }
  }

  return { mode, runOnce, start, stop };
}
