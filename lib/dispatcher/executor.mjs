import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canonicalHash, canonicalJson, verifySnapshot } from './snapshot.mjs';
import { verifyPolicy } from './policy.mjs';
import { conflictingResources } from './resources.mjs';
import { UsageEventSchema, ArtifactSchema } from './schemas.mjs';
import { newRegister, ingestEvent, stopLoss } from './spend.mjs';
import { AdmissionAuthoritySchema, enqueue, reject, requireIdentity, requireQualified, requireUnfrozen, killed } from './admission.mjs';
import { redactKeys } from '../redact.mjs';
import { normalizeLaunch, launchRequestHash } from './harness/contract.mjs';
import { DISPATCHER_MIGRATION_ID, DISPATCHER_SCHEMA_VERSION } from './store.mjs';

const terminal = new Set(['accepted', 'failed', 'cancelled', 'expired']);
const runnable = new Set(['reserved', 'launching', 'running']);
const retryDelays = [1000, 5000, 30_000, 120_000];
const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const HeartbeatSchema = z.strictObject({ generation: integer.min(1), sequence: integer,
  launchToken: text, processIdentity: z.json(), usageThroughEvent: text.nullable() });
export const RecoverySchema = z.strictObject({ snapshotId: text, policyVersion: text });
export const KillSchema = z.strictObject({ project: text.nullable(), enabled: z.boolean(), reason: text });

export function durableNotStarted(result, { command, attempt }) {
  const proof = result?.notStarted;
  return result?.launchToken === attempt.launchToken && result.generation === attempt.generation
    && proof?.schemaVersion === 1 && proof.status === 'not_started'
    && proof.launchToken === attempt.launchToken && proof.generation === attempt.generation
    && proof.attemptId === attempt.id && proof.requestHash === launchRequestHash(normalizeLaunch(command.row))
    && Number.isSafeInteger(proof.launchAttempt) && proof.launchAttempt > 0
    && ['start_not_called', 'supervisor_definitely_not_started'].includes(proof.evidence)
    && proof.childStarted === false && proof.providerRequestCount === 0
    && Number.isSafeInteger(proof.recordedAtMs) && proof.recordedAtMs >= attempt.createdAtMs;
}

export async function executionRows(client, orgId, attemptId) {
  const attempt = (await client.query('SELECT row FROM dispatcher_attempts WHERE org_id=$1 AND id=$2', [orgId, attemptId])).rows[0]?.row;
  if (!attempt) reject('attempt_missing', 404);
  const lease = (await client.query('SELECT row FROM dispatcher_leases WHERE org_id=$1 AND id=$2', [orgId, attempt.leaseId])).rows[0]?.row;
  const generation = (await client.query(`SELECT row,fenced FROM dispatcher_attempt_generations
    WHERE org_id=$1 AND attempt_id=$2 AND generation=$3`, [orgId, attemptId, attempt.generation])).rows[0];
  if (!lease || !generation) reject('store_inconsistent', 503);
  return { attempt, lease, generation: generation.row, fenced: generation.fenced };
}

export async function saveExecution(client, orgId, { attempt, lease, generation, fenced }) {
  await client.query(`UPDATE dispatcher_attempts SET generation=$3,launch_token=$4,state=$5,row=$6
    WHERE org_id=$1 AND id=$2`, [orgId, attempt.id, attempt.generation, attempt.launchToken, attempt.state, attempt]);
  await client.query(`UPDATE dispatcher_leases SET generation=$3,state=$4,row=$5 WHERE org_id=$1 AND id=$2`,
    [orgId, lease.id, lease.generation, lease.state, lease]);
  await client.query(`UPDATE dispatcher_attempt_generations SET fenced=$4,row=$5
    WHERE org_id=$1 AND attempt_id=$2 AND generation=$3`, [orgId, attempt.id, attempt.generation, fenced, generation]);
  for (const claim of lease.claims) await client.query(`UPDATE dispatcher_claims SET generation=$3,state=$4,row=$5
    WHERE org_id=$1 AND id=$2`, [orgId, claim.id, claim.generation, claim.state, claim]);
}

export async function fenceExecution(client, orgId, rows, reason, nowMs) {
  if (terminal.has(rows.attempt.state)) return rows;
  rows.fenced = true;
  rows.attempt.state = 'stopping';
  rows.lease.state = 'quarantined';
  rows.lease.stopReason ||= reason;
  rows.lease.revision++;
  rows.lease.claims = rows.lease.claims.map(c => ({ ...c, state: 'quarantined' }));
  await client.query(`UPDATE dispatcher_outbox SET state='complete' WHERE org_id=$1 AND attempt_id=$2
    AND command IN ('launch','resume') AND state='ready'`, [orgId, rows.attempt.id]);
  await enqueue(client, orgId, rows.attempt, 'stop', { reason: rows.lease.stopReason }, nowMs);
  await saveExecution(client, orgId, rows);
  return rows;
}

export function usageSummary(attempt, lease) {
  let register = newRegister();
  const maxLiabilities = {};
  for (const event of attempt.usage) {
    register = ingestEvent(register, event).register;
    for (const charge of lease.charges) maxLiabilities[`${event.attemptId}\0${event.requestId}\0${charge.windowId}`] = charge.maxLiability;
  }
  return stopLoss({ register, estimates: Object.fromEntries(lease.charges.map(c => [c.windowId, c])), maxLiabilities });
}

function validStop(rows, result) {
  const proof = result?.stopProof;
  const identity = rows.generation.processIdentity || result?.receipt;
  return result?.launchToken === rows.attempt.launchToken && result.generation === rows.attempt.generation
    && result.state === 'cancelled' && result.reservedMicros === 0 && result.unresolvedMicros === 0
    && Number.isSafeInteger(result.spentMicros) && result.spentMicros >= 0
    && Number.isSafeInteger(result.calls) && result.calls >= 0
    && proof?.stopped === true && proof.containmentEmpty === true && proof.descendantCount === 0
    && identity?.bootId && identity.startIdentity && proof.bootId === identity.bootId
    && proof.processStartIdentity === identity.startIdentity;
}

async function releaseClaims(client, orgId, rows) {
  await client.query('DELETE FROM dispatcher_claims WHERE org_id=$1 AND attempt_id=$2', [orgId, rows.attempt.id]);
  rows.lease.claims = [];
}

export async function finishStop(client, orgId, rows, result, nowMs) {
  if (!validStop(rows, result)) return false;
  if (rows.generation.launch.contract.effectClass === 'workspace' && !result.recovery?.artifact?.contentHash) return false;
  const summary = usageSummary(rows.attempt, rows.lease);
  const dollars = rows.lease.charges.filter(c => c.unit === 'usdMicros');
  if (result.calls > 0 && rows.lease.charges.some(c => !summary.windows[c.windowId])) return false;
  if (summary.stopNewCalls || dollars.some(c => (summary.windows[c.windowId]?.S || 0) < result.spentMicros)) return false;
  rows.generation.stopProof = result.stopProof;
  rows.generation.stopReceipt = result;
  rows.generation.checkpointRef = result.recovery?.artifact?.contentHash || result.checkpointRef || null;
  rows.generation.usageSettled = true;
  rows.lease.stopProofId = canonicalHash(result.stopProof);
  rows.lease.actualCharges = rows.lease.charges.map(c => ({ accountId: c.accountId, windowId: c.windowId, unit: c.unit,
    amount: summary.windows[c.windowId]?.S || 0, confidence: summary.windows[c.windowId]?.estimated ? 'estimated' : 'billed',
    eventIds: rows.attempt.usage.filter(e => e.charges.some(u => u.windowId === c.windowId)).map(e => e.id) }));
  if (rows.lease.stopReason === 'stop-loss' || rows.lease.stopReason === 'unknown-usage') {
    rows.attempt.state = 'paused';
    await client.query(`UPDATE dispatcher_budget_asks SET state='pending',row=row || $3::jsonb
      WHERE org_id=$1 AND attempt_id=$2 AND state='stopping'`,
    [orgId, rows.attempt.id, JSON.stringify({ state: 'pending', stopProofId: rows.lease.stopProofId })]);
  } else {
    rows.attempt.state = rows.lease.stopReason === 'heartbeat-expired' ? 'expired' : 'cancelled';
    rows.attempt.endedAtMs = nowMs;
    // Known unreflected spend remains in a reconciled lease until a balance watermark accounts for it.
    rows.lease.state = 'reconciled';
    rows.lease.holds = rows.lease.actualCharges.map(c => ({ accountId: c.accountId, windowId: c.windowId, unit: c.unit,
      amount: Math.max(0, c.amount - (rows.lease.reflected?.[JSON.stringify([c.accountId, c.windowId, c.unit])] || 0)) }));
    await releaseClaims(client, orgId, rows);
  }
  await saveExecution(client, orgId, rows);
  return true;
}

async function makeBudgetAsk(client, orgId, rows, summary, nowMs) {
  const stopEpisode = `${rows.attempt.generation}:stop-loss`;
  const old = (await client.query(`SELECT row FROM dispatcher_budget_asks
    WHERE org_id=$1 AND attempt_id=$2 AND generation=$3 AND stop_episode=$4`,
  [orgId, rows.attempt.id, rows.attempt.generation, stopEpisode])).rows[0]?.row;
  const charges = rows.lease.charges.map(c => ({ ...c, observed: summary.windows[c.windowId]?.S || 0,
    confidence: summary.windows[c.windowId]?.unknown ? 'unknown' : summary.windows[c.windowId]?.estimated ? 'estimated' : 'billed',
    held: rows.lease.holds.find(h => h.windowId === c.windowId && h.accountId === c.accountId)?.amount ?? c.maxLiability }));
  const ask = { id: old?.id || randomUUID(), project: rows.attempt.project, attemptId: rows.attempt.id,
    leaseId: rows.lease.id, leaseRevision: rows.lease.revision, generation: rows.attempt.generation,
    accountBindingRevision: rows.lease.accountBindingRevision, policyVersion: rows.generation.policyVersion,
    spendEvidenceHash: canonicalHash({ charges, usage: rows.attempt.usage, leaseRevision: rows.lease.revision }), charges,
    stopProofId: rows.lease.stopProofId, createdAtMs: old?.createdAtMs ?? nowMs, expiresAtMs: old?.expiresAtMs ?? nowMs + 1800_000,
    state: rows.attempt.state === 'paused' ? 'pending' : 'stopping', decisionId: null };
  await client.query(`INSERT INTO dispatcher_budget_asks(org_id,id,project,attempt_id,generation,stop_episode,expires_at_ms,state,row)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT(org_id,attempt_id,generation,stop_episode)
    DO UPDATE SET row=EXCLUDED.row WHERE dispatcher_budget_asks.state IN ('stopping','pending')`,
  [orgId, ask.id, ask.project, ask.attemptId, ask.generation, stopEpisode, ask.expiresAtMs, ask.state, ask]);
}

async function deadline(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([operation(), new Promise((_, rejectTimeout) => {
      timer = setTimeout(() => rejectTimeout(new Error('adapter_rpc_timeout')), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}

export function createExecutor({ store, adapterFor, readAuthority, clock = Date.now,
  verifyNotStarted = durableNotStarted, rpcTimeoutMs = 15_000 }) {
  async function claim(orgId, workerId) {
    return store.locked(orgId, async client => {
      const nowMs = clock();
      const command = (await client.query(`SELECT * FROM dispatcher_outbox WHERE org_id=$1
        AND ((state='ready' AND next_at_ms <= $2) OR (state='claimed' AND claim_expires_at_ms <= $2))
        ORDER BY next_at_ms,id FOR UPDATE SKIP LOCKED LIMIT 1`, [orgId, nowMs])).rows[0];
      if (!command) return null;
      const expired = command.state === 'claimed';
      const observeOnly = command.observe_only || expired || command.command === 'observe';
      const claimed = (await client.query(`UPDATE dispatcher_outbox SET state='claimed',claimed_by=$3,
        claim_expires_at_ms=$4,delivery_count=delivery_count+1,claim_sequence=claim_sequence+1,observe_only=$5
        WHERE org_id=$1 AND id=$2 RETURNING *`, [orgId, command.id, workerId, nowMs + 60_000, observeOnly])).rows[0];
      return claimed;
    });
  }

  async function prepare(orgId, command) {
    return store.locked(orgId, async client => {
      const owned = (await client.query(`SELECT id FROM dispatcher_outbox WHERE org_id=$1 AND id=$2
        AND state='claimed' AND claimed_by=$3 AND claim_sequence=$4 AND claim_expires_at_ms>$5`,
      [orgId, command.id, command.claimed_by, command.claim_sequence, clock()])).rows.length;
      if (!owned) return null;
      const rows = await executionRows(client, orgId, command.attempt_id);
      if (rows.attempt.generation !== Number(command.generation) || rows.attempt.launchToken !== command.launch_token
        || terminal.has(rows.attempt.state)) {
        await client.query("UPDATE dispatcher_outbox SET state='complete' WHERE org_id=$1 AND id=$2", [orgId, command.id]);
        return null;
      }
      if (command.command !== 'stop' && !command.observe_only) {
        const request = { project: rows.attempt.project, card: rows.attempt.card };
        const authority = AdmissionAuthoritySchema.parse(await readAuthority(client, { orgId, request, actor: null, nowMs: clock() }));
        let unsafe = false;
        try {
          requireQualified(authority);
          await requireUnfrozen(client, orgId, rows.attempt.candidate, authority.binding);
        } catch (error) {
          if (!error.status) throw error;
          unsafe = true;
        }
        const stoppedByKill = authority.policy.kill.fleet || authority.policy.kill.projects.includes(rows.attempt.project)
          || await killed(client, orgId, rows.attempt.project);
        const stale = unsafe || authority.binding.frozen || authority.binding.revision !== rows.lease.accountBindingRevision
          || rows.generation.policyVersion !== authority.policy.version;
        if (rows.fenced || stoppedByKill || stale || rows.lease.expiresAtMs <= clock()) {
          await fenceExecution(client, orgId, rows, stoppedByKill ? 'kill' : stale ? 'authority-changed' : 'heartbeat-expired', clock());
          await client.query("UPDATE dispatcher_outbox SET state='complete' WHERE org_id=$1 AND id=$2", [orgId, command.id]);
          return null;
        }
        rows.attempt.state = 'launching';
        await saveExecution(client, orgId, rows);
      }
      return rows;
    });
  }

  async function complete(orgId, command, result, error) {
    return store.locked(orgId, async client => {
      const current = (await client.query(`SELECT * FROM dispatcher_outbox WHERE org_id=$1 AND id=$2
        AND state='claimed' AND claimed_by=$3 AND claim_sequence=$4`,
      [orgId, command.id, command.claimed_by, command.claim_sequence])).rows[0];
      if (!current) return false;
      const rows = await executionRows(client, orgId, command.attempt_id);
      if (rows.attempt.generation !== Number(command.generation)) return false;
      const nowMs = clock();
      const identityMatches = result?.launchToken === rows.attempt.launchToken && result.generation === rows.attempt.generation;
      const previousIdentity = rows.generation.processIdentity;
      const sameProcess = !previousIdentity || (previousIdentity.bootId === result?.receipt?.bootId
        && previousIdentity.startIdentity === result?.receipt?.startIdentity);
      let finished = false;
      let definite = false;
      if (identityMatches && sameProcess && result.receipt?.bootId && result.receipt.startIdentity) {
        rows.generation.processIdentity = result.receipt;
      }
      if (command.command === 'stop') {
        finished = await finishStop(client, orgId, rows, result, nowMs);
      } else if (!rows.fenced && identityMatches && sameProcess && ['running', 'exited'].includes(result.state)
        && rows.generation.processIdentity) {
        rows.attempt.state = result.state === 'exited' ? 'awaiting_acceptance' : 'running';
        rows.attempt.startedAtMs ||= nowMs;
        rows.lease.state = 'held';
        rows.lease.claims = rows.lease.claims.map(c => ({ ...c, state: 'held' }));
        finished = true;
      } else if (!rows.fenced && rows.attempt.startedAtMs === null && rows.attempt.usage.length === 0
        && await verifyNotStarted(result, { command, attempt: rows.attempt })) {
        definite = true;
        rows.generation.notStarted = result.notStarted || null;
        if ((result.notStarted?.retryable ?? result.retryable) === false || current.delivery_count >= 5) {
          rows.fenced = true;
          rows.attempt.state = 'failed';
          rows.attempt.endedAtMs = nowMs;
          rows.attempt.failure = { domain: 'runner', code: 'launch_rejected', infra: true, redactedTail: null };
          rows.lease.state = 'released';
          rows.lease.holds = [];
          await releaseClaims(client, orgId, rows);
          finished = true;
        } else rows.attempt.state = 'reserved';
      }
      if (!finished && !definite) {
        rows.attempt.state = 'reconciling';
        rows.lease.state = 'quarantined';
        rows.lease.claims = rows.lease.claims.map(c => ({ ...c, state: 'quarantined' }));
      }
      const unresolved = definite ? 0 : current.unresolved_count + (finished ? 0 : 1);
      const poison = !finished && (command.command === 'stop' ? current.delivery_count >= 5 : unresolved >= 5);
      const nextAtMs = Math.max(nowMs + retryDelays[Math.min(current.delivery_count - 1, 3)], result?.retryAtMs || 0);
      await saveExecution(client, orgId, rows);
      await client.query(`UPDATE dispatcher_outbox SET state=$3,next_at_ms=$4,claimed_by=NULL,
        claim_expires_at_ms=NULL,last_error=$5,observe_only=$6,unresolved_count=$7,not_started_proof=$8
        WHERE org_id=$1 AND id=$2`, [orgId, command.id, finished ? 'complete' : poison ? 'poison' : 'ready', nextAtMs,
        error ? redactKeys(error.message).slice(-8192) : null, !definite, unresolved, definite ? result : null]);
      if (poison) await store.audit(client, orgId, { atMs: nowMs, action: 'outbox-poison', attemptId: rows.attempt.id, commandId: command.id });
      return true;
    });
  }

  return {
    claim, prepare, complete,
    async recover(orgId, input) {
      store.closeAdmission();
      const pinned = RecoverySchema.parse(input);
      const result = await store.locked(orgId, async client => {
        const migration = (await client.query('SELECT schema_version FROM dispatcher_migrations WHERE id=$1', [DISPATCHER_MIGRATION_ID])).rows[0];
        if (migration?.schema_version !== DISPATCHER_SCHEMA_VERSION) reject('recovery_incomplete', 503);
        const stored = (await client.query('SELECT row FROM dispatcher_snapshots WHERE org_id=$1 AND id=$2', [orgId, pinned.snapshotId])).rows[0]?.row;
        const policy = (await client.query('SELECT row FROM dispatcher_policies WHERE org_id=$1 AND version=$2', [orgId, pinned.policyVersion])).rows[0]?.row;
        if (!stored || !policy) reject('recovery_incomplete', 503);
        let snapshot;
        try { snapshot = verifySnapshot(stored); verifyPolicy(policy); } catch { reject('snapshot_invalid'); }
        if (snapshot.policyVersion !== policy.version || snapshot.asOfMs > clock() || clock() - snapshot.asOfMs > 30_000) reject('snapshot_stale');
        const counters = (await client.query('SELECT revision,admissions,row FROM dispatcher_scheduling WHERE org_id=$1', [orgId])).rows[0];
        if (!counters || Number(counters.revision) !== snapshot.schedulingCounters.schedulingRevision
          || Number(counters.admissions) !== snapshot.schedulingCounters.admissions
          || canonicalHash(counters.row) !== canonicalHash(snapshot.schedulingCounters)) reject('recovery_incomplete', 503);
        const attempts = (await client.query('SELECT id FROM dispatcher_attempts WHERE org_id=$1', [orgId])).rows;
        const claims = [];
        for (const { id } of attempts) {
          const rows = await executionRows(client, orgId, id);
          if (rows.lease.attemptId !== id || rows.lease.generation !== rows.attempt.generation
            || rows.generation.launch.launchToken !== rows.attempt.launchToken) reject('recovery_inconsistent', 503);
          const usage = (await client.query('SELECT row FROM dispatcher_usage WHERE org_id=$1 AND attempt_id=$2 ORDER BY event_id', [orgId, id])).rows.map(r => r.row);
          if (canonicalHash(usage) !== canonicalHash([...rows.attempt.usage].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) reject('recovery_inconsistent', 503);
          if (rows.lease.holds.some(h => !Number.isSafeInteger(h.amount) || h.amount < 0)) reject('recovery_inconsistent', 503);
          if (terminal.has(rows.attempt.state)) {
            if (rows.lease.claims.length || rows.lease.state === 'held' || rows.lease.state === 'quarantined') reject('recovery_inconsistent', 503);
            continue;
          }
          if (!['held','quarantined'].includes(rows.lease.state) || !rows.lease.holds.length
            || conflictingResources(rows.lease.claims, claims).length) reject('recovery_inconsistent', 503);
          for (const charge of rows.lease.charges) {
            const reflected = rows.lease.reflected?.[JSON.stringify([charge.accountId, charge.windowId, charge.unit])] || 0;
            const hold = rows.lease.holds.find(h => h.accountId === charge.accountId && h.windowId === charge.windowId && h.unit === charge.unit);
            if (!hold || hold.amount < Math.max(0, charge.maxLiability - reflected)) reject('recovery_inconsistent', 503);
          }
          if (rows.fenced || rows.lease.expiresAtMs <= clock()) await fenceExecution(client, orgId, rows, rows.lease.stopReason || 'heartbeat-expired', clock());
          else await enqueue(client, orgId, rows.attempt, 'observe', rows.generation.launch, clock());
          for (const claim of rows.lease.claims) {
            if (claim.attemptId !== id || claim.generation !== rows.attempt.generation) reject('recovery_inconsistent', 503);
            claims.push(claim);
          }
        }
        const persistedClaims = (await client.query('SELECT row FROM dispatcher_claims WHERE org_id=$1', [orgId])).rows.map(r => r.row);
        if (persistedClaims.some(c => !claims.some(wanted => wanted.id === c.id
          && canonicalHash(wanted) === canonicalHash(c)))) reject('recovery_inconsistent', 503);
        for (const c of claims) await client.query(`INSERT INTO dispatcher_claims VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
          ON CONFLICT(org_id,id) DO NOTHING`, [orgId, c.id, c.attemptId, c.generation, c.repoId, c.kind, c.key, c.mode, c.state, c]);
        await client.query(`UPDATE dispatcher_outbox SET state='ready',observe_only=true,claimed_by=NULL,claim_expires_at_ms=NULL
          WHERE org_id=$1 AND state IN ('ready','claimed') AND command IN ('launch','resume','observe')`, [orgId]);
        await client.query(`UPDATE dispatcher_outbox SET state='ready',claimed_by=NULL,claim_expires_at_ms=NULL
          WHERE org_id=$1 AND state='claimed' AND command='stop'`, [orgId]);
        await store.audit(client, orgId, { atMs: clock(), action: 'recovery-validated', ...pinned, attempts: attempts.length, claims: claims.length });
        return { attempts: attempts.length, claims: claims.length };
      });
      store.markRecovered(orgId);
      return result;
    },
    async kill(orgId, input, actor) {
      const control = KillSchema.parse(input);
      return store.locked(orgId, async client => {
        await requireIdentity(client, orgId, actor, control.project || '', true);
        await client.query(`INSERT INTO dispatcher_control VALUES($1,$2,$3,$4)
          ON CONFLICT(org_id,scope) DO UPDATE SET enabled=EXCLUDED.enabled,row=EXCLUDED.row`,
        [orgId, control.project || '*', control.enabled, { ...control, actor: actor.pubkey, atMs: clock() }]);
        const live = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1
          AND ($2::text IS NULL OR project=$2) AND state NOT IN ('accepted','failed','cancelled','expired')`, [orgId, control.project])).rows;
        if (control.enabled) for (const { id } of live) {
          const rows = await executionRows(client, orgId, id);
          rows.lease.stopReason = 'kill';
          await fenceExecution(client, orgId, rows, 'kill', clock());
        }
        await store.audit(client, orgId, { atMs: clock(), action: 'kill-control', actor: actor.pubkey, ...control });
        return { enabled: control.enabled, stopped: control.enabled ? live.length : 0 };
      });
    },
    async runOnce(orgId, workerId) {
      const command = await claim(orgId, workerId);
      if (!command) return false;
      const rows = await prepare(orgId, command);
      if (!rows) return true;
      const adapter = await adapterFor(rows.attempt.candidate);
      const token = { launchToken: command.launch_token, generation: Number(command.generation) };
      const extension = setInterval(() => {
        store.locked(orgId, client => client.query(`UPDATE dispatcher_outbox SET claim_expires_at_ms=$5
          WHERE org_id=$1 AND id=$2 AND claimed_by=$3 AND claim_sequence=$4 AND state='claimed'`,
        [orgId, command.id, workerId, command.claim_sequence, clock() + 60_000])).catch(() => store.closeAdmission());
      }, 10_000);
      let result = null, error = null;
      try {
        result = await deadline(async () => {
          if (command.command !== 'stop') return command.observe_only ? adapter.observe(token) : adapter.launch(command.row);
          const stopped = await adapter.cancel({ ...token, reason: rows.lease.stopReason || 'cancelled' });
          if (stopped.state !== 'cancelled' || rows.generation.launch.contract.effectClass !== 'workspace') return stopped;
          return adapter.handoff(token);
        }, rpcTimeoutMs);
      } catch (caught) { error = caught; }
      finally { clearInterval(extension); }
      await complete(orgId, command, result, error);
      return true;
    },
    async heartbeat(orgId, attemptId, input, actor) {
      const beat = HeartbeatSchema.parse(input);
      return store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project);
        if (!rows.attempt.producerIdentityIds.includes(actor.pubkey) || rows.fenced || !runnable.has(rows.attempt.state)
          || rows.attempt.generation !== beat.generation || rows.attempt.launchToken !== beat.launchToken
          || rows.lease.expiresAtMs <= clock() || !rows.generation.processIdentity
          || canonicalJson(rows.generation.processIdentity) !== canonicalJson(beat.processIdentity)) reject('attempt_conflict');
        if (beat.sequence <= rows.lease.beatSequence) return { renewed: false, expiresAtMs: rows.lease.expiresAtMs };
        rows.lease.beatSequence = beat.sequence;
        rows.lease.lastBeatMs = clock();
        rows.lease.expiresAtMs = clock() + 600_000;
        rows.lease.revision++;
        await saveExecution(client, orgId, rows);
        return { renewed: true, expiresAtMs: rows.lease.expiresAtMs };
      });
    },
    async stop(orgId, attemptId, reason, actor) {
      return store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project);
        await fenceExecution(client, orgId, rows, reason, clock());
        await store.audit(client, orgId, { atMs: clock(), action: 'stop', actor: actor.pubkey, attemptId, reason });
        return { state: rows.attempt.state, generation: rows.attempt.generation };
      });
    },
    async expire(orgId) {
      return store.locked(orgId, async client => {
        const attempts = (await client.query(`SELECT a.id FROM dispatcher_attempts a JOIN dispatcher_leases l
          ON a.org_id=l.org_id AND a.lease_id=l.id WHERE a.org_id=$1 AND a.state IN ('reserved','launching','running')
          AND (l.row->>'expiresAtMs')::bigint <= $2`, [orgId, clock()])).rows;
        for (const { id } of attempts) await fenceExecution(client, orgId, await executionRows(client, orgId, id), 'heartbeat-expired', clock());
        return attempts.length;
      });
    },
    async usage(orgId, attemptId, input, actor) {
      const event = UsageEventSchema.parse(input);
      return store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project);
        if (!rows.attempt.producerIdentityIds.includes(actor.pubkey) || event.attemptId !== attemptId) reject('permission_denied', 403);
        const prior = (await client.query('SELECT row FROM dispatcher_usage WHERE org_id=$1 AND event_id=$2', [orgId, event.id])).rows[0]?.row;
        if (prior) {
          if (canonicalHash(prior) !== canonicalHash(event)) reject('idempotency_conflict');
          return { replayed: true, state: rows.attempt.state };
        }
        const historical = (await client.query('SELECT row FROM dispatcher_attempt_generations WHERE org_id=$1 AND attempt_id=$2 AND generation=$3',
          [orgId, attemptId, event.generation])).rows[0];
        if (!historical || event.accountId !== rows.attempt.candidate.accountId
          || event.charges.some(c => c.accountId !== event.accountId || !rows.lease.charges.some(h => h.windowId === c.windowId && h.unit === c.unit))) reject('account_binding_changed');
        // Old-generation receipts settle financial history; they never authorize execution or heartbeat renewal.
        await client.query('INSERT INTO dispatcher_usage VALUES($1,$2,$3,$4,$5,$6,$7)',
          [orgId, event.id, attemptId, event.accountId, event.requestId, event.generation, event]);
        rows.attempt.usage.push(event);
        rows.lease.revision++;
        const summary = usageSummary(rows.attempt, rows.lease);
        for (const charge of rows.lease.charges) {
          const observed = summary.windows[charge.windowId];
          if (!observed) continue;
          const key = JSON.stringify([charge.accountId, charge.windowId, charge.unit]);
          const needed = Math.max(0, (observed.unknown ? Math.max(charge.maxLiability, observed.S) : observed.S)
            - (rows.lease.reflected?.[key] || 0));
          const hold = rows.lease.holds.find(h => h.accountId === charge.accountId && h.windowId === charge.windowId && h.unit === charge.unit);
          if (hold) hold.amount = Math.max(hold.amount, needed);
          else rows.lease.holds.push({ accountId: charge.accountId, windowId: charge.windowId, unit: charge.unit, amount: needed });
          if (terminal.has(rows.attempt.state) && needed > 0) rows.lease.state = 'reconciled';
          if (observed.S > charge.maxLiability || observed.unknown) await client.query(`INSERT INTO dispatcher_account_freezes
            VALUES($1,$2,'usage_unbounded',$3) ON CONFLICT(org_id,account_id) DO NOTHING`,
          [orgId, charge.accountId, { attemptId, eventId: event.id }]);
        }
        if (!terminal.has(rows.attempt.state) && (summary.stop || summary.stopNewCalls)) {
          if (!rows.fenced) await fenceExecution(client, orgId, rows, summary.stop ? 'stop-loss' : 'unknown-usage', clock());
          await makeBudgetAsk(client, orgId, rows, summary, clock());
        }
        await saveExecution(client, orgId, rows);
        return { replayed: false, state: rows.attempt.state, summary };
      });
    },
    async artifact(orgId, attemptId, input, capability, actor) {
      const artifact = ArtifactSchema.parse(input);
      return store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project);
        if (rows.fenced || !rows.attempt.producerIdentityIds.includes(actor.pubkey)
          || rows.attempt.generation !== capability.generation || rows.attempt.launchToken !== capability.launchToken) reject('attempt_conflict');
        if (rows.attempt.artifact && canonicalHash(rows.attempt.artifact) !== canonicalHash(artifact)) reject('attempt_conflict');
        rows.attempt.artifact = artifact;
        rows.attempt.state = 'awaiting_acceptance';
        await saveExecution(client, orgId, rows);
        return rows.attempt;
      });
    },
    async repairOutbox(orgId, commandId, actor) {
      return store.locked(orgId, async client => {
        const command = (await client.query('SELECT * FROM dispatcher_outbox WHERE org_id=$1 AND id=$2', [orgId, commandId])).rows[0];
        if (!command || command.state !== 'poison') reject('attempt_conflict');
        const rows = await executionRows(client, orgId, command.attempt_id);
        await requireIdentity(client, orgId, actor, rows.attempt.project, true, rows.attempt.producerIdentityIds);
        if (rows.attempt.generation !== Number(command.generation) || terminal.has(rows.attempt.state)) reject('attempt_conflict');
        const id = await enqueue(client, orgId, rows.attempt, command.command === 'stop' ? 'stop' : 'observe', command.row, clock());
        await store.audit(client, orgId, { atMs: clock(), action: 'outbox-repair', actor: actor.pubkey, previous: command.id, id });
        return id;
      });
    },
  };
}
