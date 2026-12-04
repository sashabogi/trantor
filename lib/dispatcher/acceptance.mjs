// #14672 (B2): verified acceptance — docs/TDD-dispatcher.md §3.1. The pure trust chain an
// acceptance must survive before it may enable done or fitness: active verifier grant, leased
// job, nonce/artifact/revision freshness, independence from producing identities, probes passed.
// B6 supplies authenticated state; a producer's own report of verification never promotes. Pure.

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AcceptanceSchema } from './schemas.mjs';

const sha = (value) => createHash('sha256').update(value).digest('hex');
const text = z.string().min(1).max(8192);
const short = z.string().min(1).max(200);

export const JOB_LEASE_MS = 30 * 60_000;
export const JOB_TTL_MS = 24 * 3600_000;

// The acceptance submission of §3.1 `POST /dispatch/:id/acceptance`, exactly its named fields.
const SubmissionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  jobId: short,
  jobNonce: short,
  cardRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  artifactHash: short,
  testedSha: z.string().min(1).max(200).nullable(),
  drillSpecId: short,
  probeResults: z.array(z.strictObject({ probeId: short, result: z.enum(['pass', 'fail', 'skip']) })).max(100),
  result: z.enum(['pass', 'fail']),
  evidenceRef: text,
});

// A verification job as enqueued by §3.1 `POST /dispatch/:id/verify` and claimed through
// `/dispatcher/verification-jobs/claim`. The lease is the verifier's current exclusive hold.
const JobSchema = z.strictObject({
  id: short,
  attemptId: short,
  artifactHash: short,
  testedSha: z.string().min(1).max(200).nullable(),
  cardRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  drillSpecId: short,
  probeIds: z.array(short).max(100),
  registryHash: short,
  state: z.enum(['queued', 'claimed', 'complete', 'expired']),
  verifierGrantId: z.string().min(1).max(200).nullable(),
  nonce: z.string().min(1).max(200).nullable(),
  expiresAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  idempotencyKey: short.optional(),
  createdAtMs: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  lease: z.strictObject({
    verifierPrincipal: short,
    machine: short,
    grantId: z.string().min(1).max(200).nullable(),
    leaseExpiresAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }).nullable(),
});

// A VerifierGrant (§3.1): owner-registered authority binding one identity, project, machine and
// drill-spec allowlist. An active explicit grant is required; project write/dispatch authority
// alone is insufficient and no new role rank is invented here.
export const VerifierGrantSchema = z.strictObject({
  id: short,
  identityId: short,
  project: short,
  machine: short,
  allowedDrillSpecIds: z.array(short).max(100),
  expiresAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  grantedBy: short,
  revokedAtMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
});

export function validateAcceptanceRecord(record) {
  const parsed = AcceptanceSchema.safeParse(record);
  return parsed.success ? parsed.data : null;
}

function parseWith(schema, value) {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

// Grant authority state: an expired or revoked grant authorizes nothing (D21).
export function grantState(grant, nowMs) {
  if (grant == null) return 'missing';
  if (grant.revokedAtMs != null) return 'revoked';
  if (Number(grant.expiresAtMs) <= nowMs) return 'expired';
  return 'active';
}

// The deterministic Acceptance ID: the same committed result replays to the same ID, and a fresh
// verification job (the only path a conflicting result may take) yields a fresh ID.
export function acceptanceId({ attemptId, jobId, drillSpecId, artifactHash, testedSha, cardRevision, result }) {
  const core = sha(`${attemptId}\u0000${jobId}\u0000${drillSpecId}\u0000${artifactHash}\u0000${String(testedSha)}\u0000${Number(cardRevision)}\u0000${result}`);
  return `acc-${core.slice(0, 24)}`;
}

const outcome = (ok, status, code, reasons, extra = {}) => ({
  ok, status, code, reasons: reasons.map(reason => ({ code: reason, resource: null, retryAtMs: null })),
  idempotent: false, pending: false, acceptance: null, events: [], ...extra,
});

// Adjudicate one signed acceptance submission (§3.1, D21) over hub-supplied authenticated state:
// verifier principal, executor attempt, leased job, grant and the attempt's committed
// acceptances. Producer/revoked reject 403; stale job/artifact/revision and conflicts 409 with a
// preserved audit event; exact duplicates replay idempotently; a skipped probe stays pending.
export function adjudicateAcceptance({ submission, verifier, attempt, job, grant, acceptances = [], nowMs }) {
  const body = parseWith(SubmissionSchema, submission);
  if (!body) return outcome(false, 422, 'schema_invalid', ['schema_invalid']);
  if (verifier == null || !verifier.principalId || !verifier.project) {
    return outcome(false, 403, 'permission_denied', ['verifier_unauthenticated']);
  }
  const parsedJob = parseWith(JobSchema, job);
  if (!parsedJob) return outcome(false, 409, 'decision_stale', ['job_not_found']);
  const producers = new Set(Array.isArray(attempt?.producerIdentityIds) ? attempt.producerIdentityIds.map(String) : []);

  // 403 — authority: project scope, then independence, then the explicit grant.
  if (String(attempt?.project || '') !== String(verifier.project)) {
    return outcome(false, 403, 'permission_denied', ['wrong_project']);
  }
  if (producers.has(String(verifier.principalId))) {
    // An identity in the producing set cannot submit acceptance even holding owner/approver scope.
    return outcome(false, 403, 'permission_denied', ['producer_identity']);
  }
  const state = grantState(parseWith(VerifierGrantSchema, grant), nowMs);
  if (state !== 'active') {
    return outcome(false, 403, 'permission_denied', [`grant_${state}`]);
  }
  if (String(grant.identityId) !== String(verifier.principalId)) {
    return outcome(false, 403, 'permission_denied', ['grant_identity_mismatch']);
  }
  if (String(grant.project) !== String(attempt.project)) {
    return outcome(false, 403, 'permission_denied', ['wrong_project']);
  }
  if (!grant.allowedDrillSpecIds.includes(String(body.drillSpecId))) {
    return outcome(false, 403, 'permission_denied', ['drill_spec_not_granted']);
  }

  // Job ownership and host: the job must be currently leased by this verifier on its grant machine.
  if (parsedJob.attemptId !== String(attempt?.id || '')) {
    return outcome(false, 409, 'decision_stale', ['job_attempt_mismatch']);
  }
  if (parsedJob.lease == null || parsedJob.lease.verifierPrincipal !== String(verifier.principalId)) {
    return outcome(false, 403, 'permission_denied', ['job_not_leased']);
  }
  if (parsedJob.lease.machine !== String(grant.machine)) {
    return outcome(false, 403, 'permission_denied', ['host_not_granted']);
  }
  if (parsedJob.verifierGrantId != null && parsedJob.verifierGrantId !== String(grant.id)) {
    return outcome(false, 403, 'permission_denied', ['job_grant_mismatch']);
  }

  // 409 — freshness: expired job/lease, rotated nonce, stale artifact or card revision.
  if (Number(parsedJob.expiresAtMs) <= nowMs) {
    return outcome(false, 409, 'decision_stale', ['job_expired']);
  }
  if (Number(parsedJob.lease.leaseExpiresAtMs) <= nowMs) {
    return outcome(false, 409, 'decision_stale', ['job_lease_expired']);
  }
  if (String(body.jobNonce) !== String(parsedJob.nonce)) {
    return outcome(false, 409, 'decision_stale', ['job_nonce_stale']);
  }
  if (String(body.jobId) !== String(parsedJob.id)) {
    return outcome(false, 409, 'decision_stale', ['job_id_mismatch']);
  }
  if (String(body.artifactHash) !== String(parsedJob.artifactHash)) {
    return outcome(false, 409, 'snapshot_stale', ['artifact_stale']);
  }
  const publishedHash = String(attempt?.artifact?.contentHash || '');
  if (publishedHash === '' || publishedHash !== String(parsedJob.artifactHash)) {
    // The published artifact is immutable: a job that no longer names it is stale, never re-badged.
    return outcome(false, 409, 'snapshot_stale', ['artifact_mismatch']);
  }
  if (String(body.testedSha ?? '') !== String(parsedJob.testedSha ?? '')) {
    return outcome(false, 409, 'snapshot_stale', ['tested_sha_stale']);
  }
  if (String(body.drillSpecId) !== String(parsedJob.drillSpecId)) {
    return outcome(false, 409, 'decision_stale', ['drill_spec_mismatch']);
  }
  if (Number(body.cardRevision) !== Number(attempt?.cardRevision) || Number(parsedJob.cardRevision) !== Number(attempt?.cardRevision)) {
    return outcome(false, 409, 'card_stale', ['card_revision_stale']);
  }

  // Required feature probes must pass; a skip is pending, a failed probe forces a failed drill.
  const probes = new Map(body.probeResults.map(probe => [String(probe.probeId), probe.result]));
  for (const probeId of parsedJob.probeIds) {
    const result = probes.get(String(probeId));
    if (result === undefined || result === 'skip') {
      return outcome(false, 409, 'decision_stale', ['probe_skipped'], { pending: true });
    }
    if (result === 'fail' && body.result === 'pass') {
      return outcome(false, 409, 'decision_stale', ['probe_failed']);
    }
  }

  const idempotencyKey = `${String(attempt.id)}\u0000${body.result}\u0000${body.artifactHash}\u0000${String(body.testedSha)}\u0000${Number(body.cardRevision)}\u0000${body.drillSpecId}\u0000${body.evidenceRef}\u0000${String(verifier.principalId)}`;
  const valid = (acceptances || []).map(validateAcceptanceRecord).filter(Boolean);
  const duplicate = valid.find(existing =>
    existing.attemptId === String(attempt.id) && `${existing.attemptId}\u0000${existing.result}\u0000${existing.artifactHash}\u0000${String(existing.testedSha)}\u0000${Number(existing.cardRevision)}\u0000${existing.drill}\u0000${existing.evidenceRef}\u0000${existing.verifier}` === idempotencyKey);
  if (duplicate) {
    return { ok: true, status: 200, code: null, reasons: [], idempotent: true, pending: false,
      acceptance: duplicate, enablesDone: duplicate.result === 'pass', events: [] };
  }
  // A conflicting result on an attempt that already carries a verdict is preserved as an audit
  // event and rejected: verdicts never flip, disagreement is resolved by a rescue attempt (D9).
  const conflicting = valid.filter(existing => existing.attemptId === String(attempt.id) && existing.result !== body.result);
  const terminal = ['cancelled', 'expired'].includes(String(attempt?.state))
    || (String(attempt?.state) === 'failed' && body.result === 'pass');
  if (conflicting.length || terminal) {
    return outcome(false, 409, 'attempt_conflict', conflicting.length ? ['acceptance_conflict'] : ['attempt_terminal'], {
      events: conflicting.map(existing => ({
        id: `aud-${sha(`${existing.id}\u0000${parsedJob.id}\u0000${body.result}\u0000${nowMs}`).slice(0, 24)}`,
        kind: 'acceptance_conflict', attemptId: String(attempt.id), jobId: String(parsedJob.id),
        existingResult: existing.result, submittedResult: body.result, atMs: nowMs, preserved: true,
      })),
    });
  }

  const record = {
    id: acceptanceId({ attemptId: String(attempt.id), jobId: String(parsedJob.id), drillSpecId: body.drillSpecId,
      artifactHash: body.artifactHash, testedSha: body.testedSha, cardRevision: Number(body.cardRevision), result: body.result }),
    verifier: String(verifier.principalId), cardRevision: Number(body.cardRevision), attemptId: String(attempt.id),
    artifactHash: String(body.artifactHash), testedSha: body.testedSha === null ? null : String(body.testedSha),
    drill: String(body.drillSpecId), result: body.result, evidenceRef: String(body.evidenceRef), atMs: Number(nowMs),
  };
  return {
    ok: true, status: 200, code: null, reasons: [], idempotent: false, pending: false,
    acceptance: record, enablesDone: record.result === 'pass',
    events: [{ id: `aud-${sha(`${record.id}\u0000${nowMs}`).slice(0, 24)}`, kind: record.result === 'pass' ? 'acceptance_committed' : 'drill_failed',
      attemptId: record.attemptId, jobId: String(parsedJob.id), atMs: Number(nowMs) }],
  };
}

// Enqueue one verification job (§3.1 verify request): validates the immutable published artifact
// and current revision, derives the job so a repeat returns the same job, never starts a worker.
export function createVerificationJob({ attempt, request, jobs = [], nowMs, ttlMs = JOB_TTL_MS, probeIds = [] }) {
  const parsed = parseWith(z.strictObject({
    schemaVersion: z.literal(1), artifactHash: short, cardRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    drillSpecId: short, featureRegistryHash: short, idempotencyKey: short,
  }), request);
  if (!parsed) return { ok: false, status: 422, code: 'schema_invalid', reasons: ['schema_invalid'] };
  const publishedHash = String(attempt?.artifact?.contentHash || '');
  if (publishedHash === '') return { ok: false, status: 422, code: 'claims_invalid', reasons: ['artifact_not_published'] };
  if (String(parsed.artifactHash) !== publishedHash) return { ok: false, status: 409, code: 'snapshot_stale', reasons: ['artifact_stale'] };
  if (Number(parsed.cardRevision) !== Number(attempt?.cardRevision)) return { ok: false, status: 409, code: 'card_stale', reasons: ['card_revision_stale'] };
  const id = `job-${sha(`${attempt.id}\u0000${parsed.artifactHash}\u0000${Number(parsed.cardRevision)}\u0000${parsed.drillSpecId}`).slice(0, 24)}`;
  const existing = (jobs || []).find(candidate => candidate.id === id || candidate.idempotencyKey === parsed.idempotencyKey);
  if (existing) return { ok: true, status: 200, job: existing, idempotent: true };
  const job = {
    id, idempotencyKey: parsed.idempotencyKey, attemptId: String(attempt.id),
    artifactHash: String(parsed.artifactHash), testedSha: attempt?.artifact?.commitSha == null ? null : String(attempt.artifact.commitSha),
    cardRevision: Number(parsed.cardRevision), drillSpecId: String(parsed.drillSpecId),
    probeIds: (Array.isArray(probeIds) ? probeIds : []).map(String),
    registryHash: String(parsed.featureRegistryHash), state: 'queued', verifierGrantId: null, nonce: null,
    expiresAtMs: Number(nowMs) + Number(ttlMs), createdAtMs: Number(nowMs), lease: null,
  };
  return { ok: true, status: 202, job, idempotent: false };
}

// Claim a queued job for one verifier (§3.1 claim endpoint): installs the 30-minute lease and
// the nonce; re-claiming rotates the nonce so an earlier holder's submission is stale (D21).
export function claimVerificationJob({ job, grant, verifier, machine, nowMs, nonce, leaseMs = JOB_LEASE_MS }) {
  const parsed = parseWith(JobSchema, job);
  const state = grantState(parseWith(VerifierGrantSchema, grant), nowMs);
  if (state !== 'active') {
    return { ok: false, status: 403, code: 'permission_denied', reasons: [`grant_${state}`] };
  }
  if (!parsed) return { ok: false, status: 409, code: 'decision_stale', reasons: ['job_not_found'] };
  if (String(grant.identityId) !== String(verifier?.principalId)) {
    return { ok: false, status: 403, code: 'permission_denied', reasons: ['grant_identity_mismatch'] };
  }
  if (String(grant.machine) !== String(machine)) {
    return { ok: false, status: 403, code: 'permission_denied', reasons: ['host_not_granted'] };
  }
  if (Number(parsed.expiresAtMs) <= nowMs) return { ok: false, status: 409, code: 'decision_stale', reasons: ['job_expired'] };
  if (parsed.state === 'complete') return { ok: false, status: 409, code: 'decision_stale', reasons: ['job_complete'] };
  if (parsed.lease != null && Number(parsed.lease.leaseExpiresAtMs) > nowMs
    && String(parsed.lease.verifierPrincipal) !== String(verifier?.principalId)) {
    return { ok: false, status: 409, code: 'decision_stale', reasons: ['job_leased'] };
  }
  const rotated = String(nonce || `n-${sha(`${parsed.id}\u0000${nowMs}`).slice(0, 16)}`);
  return {
    ok: true, job: {
      ...parsed, state: 'claimed', verifierGrantId: String(grant.id), nonce: rotated,
      lease: { verifierPrincipal: String(verifier.principalId), machine: String(machine),
        grantId: String(grant.id), leaseExpiresAtMs: Number(nowMs) + Number(leaseMs) },
    },
  };
}

// Read-side verification classification for projections (fitness, /telemetry/attempts): an
// acceptance that is unbound, artifact-mismatched or producer-forged is rejected and the attempt
// stays pending — a forged acceptance never counts (D21).
export function classifyAttemptVerification(attempt) {
  if (attempt == null) return { status: 'legacy', acceptance: null, rejected: [] };
  const linked = attempt.executionAttemptId != null
    || (Array.isArray(attempt.producerIdentityIds) && attempt.producerIdentityIds.length > 0);
  const baseline = linked ? 'pending' : 'legacy';
  if (attempt.acceptance == null) return { status: baseline, acceptance: null, rejected: [] };
  const record = validateAcceptanceRecord(attempt.acceptance);
  if (!record) return { status: baseline, acceptance: null, rejected: [{ acceptance: attempt.acceptance, reason: 'acceptance_malformed' }] };
  const bound = record.attemptId === String(attempt.executionAttemptId || attempt.id);
  const revisionOk = attempt.cardRevision === undefined || Number(attempt.cardRevision) === Number(record.cardRevision);
  const producers = new Set([
    ...(Array.isArray(attempt.producerIdentityIds) ? attempt.producerIdentityIds.map(String) : []),
    ...(attempt.seat ? [String(attempt.seat)] : []),
  ]);
  const independent = record.verifier !== '' && !producers.has(record.verifier);
  const declaredHash = String(attempt.artifactHash || attempt.contentHash || attempt.commit || '');
  const artifactOk = declaredHash === '' || declaredHash === record.artifactHash;
  if (!bound || !revisionOk || !independent || !artifactOk) {
    const reason = !bound ? 'acceptance_unbound' : !revisionOk ? 'acceptance_revision_stale'
      : !independent ? 'acceptance_producer_forged' : 'acceptance_artifact_mismatch';
    return { status: baseline, acceptance: null, rejected: [{ acceptance: record, reason }] };
  }
  return { status: record.result === 'pass' ? 'accepted' : 'failed', acceptance: record, rejected: [] };
}
