import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { adjudicateAcceptance, createVerificationJob, claimVerificationJob, VerifierGrantSchema,
  JOB_LEASE_MS } from './acceptance.mjs';
import { canonicalHash, canonicalJson } from './snapshot.mjs';
import { requireIdentity, storedScopeAllows, reject } from './admission.mjs';
import { executionRows, saveExecution, fenceExecution } from './executor.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const VerifyRequestSchema = z.strictObject({ schemaVersion: z.literal(1), artifactHash: text,
  cardRevision: integer, drillSpecId: text, featureRegistryHash: text, idempotencyKey: text });
const ClaimRequestSchema = z.strictObject({ grantId: text, machine: text, capabilityReportHash: text });
const BeatSchema = z.strictObject({ jobNonce: text, sequence: integer.min(1), processIdentity: z.json() });
const SubmissionSchema = z.strictObject({ schemaVersion: z.literal(1), jobId: text, jobNonce: text,
  cardRevision: integer, artifactHash: text, testedSha: text.nullable(), drillSpecId: text,
  probeResults: z.array(z.strictObject({ probeId: text, result: z.enum(['pass','fail','skip']) })),
  result: z.enum(['pass','fail']), evidenceRef: z.string().regex(/^sha256:[0-9a-f]{64}$/) });

async function identityFor(client, orgId, actor, project, roles) {
  const identity = (await client.query('SELECT * FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, actor.pubkey])).rows[0];
  if (!identity || identity.revoked_at != null || !storedScopeAllows(identity, project, roles)) reject('permission_denied', 403);
  return identity;
}

function grantRecord(row) {
  if (!row) reject('permission_denied', 403);
  return VerifierGrantSchema.parse({ id: row.id, identityId: row.identity_id, project: row.project,
    machine: row.machine, allowedDrillSpecIds: row.allowed_drill_spec_ids, expiresAtMs: Number(row.expires_at_ms),
    grantedBy: row.granted_by, revokedAtMs: row.revoked_at_ms == null ? null : Number(row.revoked_at_ms) });
}

// The durable row holds a nonce hash. Plaintext exists only in the signed claim response and submission.
export function verificationJobProjection(row, nonce, grant) {
  return { id: row.id, attemptId: row.attempt_id, artifactHash: row.artifact_hash, testedSha: row.tested_sha,
    cardRevision: Number(row.card_revision), drillSpecId: row.drill_spec_id, probeIds: row.probe_ids,
    registryHash: row.registry_hash, state: row.state === 'queued' ? 'queued' : ['passed','failed'].includes(row.state) ? 'complete' : 'claimed',
    verifierGrantId: row.verifier_grant_id, nonce, expiresAtMs: row.row.expiresAtMs,
    createdAtMs: Number(row.created_at_ms), lease: row.verifier_grant_id ? {
      verifierPrincipal: grant.identityId, machine: grant.machine, grantId: grant.id,
      leaseExpiresAtMs: Number(row.lease_expires_at_ms) } : null };
}

export function createVerifier({ store, evidence, clock = Date.now, reserveVerification = null }) {
  const getJob = async (client, orgId, id) => {
    const job = (await client.query('SELECT * FROM dispatcher_verification_jobs WHERE org_id=$1 AND id=$2', [orgId, id])).rows[0];
    if (!job) reject('job_missing', 404);
    return job;
  };
  const getGrant = async (client, orgId, id) => {
    const row = (await client.query('SELECT * FROM dispatcher_verifier_grants WHERE org_id=$1 AND id=$2', [orgId, id])).rows[0];
    const grant = grantRecord(row);
    if (grant.revokedAtMs !== null || grant.expiresAtMs <= clock()) reject('permission_denied', 403);
    return { row, grant };
  };
  const currentCard = async (client, orgId, attempt) => {
    const record = (await client.query('SELECT revision,row FROM dispatcher_cards WHERE org_id=$1 AND project=$2 AND card=$3',
      [orgId, attempt.project, attempt.card])).rows[0];
    if (!record || Number(record.revision) !== attempt.cardRevision) reject('card_stale');
    return record.row;
  };
  const service = {
    async registerGrant(orgId, input, actor) {
      const request = VerifierGrantSchema.omit({ grantedBy: true, revokedAtMs: true }).extend({ expectedRevision: integer, revoked: z.boolean() }).parse(input);
      return store.locked(orgId, async client => {
        await identityFor(client, orgId, actor, request.project, ['owner']);
        await identityFor(client, orgId, { pubkey: request.identityId }, request.project, ['approver','owner']);
        const producers = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1 AND project=$2
          AND row->'producerIdentityIds' ? $3`, [orgId, request.project, actor.pubkey])).rows;
        if (actor.pubkey === request.identityId && producers.length) reject('permission_denied', 403);
        const previous = (await client.query('SELECT * FROM dispatcher_verifier_grants WHERE org_id=$1 AND id=$2', [orgId, request.id])).rows[0];
        if (Number(previous?.revision || 0) !== request.expectedRevision) reject('grant_stale');
        if (previous && (previous.project !== request.project || previous.identity_id !== request.identityId || previous.machine !== request.machine)) reject('grant_stale');
        if (!request.revoked && request.expiresAtMs <= clock()) reject('grant_expired');
        const grant = VerifierGrantSchema.parse({ id: request.id, identityId: request.identityId, project: request.project,
          machine: request.machine, allowedDrillSpecIds: request.allowedDrillSpecIds, expiresAtMs: request.expiresAtMs,
          grantedBy: actor.pubkey, revokedAtMs: request.revoked ? clock() : null });
        await client.query(`INSERT INTO dispatcher_verifier_grants VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
          ON CONFLICT(org_id,id) DO UPDATE SET allowed_drill_spec_ids=EXCLUDED.allowed_drill_spec_ids,
          expires_at_ms=EXCLUDED.expires_at_ms,revoked_at_ms=EXCLUDED.revoked_at_ms,revision=EXCLUDED.revision,row=EXCLUDED.row`,
        [orgId, grant.id, grant.identityId, grant.project, grant.machine, JSON.stringify(grant.allowedDrillSpecIds),
          grant.expiresAtMs, grant.grantedBy, grant.revokedAtMs, request.expectedRevision + 1, grant]);
        if (previous) await client.query(`UPDATE dispatcher_verification_jobs SET state='stopping',nonce_hash=NULL,updated_at_ms=$3
          WHERE org_id=$1 AND verifier_grant_id=$2 AND state='running'`, [orgId, grant.id, clock()]);
        await store.audit(client, orgId, { action: request.revoked ? 'verifier-revoked' : 'verifier-registered',
          actor: actor.pubkey, atMs: clock(), grantId: grant.id, revision: request.expectedRevision + 1 });
        return { ...grant, revision: request.expectedRevision + 1 };
      });
    },
    async enqueue(orgId, attemptId, input, actor) {
      const request = VerifyRequestSchema.parse(input);
      return store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project);
        const route = `/dispatch/${attemptId}/verify`;
        const hash = canonicalHash(request);
        const previous = (await client.query('SELECT request_hash,response FROM dispatcher_idempotency WHERE org_id=$1 AND project=$2 AND route=$3 AND key=$4',
          [orgId, rows.attempt.project, route, request.idempotencyKey])).rows[0];
        if (previous) {
          if (previous.request_hash !== hash) reject('idempotency_conflict');
          return { ...previous.response, replayed: true };
        }
        const card = await currentCard(client, orgId, rows.attempt);
        if (card.drillSpecId !== request.drillSpecId || card.featureRegistryHash !== request.featureRegistryHash) reject('card_stale');
        const spec = await evidence(client, orgId, 'drill', card.drillSpecId);
        if (spec.project !== card.project || spec.registryHash !== card.featureRegistryHash) reject('drill_stale');
        const created = createVerificationJob({ attempt: rows.attempt, request, nowMs: clock(), probeIds: spec.probeIds });
        if (!created.ok) reject(created.code, created.status);
        const active = (await client.query(`SELECT id FROM dispatcher_verification_jobs WHERE org_id=$1 AND attempt_id=$2
          AND artifact_hash=$3 AND card_revision=$4 AND drill_spec_id=$5 AND registry_hash=$6
          AND state IN ('queued','running','stopping','reconciling')`,
        [orgId, attemptId, request.artifactHash, request.cardRevision, request.drillSpecId, request.featureRegistryHash])).rows[0];
        const id = active?.id || `job-${randomUUID()}`;
        actor.checkOrchestrator?.();
        if (!active) await client.query(`INSERT INTO dispatcher_verification_jobs
          (org_id,id,project,attempt_id,artifact_hash,tested_sha,card_revision,drill_spec_id,registry_hash,probe_ids,state,created_at_ms,updated_at_ms,row)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11,$11,$12)`,
        [orgId, id, card.project, attemptId, request.artifactHash, created.job.testedSha, request.cardRevision,
          request.drillSpecId, request.featureRegistryHash, JSON.stringify(spec.probeIds), clock(),
          { expiresAtMs: created.job.expiresAtMs, specHash: canonicalHash(spec) }]);
        const response = { schemaVersion: 1, jobId: id, state: 'queued', replayed: false };
        await client.query('INSERT INTO dispatcher_idempotency VALUES($1,$2,$3,$4,$5,$6,$7)',
          [orgId, card.project, route, request.idempotencyKey, hash, response, clock()]);
        await store.audit(client, orgId, { action: 'verification-queued', actor: actor.pubkey, atMs: clock(), jobId: id, attemptId });
        return response;
      });
    },
    async claim(orgId, input, actor) {
      const request = ClaimRequestSchema.parse(input);
      return store.locked(orgId, async client => {
        const { row: grantRow, grant } = await getGrant(client, orgId, request.grantId);
        const identity = await identityFor(client, orgId, actor, grant.project, ['approver','owner']);
        if (actor.pubkey !== grant.identityId || request.machine !== grant.machine) reject('permission_denied', 403);
        const jobs = (await client.query(`SELECT * FROM dispatcher_verification_jobs WHERE org_id=$1 AND project=$2
          AND state='queued' AND drill_spec_id=ANY($3::text[]) ORDER BY created_at_ms,id FOR UPDATE SKIP LOCKED`,
        [orgId, grant.project, grant.allowedDrillSpecIds])).rows;
        for (const job of jobs) {
          const { attempt } = await executionRows(client, orgId, job.attempt_id);
          if (attempt.producerIdentityIds.includes(actor.pubkey)) continue;
          await currentCard(client, orgId, attempt);
          const spec = await evidence(client, orgId, 'drill', job.drill_spec_id);
          if (spec.machine !== grant.machine || canonicalHash(spec) !== job.row.specHash
            || spec.registryHash !== job.registry_hash || job.row.expiresAtMs <= clock()) continue;
          if (spec.kind === 'manual') {
            if (identity.kind !== 'human' || request.capabilityReportHash !== canonicalHash(spec)) reject('permission_denied', 403);
          } else {
            if (!reserveVerification) reject('verification_admission_unavailable', 503);
            await reserveVerification(client, { orgId, job, spec, grant, capabilityReportHash: request.capabilityReportHash });
          }
          const nonce = randomBytes(32).toString('hex');
          const projected = verificationJobProjection(job, null, grant);
          const claimed = claimVerificationJob({ job: projected, grant, verifier: { principalId: actor.pubkey },
            machine: request.machine, nowMs: clock(), nonce });
          if (!claimed.ok) reject(claimed.code, claimed.status);
          await client.query(`UPDATE dispatcher_verification_jobs SET state='running',verifier_grant_id=$3,grant_revision=$4,
            nonce_hash=$5,claim_sequence=1,lease_expires_at_ms=$6,last_beat_ms=$7,updated_at_ms=$7 WHERE org_id=$1 AND id=$2`,
          [orgId, job.id, grant.id, Number(grantRow.revision), canonicalHash(nonce), clock() + JOB_LEASE_MS, clock()]);
          await store.audit(client, orgId, { action: 'verification-claimed', actor: actor.pubkey, atMs: clock(), jobId: job.id, grantId: grant.id });
          return { schemaVersion: 1, job: claimed.job, spec };
        }
        return { schemaVersion: 1, job: null };
      });
    },
    async heartbeat(orgId, jobId, input, actor) {
      const request = BeatSchema.parse(input);
      return store.locked(orgId, async client => {
        const job = await getJob(client, orgId, jobId);
        const { row, grant } = await getGrant(client, orgId, job.verifier_grant_id);
        await identityFor(client, orgId, actor, job.project, ['approver','owner']);
        if (grant.identityId !== actor.pubkey) reject('permission_denied', 403);
        if (job.state !== 'running' || Number(row.revision) !== Number(job.grant_revision)
          || job.nonce_hash !== canonicalHash(request.jobNonce) || Number(job.lease_expires_at_ms) <= clock()) reject('job_stale');
        if (job.process_identity && canonicalJson(job.process_identity) !== canonicalJson(request.processIdentity)) reject('job_stale');
        if (request.sequence <= Number(job.claim_sequence)) return { renewed: false };
        const expiresAtMs = Math.min(clock() + JOB_LEASE_MS, job.row.expiresAtMs);
        await client.query(`UPDATE dispatcher_verification_jobs SET claim_sequence=$3,last_beat_ms=$4,lease_expires_at_ms=$5,
          process_identity=$6,updated_at_ms=$4 WHERE org_id=$1 AND id=$2`,
        [orgId, jobId, request.sequence, clock(), expiresAtMs, request.processIdentity]);
        return { renewed: true, expiresAtMs };
      });
    },
    async accept(orgId, attemptId, input, actor) {
      const submission = SubmissionSchema.parse(input);
      const outcome = await store.locked(orgId, async client => {
        const rows = await executionRows(client, orgId, attemptId);
        await identityFor(client, orgId, actor, rows.attempt.project, ['approver','owner']);
        if (rows.attempt.producerIdentityIds.includes(actor.pubkey)) reject('permission_denied', 403);
        const job = await getJob(client, orgId, submission.jobId);
        const { row: grantRow, grant } = await getGrant(client, orgId, job.verifier_grant_id);
        if (grant.identityId !== actor.pubkey || job.project !== rows.attempt.project) reject('permission_denied', 403);
        const card = await currentCard(client, orgId, rows.attempt);
        const spec = await evidence(client, orgId, 'drill', job.drill_spec_id);
        if (job.attempt_id !== attemptId || Number(job.grant_revision) !== Number(grantRow.revision)
          || job.nonce_hash !== canonicalHash(submission.jobNonce) || card.featureRegistryHash !== job.registry_hash
          || canonicalHash(spec) !== job.row.specHash || card.drillSpecId !== job.drill_spec_id) reject('job_stale');
        const resultHash = canonicalHash(submission);
        if (job.result_hash) {
          if (job.result_hash !== resultHash) {
            await store.audit(client, orgId, { action: 'acceptance-conflict', actor: actor.pubkey, atMs: clock(), jobId: job.id, resultHash });
            return { error: 'acceptance_conflict' };
          }
          const acceptance = (await client.query('SELECT row FROM dispatcher_acceptances WHERE org_id=$1 AND id=$2', [orgId, job.acceptance_id])).rows[0]?.row;
          return { schemaVersion: 1, acceptance, replayed: true };
        }
        if (job.state !== 'running') reject('job_stale');
        const acceptances = (await client.query('SELECT row FROM dispatcher_acceptances WHERE org_id=$1 AND attempt_id=$2', [orgId, attemptId])).rows.map(r => r.row);
        const result = adjudicateAcceptance({ submission, verifier: { principalId: actor.pubkey, project: rows.attempt.project },
          attempt: rows.attempt, job: verificationJobProjection(job, submission.jobNonce, grant), grant, acceptances, nowMs: clock() });
        for (const event of result.events) await store.audit(client, orgId, event);
        if (!result.ok) return { error: result.code, status: result.status };
        const acceptance = result.acceptance;
        await client.query('INSERT INTO dispatcher_acceptances(org_id,id,attempt_id,row,job_id) VALUES($1,$2,$3,$4,$5)',
          [orgId, acceptance.id, attemptId, acceptance, job.id]);
        await client.query(`UPDATE dispatcher_verification_jobs SET state=$3,result_hash=$4,acceptance_id=$5,updated_at_ms=$6
          WHERE org_id=$1 AND id=$2`, [orgId, job.id, acceptance.result === 'pass' ? 'passed' : 'failed', resultHash, acceptance.id, clock()]);
        rows.attempt.acceptance = acceptance;
        if (rows.generation.usageSettled && rows.generation.stopProof && ['reconciled','released'].includes(rows.lease.state) && !rows.lease.claims.length) {
          rows.attempt.state = acceptance.result === 'pass' ? 'accepted' : 'failed';
          rows.attempt.endedAtMs = clock();
          await saveExecution(client, orgId, rows);
        } else {
          await fenceExecution(client, orgId, rows, 'verification-complete', clock());
        }
        return { schemaVersion: 1, acceptance, replayed: false };
      });
      if (outcome.error) reject(outcome.error, outcome.status || 409);
      return outcome;
    },
    async reconcile(orgId) {
      return store.locked(orgId, async client => {
        await client.query(`UPDATE dispatcher_verification_jobs SET state='stopping',nonce_hash=NULL,updated_at_ms=$2
          WHERE org_id=$1 AND state='running' AND lease_expires_at_ms<=$2`, [orgId, clock()]);
        const attempts = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1 AND row->'acceptance' <> 'null'::jsonb
          AND state NOT IN ('accepted','failed','expired')`, [orgId])).rows;
        for (const { id } of attempts) {
          const rows = await executionRows(client, orgId, id);
          if (!rows.attempt.acceptance || !rows.generation.usageSettled || !rows.generation.stopProof
            || !['reconciled','released'].includes(rows.lease.state) || rows.lease.claims.length) continue;
          rows.attempt.state = rows.attempt.acceptance.result === 'pass' ? 'accepted' : 'failed';
          rows.attempt.endedAtMs = clock();
          await saveExecution(client, orgId, rows);
        }
      });
    },
  };
  return service;
}
