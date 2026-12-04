import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CREW_ADAPTER_VERSION } from '../../lib/dispatcher/harness/contract.mjs';
import { performance } from 'node:perf_hooks';
import { readFileSync } from 'node:fs';
import { plan, nextAdmission, deriveCandidates, modelState, priorityPpm, fitnessEstimate, estimateCharges } from '../../lib/dispatcher/planner.mjs';
import { DEFAULT_POLICY, LEGACY_RATE_INPUTS, createPolicy } from '../../lib/dispatcher/policy.mjs';
import { createSnapshot, canonicalJson } from '../../lib/dispatcher/snapshot.mjs';
import { CandidateSchema, QualityPriorSchema } from '../../lib/dispatcher/schemas.mjs';

const HOUR = 3_600_000;
const NOW = 40 * 24 * HOUR;
const obs = value => ({ value, observedAtMs: NOW, receivedAtMs: NOW, source: 'fixture',
  status: value === null ? 'unknown' : 'ok', reason: null, sourceRevision: 'r1' });
const card = (id, project = 'p') => ({ project, card: id, revision: 1, kind: 'cli', difficulty: 'easy',
  subsystem: 'planner', size: 's', deps: [], resources: [{ repoId: 'repo', kind: 'file', key: `${project}/${id}`, mode: 'write' }],
  needs: ['node'], features: [], effectClass: 'workspace', artifactKind: 'commit', drillSpecId: 'drill',
  featureRegistryHash: 'registry', drill: 'Check the artifact', readySinceMs: NOW - HOUR, pin: null });
const prior = (model = 'model') => ({ provider: 'provider', model, effort: 'high', kind: 'cli', difficulty: 'easy',
  durationMs: 100, tokenEstimate: 1_000_000, capabilityScorePpm: 900_000, successPseudoCount: 9,
  failurePseudoCount: 1, priceVersion: 'price-1', source: 'fixture', sourceDateMs: NOW,
  rates: { usdMicrosPerMTok: 100, quotaMillionthsPerMTok: 100 }, rateSource: 'operator:fixture', rateAsOfMs: NOW });
function fixture(count = 1) {
  const policy = structuredClone(DEFAULT_POLICY);
  policy.version = 'fixture';
  policy.modeByProject = { p: 'shadow', q: 'shadow' };
  policy.placementByKind = { cli: 'host', default: 'host' };
  policy.qualityPriors = [prior()];
  policy.roster = Array.from({ length: count }, (_, i) => ({ seatId: `seat-${i}`, harness: 'crew', enabled: true, host: 'host' }));
  const window = { id: 'daily', accountId: 'account', kind: 'daily', unit: 'usdMicros', startsAtMs: NOW,
    resetsAtMs: NOW + 24 * HOUR, capacity: 1_000_000, remaining: obs(1_000_000), accountedThroughEvent: 'event',
    reserve: 0, heldLiability: 0, dailyTimeZone: 'UTC' };
  const snapshot = { schemaVersion: 1, asOfMs: NOW, revision: 1, policyVersion: policy.version,
    plannerVersion: policy.plannerVersion,
    models: [{ provider: 'provider', model: 'model', accountId: 'account', catalog: obs(true), entitlement: obs(true),
      invocation: obs({ model: 'model', seatId: 'seat-0', harness: 'crew' }), liveUse: null,
      capabilities: ['code'], efforts: ['high'], breakerId: null }],
    accounts: [{ id: 'account', provider: 'provider', bindingRevision: 'r1', status: 'verified', orchestratorCount: 0, windows: [window] }],
    machines: [{ id: 'host', health: obs({ cores: 8, cpuPct: 5, memUsed: 1_000_000, memTotal: 8_000_000_000,
      memPressurePct: 5, swapUsed: 0, swapTotal: 1_000_000, diskFree: 8_000_000_000, diskTotal: 16_000_000_000,
      seatsRunning: 0 }), tools: ['node', 'git'], credentialBindings: ['account'], maxSeats: count,
      activeSeats: 0, adapterVersions: [CREW_ADAPTER_VERSION] }],
    seats: policy.roster.map(entry => ({ id: entry.seatId, machine: 'host', accountId: 'account', harness: 'crew',
      model: 'model', busy: false, lastBeatMs: NOW, lastTurnMs: NOW })),
    breakers: [], claims: [], fitness: [],
    projectScheduling: ['p', 'q'].map((project, sidebarIndex) => ({ project, sidebarIndex, priorityRevision: 1,
      deadlineMs: null, readySinceMs: NOW - HOUR, fairnessWaitSinceMs: NOW - HOUR })),
    readyQueue: Array.from({ length: count }, (_, i) => card(i + 1)),
    schedulingCounters: { schedulingRevision: 1, admissions: 0,
      accounts: [{ accountId: 'account', lowRiskCards24h: 9, explorationAdmissions24h: 0, admittedCardRevisions: [] }] },
    acceptedDependencies: [], degraded: [] };
  return { policy, snapshot };
}
function inputs(f) {
  const { hash: _hash, ...policy } = f.policy;
  return { policy: createPolicy(policy), snapshot: createSnapshot(f.snapshot), cards: f.snapshot.readyQueue };
}
const run = f => plan(inputs(f));
const selected = decision => decision.assignments.filter(a => a.candidate !== null);

test('planner qualification uses the exported adapter version exclusively', () => {
  const f = fixture();
  f.snapshot.machines[0].adapterVersions = [CREW_ADAPTER_VERSION];
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.machines[0].adapterVersions = [`${CREW_ADAPTER_VERSION}-obsolete`];
  assert.equal(selected(run(f)).length, 0);
});

test('transaction arbitration chooses exactly the full planner first assignment', () => {
  for (const count of [1, 3, 20]) {
    const input = inputs(fixture(count));
    assert.deepEqual(nextAdmission(input), selected(plan(input))[0]);
  }
  const f = fixture();
  f.policy.kill.fleet = true;
  assert.equal(nextAdmission(inputs(f)), null);
});
function model(f, name, duration, rate) {
  f.snapshot.models.push({ ...structuredClone(f.snapshot.models[0]), model: name,
    invocation: obs({ model: name, seatId: 'seat-0', harness: 'crew' }) });
  f.policy.qualityPriors.push({ ...prior(name), durationMs: duration,
    rates: { usdMicrosPerMTok: rate, quotaMillionthsPerMTok: rate } });
}
function breaker(domain, scope = {}) {
  return { id: 'breaker', scope: { domain, provider: null, accountId: null, model: null, machine: null, ...scope },
    state: 'open', failureCount: 1, openedAtMs: NOW - 100_000, retryAtMs: NOW - 1,
    probeAttemptId: null, lastCause: 'redacted failure' };
}

test('pure shadow decisions replay identically without mutating pinned inputs', () => {
  const input = inputs(fixture(3));
  const before = canonicalJson(input);
  const a = plan(input);
  assert.equal(canonicalJson(a), canonicalJson(plan(JSON.parse(JSON.stringify(input)))));
  assert.equal(canonicalJson(input), before);
  assert.equal(selected(a).length, 3);
  assert.equal(a.expectedSpend[0].estimate, 300);
  assert.equal(a.createdAtMs, NOW);
  assert.equal(a.mode, 'shadow');
  assert.ok(Object.isFrozen(a.assignments));
});

test('unordered input permutations preserve exact decision JSON and candidate IDs', () => {
  const f = fixture(3);
  model(f, 'other', 100, 100);
  const a = run(f);
  for (const field of ['seats', 'models', 'accounts', 'machines']) f.snapshot[field].reverse();
  f.policy.roster.reverse();
  f.policy.qualityPriors.reverse();
  f.snapshot.machines[0].tools.reverse();
  f.snapshot.readyQueue.forEach(c => c.resources.reverse());
  assert.deepEqual(run(f), a);
});

test('invalid schema, hash mismatch, duplicate IDs, duplicate cards and cycles reject', () => {
  const f = fixture();
  const input = inputs(f);
  assert.throws(() => plan({ ...input, snapshot: { ...input.snapshot, asOfMs: NOW + 1 } }), /snapshot_invalid/);
  assert.throws(() => plan({ ...input, policy: { ...input.policy, version: 'tampered' } }), /policy_invalid/);
  assert.throws(() => plan({ ...input, cards: [{ ...card(1), revision: '1' }] }));
  assert.throws(() => plan({ ...input, cards: [card(1), card(1)] }), /dag_invalid/);
  f.snapshot.seats.push(f.snapshot.seats[0]);
  assert.throws(() => run(f), /duplicate identity/);
  const cyclic = fixture(2);
  cyclic.snapshot.readyQueue[0].deps = [{ project: 'p', card: 2 }];
  cyclic.snapshot.readyQueue[1].deps = [{ project: 'p', card: 1 }];
  assert.throws(() => run(cyclic), /dag_invalid/);
});

test('20-card DAG launches only independently accepted dependency revisions', () => {
  const f = fixture(20);
  f.snapshot.readyQueue.forEach((c, i) => { c.deps = i ? [{ project: 'p', card: i }] : []; });
  assert.deepEqual(selected(run(f)).map(a => a.card), [1]);
  f.snapshot.acceptedDependencies = [{ project: 'p', card: 1, revision: 0, acceptanceId: 'old' }];
  assert.deepEqual(selected(run(f)).map(a => a.card), [1]);
  f.snapshot.acceptedDependencies[0].revision = 1;
  assert.deepEqual(selected(run(f)).map(a => a.card), [1, 2]);
});

test('recent invocation survives catalog timeout but scoped open/half-open breakers win', () => {
  const f = fixture();
  f.snapshot.models[0].catalog = { ...obs(null), status: 'error' };
  assert.equal(selected(run(f)).length, 1);
  for (const state of ['open', 'half-open']) {
    f.snapshot.breakers = [{ ...breaker('account', { accountId: 'account' }), state }];
    assert.equal(selected(run(f)).length, 0);
  }
  f.snapshot.breakers = [breaker('runner', { machine: 'another-host' })];
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.breakers = [breaker('runner', { machine: 'host' })];
  assert.equal(selected(run(f)).length, 0);
});

test('expired recovery boundary never launches ordinary work or mutates a probe', () => {
  const f = fixture(10);
  f.snapshot.breakers = [breaker('provider', { provider: 'provider' })];
  const input = inputs(f);
  for (let i = 0; i < 10; i++) assert.equal(selected(plan(input)).length, 0);
  assert.equal(input.snapshot.breakers[0].probeAttemptId, null);
  f.snapshot.breakers[0].state = 'closed';
  assert.equal(selected(run(f)).length, 10);
});

test('listed evidence requires a valid pin or a bounded exploration slot', () => {
  const f = fixture();
  f.snapshot.models[0].invocation = obs(null);
  assert.equal(selected(run(f)).length, 0);
  const { snapshot, policy } = inputs(f);
  f.snapshot.readyQueue[0].pin = { candidateId: deriveCandidates(snapshot, policy)[0].id, approvalId: 'approval' };
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.accounts[0].windows[0].remaining = obs(null);
  assert.equal(selected(run(f)).length, 0);
});

test('unknown live default stays on its seat and never becomes a named model', () => {
  const f = fixture(2);
  const evidence = f.snapshot.models[0];
  evidence.model = null;
  f.snapshot.seats[0].model = null;
  evidence.invocation = obs(null);
  evidence.liveUse = { seatId: 'seat-0', harness: 'crew', attemptId: 'old-attempt' };
  const { snapshot, policy } = inputs(f);
  const candidates = deriveCandidates(snapshot, policy);
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].model, null);
  assert.equal(modelState(candidates[0], snapshot, policy).state, 'live-default');
  assert.equal(CandidateSchema.parse(candidates[0]).model, null);
  assert.equal(selected(run(f)).length, 0);
  assert.ok(run(f).waiting[0].reasons.includes('no_estimate'));
});

test('missing estimates, null quota rates and stale/unknown windows never become free capacity', () => {
  const f = fixture();
  f.snapshot.accounts[0].windows.push({ ...structuredClone(f.snapshot.accounts[0].windows[0]), id: 'quota', kind: 'quota', unit: 'quotaMillionths' });
  f.policy.qualityPriors[0].rates.quotaMillionthsPerMTok = null;
  assert.ok(run(f).waiting[0].reasons.includes('no_estimate'));
  f.policy.qualityPriors[0].rates.quotaMillionthsPerMTok = 10;
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.accounts[0].windows[1].remaining = obs(null);
  assert.match(run(f).waiting[0].reasons.join(), /balance_unknown/);
  f.snapshot.accounts[0].windows[1].remaining = { ...obs(1000), observedAtMs: NOW - f.policy.balanceTtlMs - 1 };
  assert.match(run(f).waiting[0].reasons.join(), /balance_stale/);
  f.policy.qualityPriors = [];
  assert.ok(run(f).waiting[0].reasons.includes('no_estimate'));
});

test('integer rate arithmetic rounds upwards and preserves separate unit vectors', () => {
  const f = fixture();
  f.policy.qualityPriors[0].tokenEstimate = 1;
  f.snapshot.accounts[0].windows.push({ ...structuredClone(f.snapshot.accounts[0].windows[0]), id: 'quota', kind: 'quota', unit: 'quotaMillionths' });
  const decision = run(f);
  assert.deepEqual(decision.expectedSpend.map(c => c.estimate), [1, 1]);
  assert.equal(new Set(decision.expectedSpend.map(c => c.unit)).size, 2);
  assert.ok(decision.expectedSpend.every(c => c.maxLiability === c.estimate));
});

test('shared budgets, seats and machine capacity are consumed within one plan', () => {
  const f = fixture(3);
  f.snapshot.accounts[0].windows[0].remaining = obs(150);
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.accounts[0].windows[0].remaining = obs(1000);
  f.snapshot.machines[0].maxSeats = 2;
  assert.equal(selected(run(f)).length, 2);
  f.snapshot.machines[0].maxSeats = 3;
  f.snapshot.seats[0].busy = true;
  assert.equal(selected(run(f)).length, 2);
});

test('tree overlap, quarantine and same-plan file collisions defer conflicting writers', () => {
  const f = fixture(2);
  f.snapshot.readyQueue[1].resources = structuredClone(f.snapshot.readyQueue[0].resources);
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.claims = [{ repoId: 'repo', kind: 'tree', key: 'p', mode: 'write', id: 'claim',
    attemptId: 'attempt', generation: 1, state: 'quarantined' }];
  assert.equal(selected(run(f)).length, 0);
});

test('capability, qualified adapter, headroom, tools, binding and kill are hard filters', () => {
  for (const change of [f => { f.snapshot.machines[0].adapterVersions = []; },
    f => { f.snapshot.machines[0].health.value.memTotal = null; },
    f => { f.snapshot.machines[0].tools = []; },
    f => { f.snapshot.machines[0].credentialBindings = []; },
    f => { f.policy.kill.fleet = true; },
    f => { f.policy.qualityPriors[0].capabilityScorePpm = 0; f.policy.capabilityFloors[0].minimumScorePpm = 1; },
    f => { f.policy.placementByKind = {}; }, f => { f.policy.modeByProject = {}; }]) {
    const f = fixture(); change(f); assert.equal(selected(run(f)).length, 0);
  }
});

test('orchestrators share one protected reserve and all windows must fit', () => {
  const f = fixture();
  f.policy.dailyLimits.account = { usdMicros: 1_000_000, timeZone: 'UTC' };
  f.snapshot.accounts[0].orchestratorCount = 2;
  f.snapshot.accounts[0].windows[0].remaining = obs(250_100);
  assert.equal(selected(run(f)).length, 1);
  f.snapshot.accounts[0].windows[0].remaining = obs(250_099);
  assert.equal(selected(run(f)).length, 0);
});

test('time-first ranking applies the 1.10 band before normalized cost and stable IDs', () => {
  const f = fixture();
  model(f, 'slightly-slower-cheap', 109, 10);
  model(f, 'too-slow-cheap', 120, 1);
  assert.equal(selected(run(f))[0].candidate.model, 'slightly-slower-cheap');
  const same = fixture(); model(same, 'equal', 100, 100);
  const decision = run(same);
  const ids = deriveCandidates(inputs(same).snapshot, inputs(same).policy).map(c => c.id).sort();
  assert.equal(selected(decision)[0].candidate.id, ids[0]);
});

test('fitness uses five judged samples, beta smoothing and dimension pooling', () => {
  const f = fixture();
  const cell = { provider: 'provider', model: 'model', effort: 'high', harness: 'crew', kind: 'cli', difficulty: 'easy',
    machine: null, judged: 5, passes: 4, failures: 1, pending: 50, infra: 100,
    windowStartMs: NOW - 30 * 24 * HOUR, windowEndMs: NOW, medianDurationMs: 50,
    medianTokens: 10, probabilityPpm: 1, sourceVersion: 'verified' };
  f.snapshot.fitness = [cell];
  const { snapshot, policy } = inputs(f);
  const candidate = deriveCandidates(snapshot, policy)[0];
  const score = fitnessEstimate(candidate, card(1), snapshot, policy);
  assert.equal(score.poolLevel, 'without-machine');
  assert.equal(score.expectedMs, 70);
  assert.equal(score.qualityProbabilityPpm, 714285);
  assert.equal(score.exactSamples, 0);
  f.snapshot.fitness[0].judged = 4; f.snapshot.fitness[0].failures = 0;
  assert.equal(selected(run(f))[0].eligible[0].poolLevel, 'prior');
});

test('R14 deadline and age weights are exact and capped', () => {
  const f = fixture();
  const schedule = f.snapshot.projectScheduling[1];
  schedule.deadlineMs = NOW - 1;
  const c = card(1, 'q'); c.readySinceMs = NOW - 20 * HOUR;
  assert.equal(priorityPpm(c, schedule, f.policy, NOW), 2_800_000);
  schedule.sidebarIndex = 0;
  assert.equal(priorityPpm(c, schedule, f.policy, NOW), 4_000_000);
});

test('fairness uses persisted 10th/20th opportunities and complete queue despite request subset', () => {
  for (const admissions of [9, 19]) {
    const f = fixture(3);
    f.snapshot.readyQueue[2] = card(3, 'q');
    f.snapshot.projectScheduling[1].fairnessWaitSinceMs = NOW - 20 * HOUR;
    f.snapshot.schedulingCounters.admissions = admissions;
    const input = inputs(f); input.cards = [f.snapshot.readyQueue[0]];
    const decision = plan(input);
    assert.equal(selected(decision)[0].project, 'q');
    assert.equal(selected(decision)[0].reason, 'fairness');
    assert.equal(selected(decision)[0].expectedAdmissionCounter, admissions + 1);
    assert.deepEqual(plan(JSON.parse(JSON.stringify(input))), decision);
    assert.equal(input.snapshot.schedulingCounters.admissions, admissions);
  }
});

test('an infeasible aged project does not consume the fairness opportunity', () => {
  const f = fixture(2);
  f.snapshot.readyQueue[1] = card(2, 'q');
  f.snapshot.readyQueue[1].needs = ['absent'];
  f.snapshot.projectScheduling[1].fairnessWaitSinceMs = NOW - 20 * HOUR;
  f.snapshot.schedulingCounters.admissions = 9;
  assert.equal(selected(run(f))[0].project, 'p');
});

test('exploration is deterministic, batch/account capped and cannot explore hard or external work', () => {
  const f = fixture(20);
  const first = run(f);
  assert.equal(selected(first).filter(a => a.exploration).length, 2);
  assert.deepEqual(run(f), first);
  f.snapshot.schedulingCounters.accounts[0].explorationAdmissions24h = 10;
  assert.equal(selected(run(f)).filter(a => a.exploration).length, 0);
  for (const change of [c => { c.difficulty = 'hard'; }, c => { c.effectClass = 'external'; }]) {
    const hard = fixture(10); hard.policy.qualityPriors.push({ ...prior(), difficulty: 'hard' });
    hard.snapshot.readyQueue.forEach(change);
    assert.equal(selected(run(hard)).filter(a => a.exploration).length, 0);
  }
  assert.equal(selected(run(fixture(9))).filter(a => a.exploration).length, 0);
});

test('rolling counters, expiry and replayed revisions cannot mint an exploration slot', () => {
  const f = fixture(10);
  f.snapshot.schedulingCounters.accounts[0].lowRiskCards24h = 0;
  const initial = run(f);
  assert.ok(selected(initial).filter(a => a.exploration).length <= 1);
  const chosen = selected(run(fixture(10))).find(a => a.exploration);
  f.snapshot.schedulingCounters.accounts[0] = { accountId: 'account', lowRiskCards24h: 9,
    explorationAdmissions24h: 0, admittedCardRevisions: [canonicalJson(['p', chosen.card, 1])] };
  assert.equal(selected(run(f)).filter(a => a.exploration).length, 0);
  f.snapshot.schedulingCounters.accounts[0].explorationAdmissions24h = 2;
  f.snapshot.schedulingCounters.accounts[0].lowRiskCards24h = 1;
  assert.equal(selected(run(f)).filter(a => a.exploration).length, 0);
});

test('empty candidate pools and split batches allocate no extra exploration', () => {
  const f = fixture(10); f.policy.roster = [];
  assert.equal(selected(run(f)).length, 0);
  for (let offset = 0; offset < 20; offset += 5) {
    const split = fixture(5); split.snapshot.readyQueue = split.snapshot.readyQueue.map(c => ({ ...c, card: c.card + offset }));
    assert.equal(selected(run(split)).filter(a => a.exploration).length, 0);
  }
});

test('prior rate schema rejects coercion and seeds preserve catalog prices without invented quota', () => {
  assert.throws(() => QualityPriorSchema.parse({ ...prior(), rates: { usdMicrosPerMTok: '100', quotaMillionthsPerMTok: null } }));
  const registry = JSON.parse(readFileSync(new URL('../../engine/registry.template.json', import.meta.url), 'utf8'));
  for (const seed of LEGACY_RATE_INPUTS) {
    const row = registry.models[seed.model];
    assert.equal(seed.rates.usdMicrosPerMTok, Math.ceil(Math.max(row.cost_in, row.cost_out) * 1e6));
    assert.equal(seed.rates.quotaMillionthsPerMTok, null);
    assert.equal(seed.rateAsOfMs, 0);
  }
  const f = fixture();
  const { snapshot, policy } = inputs(f);
  assert.equal(estimateCharges(deriveCandidates(snapshot, policy)[0], card(1), snapshot, policy)[0].estimate, 100);
});

test('20-card pinned plan remains within the warm three-second planning budget', t => {
  const input = inputs(fixture(20));
  const samples = [];
  for (let i = 0; i < 100; i++) {
    const start = performance.now(); plan(input); samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  t.diagnostic(`100 warm plans: p95 ${samples[94].toFixed(1)} ms`);
  assert.ok(samples[94] < 3000, `p95 ${samples[94]} ms`);
});

test('rounding displayed milliseconds cannot widen the exact time tie band', () => {
  const f = fixture();
  f.policy.qualityPriors[0].durationMs = 1;
  model(f, 'slower', 2, 1);
  f.policy.qualityPriors[1].successPseudoCount = 1;
  f.policy.qualityPriors[1].failurePseudoCount = 0;
  assert.equal(selected(run(f))[0].candidate.model, 'model');
});

test('fractional costs below one displayed ppm still choose the cheaper candidate', () => {
  const f = fixture();
  f.snapshot.accounts[0].windows[0].remaining = obs(10_000_000);
  model(f, 'cheaper', 100, 1);
  f.policy.qualityPriors[0].rates.usdMicrosPerMTok = 2;
  const decision = run(f);
  assert.equal(selected(decision)[0].candidate.model, 'cheaper');
  assert.equal(selected(decision)[0].eligible[0].normalizedCostPpm, 1);
});

test('fairness resets its simulated anchor after a grant and retains individual ages', () => {
  const f = fixture(20);
  f.snapshot.schedulingCounters.admissions = 9;
  f.snapshot.readyQueue[18] = card(19, 'q');
  f.snapshot.readyQueue[19] = card(20, 'q');
  f.snapshot.projectScheduling[1].fairnessWaitSinceMs = NOW - 20 * HOUR;
  const chosen = selected(run(f));
  assert.equal(chosen[0].project, 'q');
  assert.equal(chosen[10].expectedAdmissionCounter, 20);
  assert.equal(chosen[10].project, 'p');
  assert.equal(f.snapshot.readyQueue[19].readySinceMs, NOW - HOUR);
});

test('unknown task kinds skip exact kind cells and use kind-free fitness', () => {
  const f = fixture();
  f.snapshot.readyQueue[0].kind = 'custom';
  f.policy.qualityPriors[0].kind = '*';
  f.snapshot.fitness = [{ provider: 'provider', model: 'model', effort: 'high', harness: 'crew',
    kind: null, difficulty: 'easy', machine: null, judged: 5, passes: 4, failures: 1,
    pending: 0, infra: 0, windowStartMs: NOW - HOUR, windowEndMs: NOW,
    medianDurationMs: 50, medianTokens: 10, probabilityPpm: 1, sourceVersion: 'verified' }];
  assert.equal(selected(run(f))[0].eligible[0].poolLevel, 'without-kind');
});

test('equal-priority cards prefer the longest downstream path without launching its children', () => {
  const f = fixture(3);
  f.snapshot.readyQueue[2].deps = [{ project: 'p', card: 2 }];
  assert.deepEqual(selected(run(f)).map(a => a.card), [2, 1]);
});

test('future or stale invocation without live evidence cannot authorize an unpinned model', () => {
  for (const observedAtMs of [NOW + 1, NOW - 24 * HOUR - 1]) {
    const f = fixture();
    f.snapshot.models[0].catalog = obs(null);
    f.snapshot.models[0].invocation.observedAtMs = observedAtMs;
    assert.match(run(f).waiting[0].reasons.join(), /model_evidence_unknown/);
  }
});

test('exploration-only candidates cannot narrow the normal time tie set', () => {
  const f = fixture();
  f.policy.qualityPriors[0].durationMs = 109;
  model(f, 'cheaper-normal', 115, 10);
  model(f, 'listed-only', 100, 1);
  f.snapshot.models[2].invocation = obs(null);
  assert.equal(selected(run(f))[0].candidate.model, 'cheaper-normal');
});

test('a stale catalog identity cannot erase the model identified by a successful invocation', () => {
  const f = fixture();
  f.snapshot.models[0].model = 'catalog-old';
  f.snapshot.models[0].catalog = obs(null);
  assert.equal(selected(run(f))[0].candidate.model, 'model');
});

test('an unknown task kind cannot use an invented kind-specific prior', () => {
  const f = fixture();
  f.snapshot.readyQueue[0].kind = 'custom';
  f.policy.qualityPriors[0].kind = 'custom';
  assert.equal(selected(run(f)).length, 0);
  f.policy.qualityPriors[0].kind = '*';
  assert.equal(selected(run(f)).length, 1);
});
