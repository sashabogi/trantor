import assert from 'node:assert/strict';
import { test } from 'node:test';
import { draftPolicy, draftPolicyFromStore } from '../../lib/dispatcher/policy-draft.mjs';
import { verifyPolicy, createPolicy, DEFAULT_POLICY } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot } from '../../lib/dispatcher/snapshot.mjs';
import { deriveCandidates, fitnessEstimate, estimateCharges, plan } from '../../lib/dispatcher/planner.mjs';
import { QualityPriorSchema } from '../../lib/dispatcher/schemas.mjs';
import { requireRole } from '../../lib/dispatcher/operations.mjs';
import { runPolicyDraft } from '../../bin/policy-draft.mjs';
import { fixture, NOW } from './b5-fixture.mjs';
import { pgTest } from './pg-fixture.mjs';

const turn = (id, tokens, duration_ms, changes = {}) => ({ id, project: 'p', ts: NOW,
  duration_ms, tokens, usage: tokens === null ? undefined : { input: tokens, output: 0 }, outcome: 'completed',
  attempt: { id: `attempt-${id}`, provider: 'provider', harness: 'crew', model: 'model', difficulty: 'easy',
    seat: 'seat-0', effort: 'high', infraFailure: false, outcome: 'completed' }, ...changes });
const draft = (f, turns, changes = {}) => draftPolicy({ policy: f.policy, snapshot: f.snapshot,
  turns, project: 'p', version: 'draft', createdBy: 'owner', nowMs: NOW, ...changes });
function snapshotWith(snapshot, changes) {
  const { id: _id, hash: _hash, ...raw } = snapshot;
  return createSnapshot({ ...raw, ...changes });
}
function policyWith(policy, changes) {
  const { hash: _hash, ...raw } = policy;
  return createPolicy({ ...raw, ...changes });
}

pgTest('draft derives real roster, median measurements and unjudged beta quality without activating', async t => {
  const f = await fixture(t);
  const rows = [turn('a', 100, 10), turn('b', 201, 21), turn('c', null, 30)];
  const result = draft(f, rows);
  assert.deepEqual(verifyPolicy(result.policy), result.policy);
  assert.equal(result.policy.parentVersion, f.policy.version);
  assert.deepEqual(result.policy.roster[0], { seatId: 'seat-0', harness: 'crew', host: 'host', enabled: true,
    model: 'model', adapterVersions: f.snapshot.machines[0].adapterVersions });
  const prior = result.policy.qualityPriors[0];
  assert.equal(prior.tokenEstimate, 151);
  assert.equal(prior.durationMs, 21);
  assert.equal(prior.sampleCount, 3);
  assert.equal(prior.tokenSampleCount, 2);
  assert.equal(prior.durationSampleCount, 3);
  assert.equal(prior.judged, 0);
  assert.equal(prior.passes, 0);
  assert.equal(prior.capabilityScorePpm, 500_000);
  assert.equal(prior.successPseudoCount, 0);
  assert.deepEqual(prior.priceVersions, [null]);
  assert.equal(prior.priceVersion, 'price');
  assert.match(prior.rateSource, /^policy:p1:/);
  const snapshot = snapshotWith(f.snapshot, { policyVersion: result.policy.version });
  const candidate = deriveCandidates(snapshot, result.policy)[0];
  assert.equal(fitnessEstimate(candidate, snapshot.readyQueue[0], snapshot, result.policy).qualityProbabilityPpm, 500_000);
  assert.equal(plan({ snapshot, policy: result.policy, cards: snapshot.readyQueue }).assignments[0].candidate.seatId, 'seat-0');
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_policies')).rows[0].n, 1);
});

pgTest('no measurements removes prior for that bound dimension; missing rates stay unknown', async t => {
  const f = await fixture(t);
  assert.equal(draft(f, []).policy.qualityPriors.length, 0);
  const missingTokens = draft(f, [turn('a', null, 10)]);
  assert.equal(missingTokens.policy.qualityPriors.length, 0);
  assert.equal(missingTokens.summary.samples[0].reason, 'no_measurements');
  assert.equal(draft(f, [turn('a', 1, 0)]).policy.qualityPriors.length, 0);
  const result = draft(f, [turn('a', 10, 10)], { policy: policyWith(f.policy, { qualityPriors: [] }) });
  assert.deepEqual(result.policy.qualityPriors[0].rates, { usdMicrosPerMTok: null, quotaMillionthsPerMTok: null });
  assert.equal(result.policy.qualityPriors[0].priceVersion, null);
  const snapshot = snapshotWith(f.snapshot, { policyVersion: result.policy.version });
  assert.equal(estimateCharges(deriveCandidates(snapshot, result.policy)[0], snapshot.readyQueue[0], snapshot, result.policy), null);
  assert.ok(plan({ snapshot, policy: result.policy, cards: snapshot.readyQueue }).assignments[0].excluded[0].reasons.includes('no_estimate'));
});

pgTest('sampling isolates harness/model/difficulty and ignores malformed, future, duplicate and infra rows', async t => {
  const f = await fixture(t);
  const changed = (id, changes) => turn(id, 900, 900, { attempt: { ...turn(id, 0, 0).attempt, ...changes } });
  const result = draft(f, [turn('a', 100, 100), turn('a', 9999, 9999), {}, turn('future', 9999, 9999, { ts: NOW + 1 }),
    changed('infra', { infraFailure: true }), changed('unknown', { model: 'unknown' }),
    changed('other-harness', { harness: 'other' }), changed('other-model', { model: 'other' }), changed('hard', { difficulty: 'hard' })]);
  assert.equal(result.policy.qualityPriors.length, 2);
  assert.equal(result.policy.qualityPriors.find(row => row.difficulty === 'easy').tokenEstimate, 100);
  assert.deepEqual(result.summary.excluded, { invalid_id_invalid_type: 1, duplicate: 1, future: 1, no_bound_seat: 3, infrastructure: 1 });
  assert.equal(result.summary.excluded.no_bound_seat, 3);
  const unbound = snapshotWith(f.snapshot, { seats: f.snapshot.seats.map(seat => ({ ...seat, accountId: null })) });
  assert.equal(draft(f, [turn('a', 100, 100)], { snapshot: unbound }).summary.rosterEntries, 0);
});

pgTest('only independent acceptances count and sample price versions are preserved', async t => {
  const f = await fixture(t);
  const acceptance = { id: 'acc', verifier: 'verifier', cardRevision: 1, attemptId: 'attempt-a', artifactHash: 'artifact',
    testedSha: null, drill: 'drill', result: 'pass', atMs: NOW, evidenceRef: 'evidence' };
  const a = turn('a', 10, 10, { usage: { input: 10, output: 0, priceVersion: 'prices-v1' } });
  a.attempt.acceptance = acceptance;
  const b = turn('b', 20, 20, { usage: { input: 20, output: 0, priceVersion: 'prices-v2' } });
  b.attempt.acceptance = { ...acceptance, id: 'forged', attemptId: 'attempt-b', verifier: 'producer' };
  b.attempt.producerIdentityIds = ['producer'];
  assert.equal(draft(f, [a, b]).policy.qualityPriors[0].judged, 0);
  const result = draft(f, [a, b], { acceptances: [acceptance, b.attempt.acceptance] });
  assert.equal(result.policy.qualityPriors[0].judged, 1);
  assert.equal(result.policy.qualityPriors[0].passes, 1);
  assert.equal(result.policy.qualityPriors[0].capabilityScorePpm, 666_666);
  assert.deepEqual(result.policy.qualityPriors[0].priceVersions, ['prices-v1', 'prices-v2']);
});

pgTest('null-model priors match only live default seats and never named-model or other-harness candidates', async t => {
  const f = await fixture(t);
  const snapshot = snapshotWith(f.snapshot, { seats: f.snapshot.seats.map(seat => ({ ...seat, model: null })),
    models: f.snapshot.models.map(model => ({ ...model, model: null, liveUse: { seatId: 'seat-0', harness: 'crew', attemptId: 'live' },
      invocation: { ...model.invocation, value: null, status: 'unknown' } })) });
  const row = turn('null', 100, 100);
  row.attempt.model = null;
  const result = draft(f, [row], { snapshot, policy: policyWith(f.policy, { qualityPriors: [] }) });
  assert.equal(result.policy.qualityPriors[0].model, null);
  const candidate = deriveCandidates(snapshot, result.policy)[0];
  assert.equal(candidate.model, null);
  assert.equal(fitnessEstimate(candidate, snapshot.readyQueue[0], snapshot, result.policy).qualityProbabilityPpm, 500_000);
  assert.equal(fitnessEstimate({ ...candidate, harness: 'other' }, snapshot.readyQueue[0], snapshot, result.policy), null);
  assert.equal(fitnessEstimate(candidate, snapshot.readyQueue[0], f.snapshot, result.policy), null);
  assert.equal(fitnessEstimate({ ...candidate, model: 'named' }, snapshot.readyQueue[0], snapshot, result.policy), null);
});

pgTest('owner draft reads the complete project turn history under lock and preserves the active version', async t => {
  const f = await fixture(t);
  await f.pool.query('CREATE TABLE tasks(org_id text,id bigint,project text,difficulty text)');
  for (let i = 0; i < 1001; i++) await f.pool.query('INSERT INTO turns VALUES($1,$2,$3,$4)', ['org', `r${i}`, NOW, turn(`r${i}`, i, 10)]);
  const service = { store: f.store, readAdvice: async () => ({ snapshot: f.snapshot, policy: f.policy }) };
  const options = { service, orgId: 'org', input: { project: 'p', version: 'draft' }, actor: { pubkey: 'owner' }, requireRole, clock: () => NOW };
  await assert.rejects(draftPolicyFromStore({ ...options, actor: f.actor }), { code: 'permission_denied' });
  const result = await draftPolicyFromStore(options);
  assert.equal(result.summary.rowsRead, 1001);
  assert.equal(result.policy.qualityPriors[0].sampleCount, 1001);
  assert.equal(result.policy.qualityPriors[0].tokenEstimate, 500);
  assert.equal((await f.pool.query('SELECT count(*)::int AS n FROM dispatcher_policies')).rows[0].n, 1);
  const receipt = await f.admission.dispatch('org', f.request(), f.actor);
  const acceptance = { id: 'accepted', verifier: 'verifier', cardRevision: 1, attemptId: receipt.attemptId,
    artifactHash: 'artifact', testedSha: null, drill: 'drill', result: 'pass', evidenceRef: 'verified', atMs: NOW };
  await f.store.locked('org', async client => {
    await client.query('INSERT INTO dispatcher_acceptances(org_id,id,attempt_id,row,job_id) VALUES($1,$2,$3,$4,$5)',
      ['org', acceptance.id, receipt.attemptId, acceptance, 'verified-job']);
    await client.query(`INSERT INTO dispatcher_verification_jobs
      (org_id,id,project,attempt_id,artifact_hash,card_revision,drill_spec_id,registry_hash,probe_ids,
      state,result_hash,acceptance_id,created_at_ms,updated_at_ms,row)
      VALUES('org','verified-job','p',$1,'artifact',1,'drill','registry','[]','passed','result','accepted',$2,$2,'{}')`,
    [receipt.attemptId, NOW]);
  });
  const verifiedTurn = turn('verified', 500, 10, { executionAttemptId: receipt.attemptId });
  await f.pool.query('INSERT INTO turns VALUES($1,$2,$3,$4)', ['org', verifiedTurn.id, NOW, verifiedTurn]);
  const withJudgment = await draftPolicyFromStore(options);
  assert.equal(withJudgment.summary.verifiedAcceptancesRead, 1);
  assert.equal(withJudgment.policy.qualityPriors[0].judged, 1);
  assert.equal(withJudgment.policy.qualityPriors[0].passes, 1);
});

test('CLI emits a full policy and separate summary, routes --project, and never activates', async () => {
  const calls = [];
  const stdout = [];
  const stderr = [];
  const response = { policy: DEFAULT_POLICY, summary: { parentVersion: 'old', rosterEntries: 1, priorsDerived: 2, rowsRead: 5 } };
  const options = { context: () => ({ project: 'wrong' }), print: text => stdout.push(text), report: text => stderr.push(text),
    post: async (...args) => { calls.push(args); return { ok: true, json: response }; } };
  assert.equal(await runPolicyDraft(['--project', 'p', '--version', 'draft'], options), 0);
  assert.deepEqual(calls[0], ['/dispatcher/policy/draft', { project: 'p', version: 'draft' }, { project: 'p', timeoutMs: 30_000 }]);
  assert.deepEqual(JSON.parse(stdout[0]), DEFAULT_POLICY);
  assert.match(stderr[0], /2 priors from 5 history rows/);
  assert.equal(await runPolicyDraft(['--version'], options), 2);
  assert.equal(calls.length, 1);
  assert.equal(await runPolicyDraft(['--json'], options), 0);
  assert.deepEqual(JSON.parse(stdout[1]), response);
});

test('optional measured fields preserve old policy hashes and validate paired judgment counts', () => {
  assert.equal(verifyPolicy(DEFAULT_POLICY).hash, 'sha256:8520e6f7e1f530b54ce0f80b58233d6901bc6f5b51f676dcd23dec622029d4ef');
  assert.equal(Object.hasOwn(DEFAULT_POLICY, 'shadowIntervalMs'), false);
  const row = { provider: 'p', model: null, effort: 'e', kind: '*', difficulty: 'easy', durationMs: 1,
    tokenEstimate: 1, capabilityScorePpm: 500000, successPseudoCount: 0, failurePseudoCount: 0,
    priceVersion: null, source: 'test', sourceDateMs: 0, rates: { usdMicrosPerMTok: null, quotaMillionthsPerMTok: null }, rateSource: 'unknown', rateAsOfMs: 0 };
  assert.equal(QualityPriorSchema.safeParse({ ...row, judged: 0, passes: 0 }).success, true);
  assert.equal(QualityPriorSchema.safeParse({ ...row, judged: 0, passes: 1 }).success, false);
  assert.equal(QualityPriorSchema.safeParse({ ...row, judged: 0 }).success, false);
});

pgTest('recorded seat identity resolves billing-provider aliases without guessed provider names', async t => {
  const f = await fixture(t);
  const row = turn('alias', 100, 100);
  row.attempt.seat = 'seat-0';
  row.attempt.provider = 'telemetry-provider';
  const result = draft(f, [row]);
  assert.equal(result.policy.qualityPriors[0].provider, 'provider');
  assert.deepEqual(result.summary.samples[0].recordedProviders, ['telemetry-provider']);
  row.attempt.seat = 'unbound-seat';
  assert.equal(draft(f, [row]).policy.qualityPriors.length, 0);
});

pgTest('crew binding preserves the driven CLI while deriving priors from native telemetry harness names', async t => {
  const f = await fixture(t);
  const row = turn('native', 100, 100);
  row.attempt.seat = 'seat-0';
  row.attempt.harness = 'codex';
  row.attempt.provider = 'openai';
  const snapshot = snapshotWith(f.snapshot, { seats: f.snapshot.seats.map(seat => ({ ...seat, agent: 'codex', model: null })) });
  const result = draft(f, [row], { snapshot });
  assert.equal(result.policy.roster[0].harness, 'crew');
  assert.equal(result.policy.roster[0].agent, 'codex');
  assert.equal(result.policy.roster[0].model, null);
  assert.equal(result.policy.qualityPriors[0].harness, 'crew');
  assert.equal(result.policy.qualityPriors[0].model, null);
  assert.equal(result.policy.qualityPriors[0].seatId, 'seat-0');
  assert.equal(result.policy.qualityPriors[0].provider, 'provider');
  assert.deepEqual(result.summary.samples[0].recordedHarnesses, ['codex']);
  row.attempt.harness = 'unrelated-cli';
  assert.equal(draft(f, [row], { snapshot }).policy.qualityPriors.length, 0);
});

pgTest('legacy turn measurements recover card difficulty without inventing a verification judgment', async t => {
  const f = await fixture(t);
  const snapshot = snapshotWith(f.snapshot, { seats: [{ ...f.snapshot.seats[0], id: 'kimi-9:p', model: null, agent: 'kimi' }], models: [] });
  const row = { v: 1, id: '8edfcafa70f82c0147534e760dc12559', ts: NOW, persona: 'kimi-9', agent: 'kimi',
    project: 'p', card: 14774, turn: 357, model: 'kimi-code/k3.1-pro', duration_ms: 387802,
    tokens: 6496203, outcome: 'completed', usage: { input: 102829, output: 11838, cacheRead: 6381536, cacheWrite: 0 } };
  const cards = [{ project: 'p', card: 14774, difficulty: 'medium' }];
  const result = draft(f, [row], { snapshot, cards });
  assert.equal(result.policy.qualityPriors[0].tokenEstimate, 114667);
  assert.equal(result.policy.qualityPriors[0].durationMs, 387802);
  assert.equal(result.policy.qualityPriors[0].effort, 'default');
  assert.equal(result.policy.qualityPriors[0].judged, 0);
  assert.equal(result.policy.qualityPriors[0].passes, 0);
  assert.deepEqual(result.summary.recovered, { withoutAttempt: 1, cardDifficulty: 1 });
  assert.equal(result.summary.samples[0].medianCacheReadTokens, 6381536);
  assert.deepEqual(result.summary.samples[0].recordedModels, ['kimi-code/k3.1-pro']);
  assert.equal(draft(f, [row], { snapshot, cards: [] }).summary.excluded.difficulty_unknown, 1);
  assert.equal(draft(f, [{ ...row, outcome: 'cut' }], { snapshot, cards }).summary.excluded.infrastructure, 1);
  assert.equal(draft(f, [{ ...row, attempt: null }], { snapshot, cards }).policy.qualityPriors[0].judged, 0);
  assert.equal(draft(f, [row], { snapshot, cards: [{ ...cards[0], project: 'other' }] }).summary.excluded.difficulty_unknown, 1);

  await f.pool.query('CREATE TABLE tasks(org_id text,id bigint,project text,difficulty text)');
  await f.pool.query("INSERT INTO tasks VALUES('org',14774,'p','medium'),('other-org',14774,'p','hard')");
  await f.pool.query('INSERT INTO turns VALUES($1,$2,$3,$4)', ['org', row.id, NOW, row]);
  const stored = await draftPolicyFromStore({ service: { store: f.store, readAdvice: async () => ({ snapshot, policy: f.policy }) },
    orgId: 'org', input: { project: 'p' }, actor: { pubkey: 'owner' }, requireRole, clock: () => NOW });
  assert.equal(stored.policy.qualityPriors[0].difficulty, 'medium');
  assert.equal(stored.policy.qualityPriors[0].tokenEstimate, 114667);
});

pgTest('default seats pool their own recorded models and default effort, never another seat or effort', async t => {
  const f = await fixture(t);
  const seats = [{ ...f.snapshot.seats[0], id: 'codex-8:p', model: null, agent: 'codex' },
    { ...f.snapshot.seats[0], id: 'codex-7:p', model: null, agent: 'codex' }];
  const snapshot = snapshotWith(f.snapshot, { seats, models: f.snapshot.models.map(model => ({ ...model, model: null,
    efforts: [], liveUse: { seatId: 'codex-8:p', harness: 'crew', attemptId: 'live' },
    invocation: { ...model.invocation, value: null, status: 'unknown' } })) });
  const rows = ['gpt-6-astra', 'gpt-6-sol'].map((model, i) => ({ ...turn(`c${i}`, 100 + i * 100, 100),
    attempt: { ...turn('c', 1, 1).attempt, id: `c${i}`, seat: 'codex-8:p', harness: 'codex', model, effort: undefined } }));
  rows.push({ ...turn('other', 900, 900), attempt: { ...rows[0].attempt, id: 'other', seat: 'codex-7:p' } },
    { ...turn('high', 700, 700), attempt: { ...rows[0].attempt, id: 'high', effort: 'high' } });
  const result = draft(f, rows, { snapshot });
  const prior = result.policy.qualityPriors.find(prior => prior.seatId === 'codex-8:p' && prior.effort === 'default');
  assert.equal(prior.model, null);
  assert.equal(prior.tokenEstimate, 150);
  assert.equal(prior.sampleCount, 2);
  assert.deepEqual(result.summary.samples.find(s => s.seatId === 'codex-8:p' && s.effort === 'default').recordedModels,
    ['gpt-6-astra', 'gpt-6-sol']);
  const candidate = deriveCandidates(snapshot, result.policy).find(candidate => candidate.seatId === 'codex-8:p' && candidate.effort === 'default');
  assert.ok(candidate, 'CLI default effort does not require a catalog effort list');
  assert.equal(fitnessEstimate(candidate, snapshot.readyQueue[0], snapshot, result.policy).sampleCount, 0);
  const onlyFirst = policyWith(result.policy, { qualityPriors: [prior] });
  assert.equal(fitnessEstimate({ ...candidate, seatId: 'codex-7:p' }, snapshot.readyQueue[0], snapshot, onlyFirst), null);
});

pgTest('structured non-cache counts are the only token authority; unreliable rows retain duration', async t => {
  const f = await fixture(t);
  const rows = [
    turn('reported', 6496203, 100, { usage: { input: 102829, output: 11838, cacheRead: 6381536, cacheWrite: 500, priceVersion: 'observed' } }),
    turn('zero', 0, 200, { usage: undefined }),
    turn('unstructured', 3409246, 300, { usage: undefined }),
    turn('invalid', 100, 400, { usage: { input: -1, output: 10 } }),
    turn('overflow', 100, 500, { usage: { input: Number.MAX_SAFE_INTEGER, output: 1 } }),
  ];
  const result = draft(f, rows);
  const prior = result.policy.qualityPriors[0];
  assert.equal(prior.tokenEstimate, 114667);
  assert.equal(prior.tokenSampleCount, 1);
  assert.equal(prior.durationSampleCount, 5);
  assert.equal(prior.durationMs, 300);
  assert.deepEqual(result.summary.tokenExcluded, { no_structured_usage: 2, invalid_structured_usage: 1, token_sum_overflow: 1 });
  assert.equal(result.summary.samples[0].medianCacheReadTokens, 6381536);
  assert.deepEqual(prior.priceVersions, [null, 'observed']);
  assert.equal(draft(f, rows.slice(1)).policy.qualityPriors.length, 0);
  const malformed = draft(f, [{ ...rows[0], duration_ms: '100' }]);
  assert.deepEqual(malformed.summary.excluded, { invalid_duration_ms_invalid_type: 1 });
});
