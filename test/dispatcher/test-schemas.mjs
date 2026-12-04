import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as schemas from '../../lib/dispatcher/schemas.mjs';
import { canonicalJson, canonicalHash, createSnapshot, hashSnapshot, verifySnapshot,
  hashDecision, hashCards } from '../../lib/dispatcher/snapshot.mjs';
import { DEFAULT_POLICY, LEGACY_POLICY_INPUTS, createPolicy, hashPolicy, verifyPolicy,
  projectMode } from '../../lib/dispatcher/policy.mjs';

const observation = value => ({ value, observedAtMs: 1000, receivedAtMs: 1001,
  source: 'fixture', status: value === null ? 'unknown' : 'ok', reason: null, sourceRevision: 'r1' });
const candidate = { id: 'candidate-1', provider: 'fixture', model: 'fixture-model', effort: 'high',
  accountId: 'account-1', harness: 'crew', machine: 'host-1', seatId: 'seat-1' };
const charge = { accountId: 'account-1', windowId: 'window-1', unit: 'usdMicros',
  estimate: 10, maxLiability: 15, source: 'fixture' };
const claim = { repoId: 'repo', kind: 'file', key: 'src/a.mjs', mode: 'write',
  id: 'claim-1', attemptId: 'attempt-1', generation: 1, state: 'held' };
const { id: _claimId, attemptId: _claimAttempt, generation: _claimGeneration,
  state: _claimState, ...resource } = claim;
const cards = Array.from({ length: 20 }, (_, index) => ({
  project: 'fixture', card: index + 1, revision: 1, kind: 'cli', difficulty: 'easy',
  subsystem: 'dispatcher', size: 's', deps: index ? [{ project: 'fixture', card: index }] : [],
  resources: [resource], needs: ['node', 'git'], features: ['capacity', 'dispatcher'],
  effectClass: 'workspace', artifactKind: 'commit', drillSpecId: 'd1', featureRegistryHash: 'registry-1',
  drill: 'Replay every contract', readySinceMs: index ? null : 1000, pin: null,
}));
const window = { id: 'window-1', accountId: 'account-1', kind: 'prepaid', unit: 'usdMicros',
  startsAtMs: null, resetsAtMs: null, capacity: null, remaining: observation(null),
  accountedThroughEvent: null, reserve: 250000, heldLiability: 15, dailyTimeZone: null };
const snapshot = createSnapshot({
  schemaVersion: 1, asOfMs: 1001, revision: 1, policyVersion: DEFAULT_POLICY.version,
  plannerVersion: DEFAULT_POLICY.plannerVersion,
  models: [{ provider: 'fixture', model: 'fixture-model', accountId: 'account-1',
    catalog: observation(true), entitlement: observation(true),
    invocation: observation({ model: 'fixture-model', seatId: 'seat-1', harness: 'crew' }),
    liveUse: null, capabilities: ['code', 'text'], efforts: ['high', 'low'], breakerId: null }],
  accounts: [{ id: 'account-1', provider: 'fixture', bindingRevision: 'r1', status: 'verified',
    orchestratorCount: 1, windows: [window] },
  { id: 'account-2', provider: 'fixture', bindingRevision: 'r2', status: 'unmapped',
    orchestratorCount: 0, windows: [] }],
  machines: [{ id: 'host-1', health: observation({ cores: 8, cpuPct: 5, memUsed: null,
    memTotal: null, memPressurePct: null, swapUsed: null, swapTotal: null, diskFree: null,
    diskTotal: null, seatsRunning: 1 }), tools: ['node', 'git'], credentialBindings: [],
    maxSeats: 4, activeSeats: 1, adapterVersions: ['crew-v1'] }],
  seats: [{ id: 'seat-1', machine: 'host-1', accountId: 'account-1', harness: 'crew',
    model: 'fixture-model', busy: true, lastBeatMs: 1000, lastTurnMs: 1000 }],
  breakers: [{ id: 'breaker-1', scope: { domain: 'account', provider: 'fixture',
    accountId: 'account-1', model: null, machine: null }, state: 'closed', failureCount: 0,
    openedAtMs: null, retryAtMs: null, probeAttemptId: null, lastCause: null }],
  claims: [claim], fitness: [{ provider: 'fixture', model: 'fixture-model', effort: 'high',
    harness: 'crew', kind: 'cli', difficulty: 'easy', machine: 'host-1', judged: 5, passes: 4,
    failures: 1, pending: 2, infra: 0, windowStartMs: 0, windowEndMs: 1000,
    medianDurationMs: 100, medianTokens: 200, probabilityPpm: 714285, sourceVersion: 'fixture' }],
  projectScheduling: ['fixture', 'second'].map((project, sidebarIndex) => ({ project,
    priorityRevision: 1, sidebarIndex, deadlineMs: null, readySinceMs: 1000, fairnessWaitSinceMs: null })),
  readyQueue: cards, schedulingCounters: { schedulingRevision: 1, admissions: 0,
    accounts: [{ accountId: 'account-1', lowRiskCards24h: 0, explorationAdmissions24h: 0,
      admittedCardRevisions: [] }] }, acceptedDependencies: [], degraded: ['unknown-budget'],
});
const actualCharge = { accountId: 'account-1', windowId: 'window-1', unit: 'usdMicros',
  amount: null, confidence: 'unknown', eventIds: ['usage-1'] };
const usage = { id: 'usage-1', attemptId: 'attempt-1', generation: 1, accountId: 'account-1',
  requestId: 'request-1', segmentId: null, replacesEventId: null, measurement: 'cumulative',
  requestSequence: 1, source: 'fixture', occurredAtMs: null, receivedAtMs: 1001,
  model: null, tokensByCategory: { input: null }, priceVersion: null, rawCurrency: null,
  rawAmountDecimal: null, conversionQuoteId: null, charges: [actualCharge] };
const artifact = { kind: 'report', commitSha: null, reportRef: 'report-1', contentHash: 'sha256:report',
  noChangeReason: null, harvestRef: null };
const acceptance = { id: 'acceptance-1', verifier: 'independent', cardRevision: 1,
  attemptId: 'attempt-1', artifactHash: artifact.contentHash, testedSha: null,
  drill: 'D1', result: 'pass', evidenceRef: 'evidence-1', atMs: 1001 };
const attempt = { schemaVersion: 1, id: 'attempt-1', project: 'fixture', card: 1, cardRevision: 1,
  decisionId: 'decision-1', leaseId: 'lease-1', generation: 1, idempotencyKey: 'key-1',
  requestHash: 'sha256:request', launchToken: 'token-1', producerIdentityIds: ['producer'],
  candidate, actualModel: null, actualEffort: null, state: 'accepted', createdAtMs: 1000,
  startedAtMs: 1000, endedAtMs: 1001, failure: null, turns: ['turn-1'], usage: [usage],
  baseSha: 'base', artifact, acceptance, swapCount: 0, parentAttemptId: null };
const lease = { schemaVersion: 1, id: 'lease-1', attemptId: 'attempt-1', generation: 1,
  accountBindingRevision: 'r1', charges: [charge], claims: [claim], state: 'quarantined',
  acquiredAtMs: 1000, lastBeatMs: null, expiresAtMs: 601000, stopReason: 'uncertain',
  stopProofId: null, actualCharges: [actualCharge], unresolvedLiability: [charge] };
const decision = { schemaVersion: 1, id: 'decision-1', snapshotId: snapshot.id,
  snapshotHash: snapshot.hash, policyVersion: DEFAULT_POLICY.version, plannerVersion: 'dispatcher-v1',
  cardsHash: hashCards(cards), batchId: 'batch-1', mode: 'shadow', createdAtMs: snapshot.asOfMs,
  assignments: [{ project: 'fixture', card: 1, cardRevision: 1, candidate: null,
    eligible: [{ ...candidate, expectedMs: 100, qualityProbabilityPpm: 714285,
      sampleCount: 5, poolLevel: 'exact', normalizedCostPpm: 100, rank: 1, constraints: [] }],
    excluded: [{ candidateId: candidate.id, reasons: ['unknown-budget'] }], expectedMs: null,
    estimates: [], parallelGroup: null, reason: 'unknown-budget', expectedAdmissionCounter: 0,
    exploration: false, claims: [] }],
  waiting: cards.slice(1).map(card => ({ project: card.project, card: card.card, reasons: ['dependency-pending'] })),
  expectedWallMs: null, expectedSpend: [], feasible: false, explanation: ['unknown-budget'],
};

for (const [name, value] of Object.entries({ Snapshot: snapshot, Policy: DEFAULT_POLICY,
  Decision: decision, Lease: lease, ResourceClaim: claim, ResourceRequest: resource,
  Attempt: attempt, WorkCard: cards[0], UsageEvent: usage, Acceptance: acceptance,
  Artifact: artifact, ActualCharge: actualCharge, Candidate: candidate, Charge: charge })) {
  test(`${name} survives schema/JSON replay with identical canonical hash`, () => {
    const parsed = schemas[`${name}Schema`].parse(JSON.parse(JSON.stringify(value)));
    assert.equal(canonicalHash(parsed), canonicalHash(value));
    assert.equal(canonicalHash(JSON.parse(canonicalJson(parsed))), canonicalHash(value));
  });
}

test('unordered inputs and object keys preserve snapshot identity without mutating input', () => {
  const reordered = structuredClone(snapshot);
  reordered.accounts.reverse();
  reordered.machines[0].tools.reverse();
  reordered.models[0].capabilities.reverse();
  reordered.readyQueue[0].needs.reverse();
  assert.equal(hashSnapshot(reordered), snapshot.hash);
  assert.equal(snapshot.accounts[0].id, 'account-1');
  assert.equal(canonicalHash({ b: 1, a: 2 }), canonicalHash({ a: 2, b: 1 }));
});

test('intentional card/project order, scheduling revisions and liabilities change hashes', () => {
  for (const edit of [s => s.readyQueue.reverse(), s => s.projectScheduling.reverse(),
    s => s.schedulingCounters.schedulingRevision++, s => s.accounts[0].windows[0].heldLiability++]) {
    const changed = structuredClone(snapshot);
    edit(changed);
    assert.notEqual(hashSnapshot(changed), snapshot.hash);
  }
  assert.notEqual(hashCards(cards), hashCards([...cards].reverse()));
});

test('snapshot hash excludes only its own id/hash and verifies corruption', () => {
  assert.equal(hashSnapshot({ ...snapshot, id: 'alternate', hash: 'alternate' }), snapshot.hash);
  assert.throws(() => verifySnapshot({ ...snapshot, revision: 2 }), /snapshot_invalid/);
  assert.equal(verifySnapshot(snapshot).hash, snapshot.hash);
  assert.equal(hashDecision({ ...decision, id: 'another' }), hashDecision(decision));
});

test('unknown balance remains null and never becomes zero', () => {
  assert.equal(schemas.SnapshotSchema.parse(snapshot).accounts[0].windows[0].remaining.value, null);
  assert.notEqual(canonicalHash(null), canonicalHash(0));
});

test('invalid numbers, missing nullable fields, unknown keys and unknown versions reject', () => {
  for (const value of [NaN, Infinity, -1, '0', Number.MAX_SAFE_INTEGER + 1, 0.5]) {
    assert.equal(schemas.WindowSchema.safeParse({ ...window, remaining: observation(value) }).success, false);
  }
  const missing = structuredClone(window);
  delete missing.capacity;
  assert.equal(schemas.WindowSchema.safeParse(missing).success, false);
  assert.equal(schemas.SnapshotSchema.safeParse({ ...snapshot, schemaVersion: 2 }).success, false);
  assert.equal(schemas.PolicySchema.safeParse({ ...DEFAULT_POLICY, force: true }).success, false);
  assert.equal(schemas.ResourceClaimSchema.safeParse({ ...claim, generation: 0 }).success, false);
  assert.equal(schemas.ChargeSchema.safeParse({ ...charge, maxLiability: 9 }).success, false);
});

test('request boundary caps cards and keeps supported optional selectors', () => {
  const request = { schemaVersion: 1, project: 'fixture', cards };
  assert.equal(schemas.AdviseRequestSchema.parse(request).cards.length, 20);
  assert.equal(schemas.AdviseRequestSchema.safeParse({ ...request, cards: Array(201).fill(cards[0]) }).success, false);
  assert.equal(schemas.MAX_ADVISE_BYTES, 1048576);
});

test('default policy is immutable, hashed, disabled, and contains TDD defaults', () => {
  assert.equal(hashPolicy(DEFAULT_POLICY), DEFAULT_POLICY.hash);
  assert.equal(projectMode(DEFAULT_POLICY, 'fixture'), 'off');
  assert.equal(projectMode(DEFAULT_POLICY, 'toString'), 'off');
  assert.equal(DEFAULT_POLICY.reserveFractionPpm, 150000);
  assert.equal(DEFAULT_POLICY.prepaidReserveFloorMicros, 250000);
  assert.deepEqual(DEFAULT_POLICY.retry.backoffMs, [30000, 120000]);
  assert.equal(DEFAULT_POLICY.dailyLimits.deepseek.usdMicros, 2000000);
  assert.equal(DEFAULT_POLICY.dailyLimits.openrouter.timeZone, 'UTC');
  assert.throws(() => { DEFAULT_POLICY.retry.backoffMs.push(1); }, TypeError);
  assert.throws(() => { snapshot.accounts[0].windows[0].remaining.value = 0; }, TypeError);
  assert.throws(() => verifyPolicy({ ...DEFAULT_POLICY, heartbeatMs: 1 }), /policy_invalid/);
  const { hash: _hash, ...input } = DEFAULT_POLICY;
  const updated = createPolicy({ ...input, version: 'p2', parentVersion: DEFAULT_POLICY.version });
  assert.notEqual(updated.hash, DEFAULT_POLICY.hash);
});

test('legacy input provenance preserves forecasts without fabricating bounded priors or hosts', () => {
  assert.equal(LEGACY_POLICY_INPUTS.tokenEstimates.hard, 6000000);
  assert.equal(LEGACY_POLICY_INPUTS.seatPreferences.hard[0], 'codex');
  assert.ok(Object.keys(LEGACY_POLICY_INPUTS.catalog.models).length > 0);
  assert.equal(DEFAULT_POLICY.qualityPriors.length, 0);
  assert.deepEqual(DEFAULT_POLICY.placementByKind, {});
});

test('canonical JSON rejects values JSON serialization would silently discard', () => {
  for (const value of [{ bad: undefined }, { bad: NaN }, { bad: Infinity }, { bad: 1n }]) {
    assert.throws(() => canonicalJson(value));
  }
  assert.equal(canonicalJson({ models: [{ id: 'z' }, { id: 'ä' }] }), '{"models":[{"id":"z"},{"id":"ä"}]}');
});

test('error envelope uses frozen public status codes', () => {
  const error = schemas.DispatcherErrorSchema.parse({ schemaVersion: 1, code: 'budget_deferred',
    reasons: [{ code: 'unknown_balance', resource: null, retryAtMs: null }], retryable: true });
  assert.equal(schemas.ERROR_CODES[error.code], 429);
  assert.equal(schemas.ERROR_CODES.dispatch_unavailable, 503);
});
