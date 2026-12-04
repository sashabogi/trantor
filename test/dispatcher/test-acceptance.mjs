// #14672 (B2): verified acceptance — docs/TDD-dispatcher.md §3.1, drills D9/D21 in their pure
// core: only an independent verifier's acceptance commits; producer, delegated-key, revoked,
// wrong-project and stale submissions are rejected; skipped probes block; exact replays are
// idempotent; conflicting results are audited, never last-write-wins.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adjudicateAcceptance, createVerificationJob, claimVerificationJob,
  classifyAttemptVerification, validateAcceptanceRecord, grantState, acceptanceId } from '../../lib/dispatcher/acceptance.mjs';

const nowMs = 1796300000000;
const attempt = (overrides = {}) => ({
  schemaVersion: 1, id: 'exec-1', project: 'trantor', card: 14672, cardRevision: 3,
  decisionId: 'd-1', leaseId: 'l-1', generation: 1, idempotencyKey: 'k-1', requestHash: 'h',
  launchToken: 't-1', producerIdentityIds: ['principal-producer'],
  candidate: { id: 'c-1', provider: 'openai', model: 'gpt-5.5', effort: 'high', accountId: 'a-1',
    harness: 'codex', machine: 'netcup', seatId: 'codex-8:trantor' },
  actualModel: 'gpt-5.5', actualEffort: 'high', state: 'awaiting_acceptance',
  createdAtMs: nowMs - 3600e3, startedAtMs: nowMs - 3500e3, endedAtMs: nowMs - 60e3,
  failure: null, turns: [], usage: [], baseSha: '442ea228',
  artifact: { kind: 'report', commitSha: null, reportRef: 'reports/r-1', contentHash: 'sha256:artifact-1',
    noChangeReason: null, harvestRef: null },
  acceptance: null, swapCount: 0, parentAttemptId: null, ...overrides,
});
const grant = (overrides = {}) => ({
  id: 'g-1', identityId: 'principal-verifier', project: 'trantor', machine: 'mac',
  allowedDrillSpecIds: ['D9'], expiresAtMs: nowMs + 86400e3, grantedBy: 'owner', revokedAtMs: null,
  ...overrides,
});
const job = (overrides = {}) => ({
  id: 'job-1', idempotencyKey: 'idem-1', attemptId: 'exec-1', artifactHash: 'sha256:artifact-1',
  testedSha: null, cardRevision: 3, drillSpecId: 'D9', probeIds: ['probe-feature-x'],
  registryHash: 'sha256:registry-1', state: 'claimed', verifierGrantId: 'g-1', nonce: 'nonce-1',
  expiresAtMs: nowMs + 3600e3, createdAtMs: nowMs - 600e3,
  lease: { verifierPrincipal: 'principal-verifier', machine: 'mac', grantId: 'g-1', leaseExpiresAtMs: nowMs + 1800e3 },
  ...overrides,
});
const submission = (overrides = {}) => ({
  schemaVersion: 1, jobId: 'job-1', jobNonce: 'nonce-1', cardRevision: 3,
  artifactHash: 'sha256:artifact-1', testedSha: null, drillSpecId: 'D9',
  probeResults: [{ probeId: 'probe-feature-x', result: 'pass' }],
  result: 'pass', evidenceRef: 'evidence://drill-runs/1', ...overrides,
});
const verifier = (overrides = {}) => ({ principalId: 'principal-verifier', project: 'trantor', ...overrides });
const run = (overrides = {}) => adjudicateAcceptance({ submission: submission(), verifier: verifier(),
  attempt: attempt(), job: job(), grant: grant(), nowMs, ...overrides });

test('a valid independent verifier acceptance commits and enables done (D9/D21)', () => {
  const result = run();
  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.enablesDone, true);
  assert.deepEqual(result.acceptance, {
    id: result.acceptance.id, verifier: 'principal-verifier', cardRevision: 3, attemptId: 'exec-1',
    artifactHash: 'sha256:artifact-1', testedSha: null, drill: 'D9', result: 'pass',
    evidenceRef: 'evidence://drill-runs/1', atMs: nowMs,
  });
  assert.match(result.acceptance.id, /^acc-[0-9a-f]{24}$/);
  assert.equal(validateAcceptanceRecord(result.acceptance) != null, true);
  assert.equal(result.acceptance.id, acceptanceId({ attemptId: 'exec-1', jobId: 'job-1',
    drillSpecId: 'D9', artifactHash: 'sha256:artifact-1', testedSha: null, cardRevision: 3, result: 'pass' }));
});

test('the producing seat cannot accept its own work, whatever scope it holds (D21)', () => {
  const producer = run({ verifier: verifier({ principalId: 'principal-producer' }) });
  assert.equal(producer.ok, false);
  assert.equal(producer.status, 403);
  assert.equal(producer.reasons[0].code, 'producer_identity');
});

test('a delegated key of the producer resolves to the same principal and is rejected (D21)', () => {
  // The hub resolves signing credentials to registered principals before adjudication; a second
  // key of the producing principal is not independence, and key material never exempts it.
  const delegated = run({ verifier: verifier({ principalId: 'principal-producer', keyId: 'delegated-key-2' }) });
  assert.equal(delegated.ok, false);
  assert.equal(delegated.status, 403);
  assert.equal(delegated.reasons[0].code, 'producer_identity');
});

test('a revoked or expired verifier grant authorizes nothing (D21)', () => {
  const revoked = run({ grant: grant({ revokedAtMs: nowMs - 1 }) });
  assert.equal(revoked.ok, false);
  assert.equal(revoked.status, 403);
  assert.equal(revoked.reasons[0].code, 'grant_revoked');
  const expired = run({ grant: grant({ expiresAtMs: nowMs - 1 }) });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 403);
  assert.equal(expired.reasons[0].code, 'grant_expired');
  assert.equal(grantState(null, nowMs), 'missing');
  const wrongIdentity = run({ grant: grant({ identityId: 'principal-other' }) });
  assert.equal(wrongIdentity.status, 403);
  assert.equal(wrongIdentity.reasons[0].code, 'grant_identity_mismatch');
});

test('a verifier scoped to another project cannot accept this attempt (D21)', () => {
  const wrongProject = run({ verifier: verifier({ project: 'other-project' }) });
  assert.equal(wrongProject.ok, false);
  assert.equal(wrongProject.status, 403);
  assert.equal(wrongProject.reasons[0].code, 'wrong_project');
  const wrongGrantProject = run({ grant: grant({ project: 'other-project' }) });
  assert.equal(wrongGrantProject.status, 403);
  assert.equal(wrongGrantProject.reasons[0].code, 'wrong_project');
});

test('drill specs outside the grant allowlist are refused (§3.1)', () => {
  const result = run({ grant: grant({ allowedDrillSpecIds: ['D21'] }) });
  assert.equal(result.status, 403);
  assert.equal(result.reasons[0].code, 'drill_spec_not_granted');
});

test('a job not currently leased by this verifier is refused (§3.1)', () => {
  const unleased = run({ job: job({ lease: null, state: 'queued', nonce: null, verifierGrantId: null }) });
  assert.equal(unleased.status, 403);
  assert.equal(unleased.reasons[0].code, 'job_not_leased');
  const otherLease = run({ job: job({ lease: { verifierPrincipal: 'principal-other', machine: 'mac', grantId: 'g-1', leaseExpiresAtMs: nowMs + 1800e3 } }) });
  assert.equal(otherLease.status, 403);
  assert.equal(otherLease.reasons[0].code, 'job_not_leased');
  const wrongHost = run({ job: job({ lease: { verifierPrincipal: 'principal-verifier', machine: 'netcup', grantId: 'g-1', leaseExpiresAtMs: nowMs + 1800e3 } }) });
  assert.equal(wrongHost.status, 403);
  assert.equal(wrongHost.reasons[0].code, 'host_not_granted');
});

test('rotated nonce, expired lease and expired job are stale, not forbidden (D21)', () => {
  const rotated = run({ submission: submission({ jobNonce: 'nonce-0' }) });
  assert.equal(rotated.status, 409);
  assert.equal(rotated.reasons[0].code, 'job_nonce_stale');
  const leaseExpired = run({ job: job({ lease: { verifierPrincipal: 'principal-verifier', machine: 'mac', grantId: 'g-1', leaseExpiresAtMs: nowMs - 1 } }) });
  assert.equal(leaseExpired.status, 409);
  assert.equal(leaseExpired.reasons[0].code, 'job_lease_expired');
  const jobExpired = run({ job: job({ expiresAtMs: nowMs - 1 }) });
  assert.equal(jobExpired.status, 409);
  assert.equal(jobExpired.reasons[0].code, 'job_expired');
  const missingJob = run({ job: null });
  assert.equal(missingJob.status, 409);
  assert.equal(missingJob.reasons[0].code, 'job_not_found');
  const malformed = run({ submission: { schemaVersion: 1 } });
  assert.equal(malformed.status, 422);
});

test('a rotated artifact hash or stale card revision is rejected (D21)', () => {
  const artifact = run({ submission: submission({ artifactHash: 'sha256:artifact-2' }) });
  assert.equal(artifact.status, 409);
  assert.equal(artifact.reasons[0].code, 'artifact_stale');
  const republished = run({ submission: submission({ artifactHash: 'sha256:artifact-2' }), job: job({ artifactHash: 'sha256:artifact-2' }) });
  assert.equal(republished.status, 409);
  assert.equal(republished.reasons[0].code, 'artifact_mismatch');
  const revision = run({ submission: submission({ cardRevision: 2 }) });
  assert.equal(revision.status, 409);
  assert.equal(revision.reasons[0].code, 'card_revision_stale');
  const jobRevision = run({ job: job({ cardRevision: 4 }) });
  assert.equal(jobRevision.status, 409);
  assert.equal(jobRevision.reasons[0].code, 'card_revision_stale');
});

test('a skipped required probe blocks the acceptance and leaves it pending (D21)', () => {
  const skipped = run({ submission: submission({ probeResults: [{ probeId: 'probe-feature-x', result: 'skip' }] }) });
  assert.equal(skipped.ok, false);
  assert.equal(skipped.pending, true);
  assert.equal(skipped.reasons[0].code, 'probe_skipped');
  assert.equal(skipped.acceptance, null);
  const missing = run({ submission: submission({ probeResults: [] }) });
  assert.equal(missing.pending, true);
  assert.equal(missing.reasons[0].code, 'probe_skipped');
});

test('a failed probe forces a failed drill; claiming pass is a conflict (§3.1)', () => {
  const claimed = run({ submission: submission({ probeResults: [{ probeId: 'probe-feature-x', result: 'fail' }] }) });
  assert.equal(claimed.status, 409);
  assert.equal(claimed.reasons[0].code, 'probe_failed');
  const honest = run({ submission: submission({ result: 'fail', probeResults: [{ probeId: 'probe-feature-x', result: 'fail' }] }) });
  assert.equal(honest.ok, true);
  assert.equal(honest.acceptance.result, 'fail');
  assert.equal(honest.enablesDone, false);
});

test('an exact duplicate result replays idempotently (D21)', () => {
  const first = run();
  assert.equal(first.ok, true);
  const replay = run({ acceptances: [first.acceptance] });
  assert.equal(replay.ok, true);
  assert.equal(replay.idempotent, true);
  assert.equal(replay.acceptance.id, first.acceptance.id);
  assert.deepEqual(replay.events, []);
});

test('a conflicting result is preserved as an audit event, never last-write-wins (D21)', () => {
  const failed = run({ submission: submission({ result: 'fail' }) });
  assert.equal(failed.ok, true);
  const conflict = run({ acceptances: [failed.acceptance] });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.status, 409);
  assert.equal(conflict.reasons[0].code, 'acceptance_conflict');
  assert.equal(conflict.events.length, 1);
  assert.equal(conflict.events[0].kind, 'acceptance_conflict');
  assert.equal(conflict.events[0].preserved, true);
  assert.equal(conflict.events[0].existingResult, 'fail');
  assert.equal(conflict.events[0].submittedResult, 'pass');
});

test('a failed drill is retained on a later rescue: the rescuer gets only its own outcome (D9)', () => {
  const failed = run({ submission: submission({ result: 'fail' }) });
  const rescueAttempt = attempt({ id: 'exec-2', parentAttemptId: 'exec-1', actualModel: 'kimi-k4',
    candidate: { id: 'c-2', provider: 'moonshot', model: 'kimi-k4', effort: 'high', accountId: 'a-2', harness: 'kimi', machine: 'netcup', seatId: 'kimi-9:trantor' } });
  const rescueJob = job({ id: 'job-2', attemptId: 'exec-2', nonce: 'nonce-2', idempotencyKey: 'idem-2' });
  const rescue = adjudicateAcceptance({ submission: submission({ jobId: 'job-2', jobNonce: 'nonce-2' }), verifier: verifier(),
    attempt: rescueAttempt, job: rescueJob, grant: grant(), acceptances: [failed.acceptance], nowMs });
  assert.equal(rescue.ok, true);
  assert.equal(rescue.acceptance.attemptId, 'exec-2');
  assert.equal(rescue.acceptance.result, 'pass');
  // The predecessor's failure is unchanged: verdicts never flip on the same attempt.
  assert.equal(failed.acceptance.result, 'fail');
  assert.equal(failed.acceptance.attemptId, 'exec-1');
  const flip = run({ acceptances: [failed.acceptance] });
  assert.equal(flip.ok, false);
  assert.equal(flip.reasons[0].code, 'acceptance_conflict');
  // A terminal failed attempt cannot be passed after the fact either.
  const terminal = run({ attempt: attempt({ state: 'failed' }) });
  assert.equal(terminal.ok, false);
  assert.equal(terminal.reasons[0].code, 'attempt_terminal');
});

test('verification jobs validate the published artifact and replay idempotently (§3.1)', () => {
  const request = { schemaVersion: 1, artifactHash: 'sha256:artifact-1', cardRevision: 3,
    drillSpecId: 'D9', featureRegistryHash: 'sha256:registry-1', idempotencyKey: 'idem-1' };
  const created = createVerificationJob({ attempt: attempt(), request, jobs: [], nowMs });
  assert.equal(created.ok, true);
  assert.equal(created.status, 202);
  assert.equal(created.job.state, 'queued');
  assert.equal(created.job.nonce, null);
  assert.equal(created.job.verifierGrantId, null);
  assert.equal(created.job.probeIds.length, 0);
  const repeat = createVerificationJob({ attempt: attempt(), request, jobs: [created.job], nowMs: nowMs + 1000 });
  assert.equal(repeat.ok, true);
  assert.equal(repeat.idempotent, true);
  assert.equal(repeat.job.id, created.job.id);
  const withProbes = createVerificationJob({ attempt: attempt(), request: { ...request, drillSpecId: 'D21', idempotencyKey: 'idem-2' },
    jobs: [created.job], nowMs, probeIds: ['probe-feature-x'] });
  assert.deepEqual(withProbes.job.probeIds, ['probe-feature-x']);
  const unpublished = createVerificationJob({ attempt: attempt({ artifact: null }), request, jobs: [], nowMs });
  assert.equal(unpublished.ok, false);
  assert.equal(unpublished.reasons[0], 'artifact_not_published');
  const staleArtifact = createVerificationJob({ attempt: attempt(), request: { ...request, artifactHash: 'sha256:other' }, jobs: [], nowMs });
  assert.equal(staleArtifact.status, 409);
  const staleRevision = createVerificationJob({ attempt: attempt(), request: { ...request, cardRevision: 2 }, jobs: [], nowMs });
  assert.equal(staleRevision.status, 409);
});

test('claiming installs the lease and nonce; re-claiming rotates the nonce (D21)', () => {
  const request = { schemaVersion: 1, artifactHash: 'sha256:artifact-1', cardRevision: 3,
    drillSpecId: 'D9', featureRegistryHash: 'sha256:registry-1', idempotencyKey: 'idem-1' };
  const { job: queued } = createVerificationJob({ attempt: attempt(), request, jobs: [], nowMs });
  const claimed = claimVerificationJob({ job: queued, grant: grant(), verifier: verifier(), machine: 'mac', nowMs, nonce: 'nonce-1' });
  assert.equal(claimed.ok, true);
  assert.equal(claimed.job.state, 'claimed');
  assert.equal(claimed.job.nonce, 'nonce-1');
  assert.equal(claimed.job.lease.verifierPrincipal, 'principal-verifier');
  assert.equal(claimed.job.lease.leaseExpiresAtMs, nowMs + 30 * 60_000);
  const rotated = claimVerificationJob({ job: claimed.job, grant: grant(), verifier: verifier(), machine: 'mac', nowMs: nowMs + 1000, nonce: 'nonce-2' });
  assert.equal(rotated.job.nonce, 'nonce-2');
  // While the lease is live another verifier cannot claim it.
  const stolen = claimVerificationJob({ job: claimed.job, grant: grant({ identityId: 'principal-other' }),
    verifier: verifier({ principalId: 'principal-other' }), machine: 'mac', nowMs });
  assert.equal(stolen.ok, false);
  assert.equal(stolen.status, 409);
  assert.equal(stolen.reasons[0], 'job_leased');
  const wrongHost = claimVerificationJob({ job: queued, grant: grant(), verifier: verifier(), machine: 'netcup', nowMs });
  assert.equal(wrongHost.ok, false);
  assert.equal(wrongHost.reasons[0], 'host_not_granted');
  const expiredLease = claimVerificationJob({ job: job({ lease: { verifierPrincipal: 'principal-other', machine: 'mac', grantId: 'g-1', leaseExpiresAtMs: nowMs - 1 } }),
    grant: grant(), verifier: verifier(), machine: 'mac', nowMs });
  assert.equal(expiredLease.ok, true);
});

test('read-side classification: forged producer acceptance is rejected, pending stays pending (D21)', () => {
  const record = { id: 'acc-forged', verifier: 'principal-producer', cardRevision: 3, attemptId: 'exec-1',
    artifactHash: 'sha256:artifact-1', testedSha: null, drill: 'D9', result: 'pass', evidenceRef: 'e', atMs: nowMs };
  const forged = classifyAttemptVerification({ id: 'exec-1', acceptance: record, producerIdentityIds: ['principal-producer'] });
  assert.equal(forged.status, 'pending');
  assert.equal(forged.acceptance, null);
  assert.equal(forged.rejected[0].reason, 'acceptance_producer_forged');
  const bySeat = classifyAttemptVerification({ id: 'exec-1', seat: 'codex-8:trantor', executionAttemptId: 'exec-1',
    acceptance: { ...record, verifier: 'codex-8:trantor' } });
  assert.equal(bySeat.status, 'pending');
  assert.equal(bySeat.rejected[0].reason, 'acceptance_producer_forged');
  const valid = classifyAttemptVerification({ id: 'exec-1', acceptance: { ...record, verifier: 'principal-verifier' },
    producerIdentityIds: ['principal-producer'] });
  assert.equal(valid.status, 'accepted');
  assert.equal(valid.acceptance.verifier, 'principal-verifier');
  const failedDrill = classifyAttemptVerification({ id: 'exec-1', acceptance: { ...record, verifier: 'principal-verifier', result: 'fail' },
    producerIdentityIds: ['principal-producer'] });
  assert.equal(failedDrill.status, 'failed');
  const unbound = classifyAttemptVerification({ id: 'exec-1', acceptance: { ...record, verifier: 'principal-verifier', attemptId: 'exec-9' } });
  assert.equal(unbound.status, 'legacy');
  assert.equal(unbound.rejected[0].reason, 'acceptance_unbound');
  const artifact = classifyAttemptVerification({ id: 'exec-1', commit: 'a'.repeat(40),
    acceptance: { ...record, verifier: 'principal-verifier', artifactHash: 'sha256:other' } });
  assert.equal(artifact.status, 'legacy');
  assert.equal(artifact.rejected[0].reason, 'acceptance_artifact_mismatch');
  const staleRevision = classifyAttemptVerification({ id: 'exec-1', cardRevision: 4,
    acceptance: { ...record, verifier: 'principal-verifier' } });
  assert.equal(staleRevision.rejected[0].reason, 'acceptance_revision_stale');
  const malformed = classifyAttemptVerification({ id: 'exec-1', acceptance: { id: 'x' } });
  assert.equal(malformed.status, 'legacy');
  assert.equal(malformed.rejected[0].reason, 'acceptance_malformed');
  const managed = classifyAttemptVerification({ id: 'exec-1', executionAttemptId: 'exec-1', producerIdentityIds: ['principal-producer'] });
  assert.equal(managed.status, 'pending');
  assert.equal(classifyAttemptVerification({ id: 'exec-1' }).status, 'legacy');
  assert.equal(classifyAttemptVerification(null).status, 'legacy');
});
