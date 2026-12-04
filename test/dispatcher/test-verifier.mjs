import assert from 'node:assert/strict';
import { pgTest } from './pg-fixture.mjs';
import { fixture } from './b5-fixture.mjs';
import { PgStore } from '../../lib/store-pg.mjs';
import { migrateDispatcher } from '../../bin/migrate-dispatcher.mjs';
import { createDispatcherOperations } from '../../lib/dispatcher/operations.mjs';
import { canonicalHash } from '../../lib/dispatcher/snapshot.mjs';

async function verificationFixture(t) {
  const f = await fixture(t);
  await migrateDispatcher({ store: new PgStore({ pool: f.pool }) });
  const service = createDispatcherOperations({ durableStore: new PgStore({ pool: f.pool }), orgId: 'org', clock: f.clock });
  const admitted = await f.admission.dispatch('org', f.request(), f.actor);
  const attempt = await f.store.attempt('org', admitted.attemptId);
  const artifact = { kind: 'report', contentHash: `sha256:${'a'.repeat(64)}`, commitSha: null,
    reportRef: 'reports/immutable', noChangeReason: null, harvestRef: null };
  await service.executor.artifact('org', attempt.id, artifact, { generation: 1, launchToken: attempt.launchToken }, f.actor);
  const card = f.snapshot.readyQueue[0];
  await f.pool.query('INSERT INTO dispatcher_cards VALUES($1,$2,$3,$4,$5,NULL,$6)', ['org','p',1,1,'testing',card]);
  await f.pool.query(`INSERT INTO identities VALUES('reviewer','org','human',$1,NULL),
    ('foreign','org','human',$2,NULL),('delegate','org','agent',$3,NULL)`,
  [JSON.stringify([{ project: 'p', role: 'approver' }]), JSON.stringify([{ project: 'q', role: 'approver' }]),
    JSON.stringify([{ project: 'p', role: 'approver' }])]);
  const spec = { id: 'drill', project: 'p', kind: 'manual', registryHash: 'registry', probeIds: ['probe'],
    machine: 'host', argv: [], environment: {}, timeoutMs: 60000, evidenceRequirements: ['signed-review'] };
  await service.registerEvidence('org', { kind: 'drill', id: 'drill', expectedRevision: 0, source: 'owner', sourceRef: 'approved-drill',
    observedAtMs: f.clock(), expiresAtMs: f.clock() + 86400_000, record: spec }, { pubkey: 'owner' });
  const grant = { id: 'grant', identityId: 'reviewer', project: 'p', machine: 'host',
    allowedDrillSpecIds: ['drill'], expiresAtMs: f.clock() + 86400_000, expectedRevision: 0, revoked: false };
  await service.verifier.registerGrant('org', grant, { pubkey: 'owner' });
  const request = { schemaVersion: 1, artifactHash: artifact.contentHash, cardRevision: 1,
    drillSpecId: 'drill', featureRegistryHash: 'registry', idempotencyKey: 'verify-1' };
  const queued = await service.verifier.enqueue('org', attempt.id, request, f.actor);
  const claimed = await service.verifier.claim('org', { grantId: grant.id, machine: 'host', capabilityReportHash: canonicalHash(spec) }, { pubkey: 'reviewer' });
  const submission = { schemaVersion: 1, jobId: queued.jobId, jobNonce: claimed.job.nonce,
    cardRevision: 1, artifactHash: artifact.contentHash, testedSha: null, drillSpecId: 'drill',
    probeResults: [{ probeId: 'probe', result: 'pass' }], result: 'pass', evidenceRef: `sha256:${'e'.repeat(64)}` };
  return { ...f, service, attempt, artifact, card, spec, grant, request, queued, claimed, submission,
    reviewer: { pubkey: 'reviewer' } };
}

pgTest('independent job acceptance is durable and idempotent; producer, foreign, stale and skipped evidence cannot pass', async t => {
  const f = await verificationFixture(t);
  const accept = (submission = f.submission, actor = f.reviewer) => f.service.verifier.accept('org', f.attempt.id, submission, actor);
  await assert.rejects(accept(f.submission, f.actor), { status: 403 });
  await assert.rejects(accept(f.submission, { pubkey: 'foreign' }), { status: 403 });
  await assert.rejects(accept({ ...f.submission, jobNonce: 'forged' }), { status: 409 });
  await assert.rejects(accept({ ...f.submission, probeResults: [{ probeId: 'probe', result: 'skip' }] }), { status: 409 });
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_acceptances')).rows[0].n, 0);
  const stored = (await f.pool.query('SELECT * FROM dispatcher_verification_jobs')).rows[0];
  assert.equal(stored.nonce_hash, canonicalHash(f.submission.jobNonce));
  assert.ok(!JSON.stringify(stored).includes(f.submission.jobNonce));
  const result = await accept();
  assert.equal(result.acceptance.verifier, 'reviewer');
  assert.equal(result.replayed, false);
  assert.equal((await accept()).replayed, true);
  await assert.rejects(accept({ ...f.submission, result: 'fail' }), { status: 409 });
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_acceptances')).rows[0].n, 1);
  assert.equal((await f.pool.query("SELECT count(*)::int AS n FROM dispatcher_audit WHERE row->>'action'='acceptance-conflict'")).rows[0].n, 1);
  const attempt = await f.store.attempt('org', f.attempt.id);
  assert.equal(attempt.state, 'stopping');
  const lease = (await f.pool.query('SELECT row FROM dispatcher_leases')).rows[0].row;
  assert.equal(lease.state, 'quarantined');
  assert.ok(lease.holds.length > 0);
  assert.equal((await f.service.verifier.enqueue('org', f.attempt.id, f.request, f.actor)).replayed, true);
  await assert.rejects(f.service.verifier.enqueue('org', f.attempt.id, { ...f.request, artifactHash: 'changed' }, f.actor), { status: 409 });
});

pgTest('revoking a verifier invalidates its nonce and retains the job until stop proof', async t => {
  const f = await verificationFixture(t);
  await f.service.verifier.registerGrant('org', { ...f.grant, expectedRevision: 1, revoked: true }, { pubkey: 'owner' });
  await assert.rejects(f.service.verifier.accept('org', f.attempt.id, f.submission, f.reviewer), { status: 403 });
  const job = (await f.pool.query('SELECT state,nonce_hash FROM dispatcher_verification_jobs')).rows[0];
  assert.deepEqual(job, { state: 'stopping', nonce_hash: null });
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_acceptances')).rows[0].n, 0);
});

pgTest('producer aliases, card and registry changes, and expired leases cannot create acceptance', async t => {
  const f = await verificationFixture(t);
  await f.pool.query(`UPDATE dispatcher_attempts SET row=jsonb_set(row,'{producerIdentityIds}','["writer","reviewer"]')`);
  await assert.rejects(f.service.verifier.accept('org', f.attempt.id, f.submission, f.reviewer), { status: 403 });
  await f.pool.query(`UPDATE dispatcher_attempts SET row=jsonb_set(row,'{producerIdentityIds}','["writer"]')`);
  await f.pool.query('UPDATE dispatcher_cards SET revision=2');
  await assert.rejects(f.service.verifier.accept('org', f.attempt.id, f.submission, f.reviewer), { code: 'card_stale' });
  await f.pool.query('UPDATE dispatcher_cards SET revision=1');
  await f.service.registerEvidence('org', { kind: 'drill', id: 'drill', expectedRevision: 1, source: 'owner', sourceRef: 'new-spec',
    observedAtMs: f.clock(), expiresAtMs: f.clock() + 86400_000, record: { ...f.spec, registryHash: 'rotated' } }, { pubkey: 'owner' });
  await assert.rejects(f.service.verifier.accept('org', f.attempt.id, f.submission, f.reviewer), { code: 'job_stale' });
  f.setNow(f.clock() + 31 * 60000);
  await f.service.verifier.reconcile('org');
  assert.equal((await f.pool.query('SELECT state FROM dispatcher_verification_jobs')).rows[0].state, 'stopping');
});
