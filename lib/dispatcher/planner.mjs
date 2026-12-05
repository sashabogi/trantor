import { z } from 'zod';
import { CandidateSchema, DecisionSchema, PolicySchema, WorkCardSchema } from './schemas.mjs';
import { canonicalHash, canonicalJson, deepFreeze, hashCards, hashDecision, verifySnapshot } from './snapshot.mjs';
import { CREW_ADAPTER_VERSION } from './harness/contract.mjs';
import { activeOverride } from './accounts.mjs';
import { conflictingResources, canonicalResource } from './resources.mjs';

const PPM = 1_000_000n;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const kinds = new Set(['ui', 'frontend-logic', 'backend', 'hub', 'cli', 'rust-native',
  'test-fix', 'research', 'review', 'docs']);
const compare = (a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b));
const keyOf = card => canonicalJson([card.project, card.card]);
const revisionOf = card => canonicalJson([card.project, card.card, card.revision]);
const ordered = values => [...values].sort((a, b) => compare(canonicalJson(a), canonicalJson(b)));
const safeNumber = value => z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).parse(Number(value));
const ceilRatio = (numerator, denominator) => safeNumber((numerator + denominator - 1n) / denominator);
const ratioCompare = (a, b) => {
  const difference = a.numerator * b.denominator - b.numerator * a.denominator;
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
};

function fresh(observation, now, ttl) {
  return observation.status === 'ok' && observation.value !== null && observation.observedAtMs !== null
    && observation.observedAtMs <= now && now - observation.observedAtMs <= ttl;
}

export function candidateId(candidate) {
  const { id: _id, ...identity } = CandidateSchema.parse({ ...candidate, id: 'pending' });
  return `c-${canonicalHash(identity).slice(7)}`;
}

export function scopeMatches(scope, candidate) {
  return ['provider', 'accountId', 'model', 'machine'].every(field =>
    scope[field] === null || scope[field] === candidate[field]);
}

// Retry boundaries authorize a separate bounded probe, never ordinary work.
export function modelState(candidate, snapshot, policy) {
  const breakers = snapshot.breakers.filter(breaker => breaker.state !== 'closed'
    && scopeMatches(breaker.scope, candidate));
  if (breakers.length) return { state: 'blocked', reasons: breakers.map(b => `breaker:${b.id}`).sort(compare) };
  const evidence = snapshot.models.filter(model => model.provider === candidate.provider
    && (model.accountId === null || model.accountId === candidate.accountId));
  if (candidate.model !== null && evidence.some(model =>
    fresh(model.invocation, snapshot.asOfMs, policy.invocationTtlMs)
    && model.invocation.value.model === candidate.model)) return { state: 'invoked', reasons: [] };
  if (candidate.model === null && evidence.some(model => model.model === null
    && model.liveUse?.seatId === candidate.seatId && model.liveUse.harness === candidate.harness)) {
    return { state: 'live-default', reasons: [] };
  }
  if (candidate.model !== null && evidence.some(model => model.model === candidate.model
    && fresh(model.catalog, snapshot.asOfMs, policy.discoveryTtlMs) && model.catalog.value === true
    && fresh(model.entitlement, snapshot.asOfMs, policy.discoveryTtlMs) && model.entitlement.value === true)) {
    return { state: 'listed', reasons: [] };
  }
  return { state: 'blocked', reasons: ['model_evidence_unknown'] };
}

export function deriveCandidates(snapshot, policy) {
  const candidates = new Map();
  for (const roster of policy.roster.filter(entry => entry.enabled)) {
    const seat = snapshot.seats.find(entry => entry.id === roster.seatId);
    if (!seat || seat.machine !== roster.host || seat.harness !== roster.harness) continue;
    const account = snapshot.accounts.find(entry => entry.id === seat.accountId);
    if (!account || account.status !== 'verified') continue;
    for (const model of snapshot.models) {
      if (model.provider !== account.provider || (model.accountId !== null && model.accountId !== account.id)) continue;
      const identities = new Set([model.model]);
      if (fresh(model.invocation, snapshot.asOfMs, policy.invocationTtlMs)) identities.add(model.invocation.value.model);
      for (const modelId of identities) {
        if (modelId === null && (seat.model !== null || model.liveUse?.seatId !== seat.id
          || model.liveUse.harness !== seat.harness)) continue;
        const efforts = new Set(model.efforts);
        if (policy.qualityPriors.some(prior => prior.provider === account.provider && prior.model === modelId
          && prior.effort === 'default' && (prior.harness === undefined || prior.harness === seat.harness)
          && (prior.seatId === undefined || prior.seatId === seat.id))) efforts.add('default');
        for (const effort of efforts) {
          const identity = { provider: account.provider, model: modelId, effort, accountId: account.id,
            harness: seat.harness, machine: seat.machine, seatId: seat.id };
          const candidate = { id: candidateId(identity), ...identity };
          candidates.set(candidate.id, candidate);
        }
      }
    }
  }
  return [...candidates.values()].sort((a, b) => compare(a.id, b.id));
}

function priorFor(candidate, card, policy, snapshot) {
  if (candidate.model === null && !snapshot.seats.some(seat => seat.id === candidate.seatId
    && seat.harness === candidate.harness && seat.model === null)) return null;
  const matching = policy.qualityPriors.filter(prior => prior.provider === candidate.provider
    && prior.model === candidate.model && prior.effort === candidate.effort
    && (prior.seatId === undefined || prior.seatId === candidate.seatId)
    && (prior.harness === undefined || prior.harness === candidate.harness)
    && prior.difficulty === card.difficulty && ((kinds.has(card.kind) && prior.kind === card.kind) || prior.kind === '*'));
  return matching.sort((a, b) => Number(b.harness === candidate.harness) - Number(a.harness === candidate.harness)
    || Number(b.kind === card.kind) - Number(a.kind === card.kind)
    || b.sourceDateMs - a.sourceDateMs || compare(canonicalJson(a), canonicalJson(b)))[0] ?? null;
}

export function fitnessEstimate(candidate, card, snapshot, policy) {
  const common = snapshot.fitness.filter(cell => cell.provider === candidate.provider
    && cell.model === candidate.model && cell.harness === candidate.harness && cell.difficulty === card.difficulty
    && cell.windowEndMs <= snapshot.asOfMs && cell.windowStartMs >= Math.max(0, snapshot.asOfMs - 30 * DAY)
    && cell.passes + cell.failures === cell.judged);
  const levels = [
    ['exact', candidate.effort, card.kind, candidate.machine],
    ['without-machine', candidate.effort, card.kind, null],
    ['without-kind', candidate.effort, null, null],
    ['without-effort', null, null, null],
  ];
  const exact = common.filter(cell => cell.effort === candidate.effort && cell.kind === card.kind
    && cell.machine === candidate.machine).sort((a, b) => b.windowEndMs - a.windowEndMs
      || compare(canonicalJson(a), canonicalJson(b)))[0];
  for (const [poolLevel, effort, kind, machine] of levels) {
    if ((!kinds.has(card.kind) || candidate.model === null) && kind !== null) continue;
    const cell = common.filter(row => row.effort === effort && row.kind === kind && row.machine === machine
      && row.judged >= 5).sort((a, b) => b.windowEndMs - a.windowEndMs
        || compare(canonicalJson(a), canonicalJson(b)))[0];
    if (cell && cell.medianDurationMs !== null && cell.medianDurationMs > 0 && cell.medianTokens !== null) {
      const numerator = BigInt(cell.passes) + 1n;
      const denominator = BigInt(cell.judged) + 2n;
      return { poolLevel, sampleCount: cell.judged, exactSamples: exact?.judged ?? 0,
        qualityProbabilityPpm: safeNumber(numerator * PPM / denominator),
        time: { numerator: BigInt(cell.medianDurationMs) * denominator, denominator: numerator },
        expectedMs: ceilRatio(BigInt(cell.medianDurationMs) * denominator, numerator) };
    }
  }
  const prior = priorFor(candidate, card, policy, snapshot);
  if (!prior) return null;
  const measured = prior.judged !== undefined && prior.passes !== undefined;
  if (!measured && prior.successPseudoCount === 0) return null;
  const numerator = measured ? BigInt(prior.passes) + 1n : BigInt(prior.successPseudoCount);
  const denominator = measured ? BigInt(prior.judged) + 2n : numerator + BigInt(prior.failurePseudoCount);
  return { poolLevel: 'prior', sampleCount: measured ? prior.judged : 0, exactSamples: exact?.judged ?? 0,
    qualityProbabilityPpm: safeNumber(numerator * PPM / denominator),
    time: { numerator: BigInt(prior.durationMs) * denominator, denominator: numerator },
    expectedMs: ceilRatio(BigInt(prior.durationMs) * denominator, numerator) };
}

export function priorityPpm(card, project, policy, now) {
  const index = Math.min(project.sidebarIndex, policy.ranking.priorityBasesPpm.length - 1);
  const base = BigInt(policy.ranking.priorityBasesPpm[index]);
  const deadline = project.deadlineMs !== null && project.deadlineMs - now <= policy.ranking.deadlineHorizonMs ? 2n : 1n;
  const age = BigInt(Math.max(0, now - card.readySinceMs));
  const aging = PPM + age * BigInt(policy.ranking.agingPerHourPpm) / BigInt(HOUR);
  const capped = aging < BigInt(policy.ranking.agingCapPpm) ? aging : BigInt(policy.ranking.agingCapPpm);
  const weight = base * deadline * capped / PPM;
  return safeNumber(weight < 4n * PPM ? weight : 4n * PPM);
}

function validateQueue(snapshot, cards) {
  const queue = new Map();
  for (const card of snapshot.readyQueue) {
    if (queue.has(keyOf(card))) throw new Error('dag_invalid: duplicate card');
    queue.set(keyOf(card), card);
  }
  const requested = new Set();
  for (const card of cards) {
    const key = keyOf(card);
    if (requested.has(key)) throw new Error('dag_invalid: duplicate card');
    requested.add(key);
    if (queue.has(key) && canonicalJson(queue.get(key)) !== canonicalJson(card)) throw new Error('card_stale');
    queue.set(key, card);
  }
  const visiting = new Set();
  const visited = new Set();
  function visit(key) {
    if (visiting.has(key)) throw new Error('dag_invalid: cycle');
    if (visited.has(key) || !queue.has(key)) return;
    visiting.add(key);
    for (const dep of queue.get(key).deps) visit(keyOf(dep));
    visiting.delete(key);
    visited.add(key);
  }
  for (const key of queue.keys()) visit(key);
  return [...queue.values()];
}

function readiness(card, snapshot, queue, allowBoard) {
  if (card.readySinceMs === null || card.readySinceMs > snapshot.asOfMs) return ['not_ready'];
  if (allowBoard && card.depsBasis === 'board') return [];
  return card.deps.filter(dep => !snapshot.acceptedDependencies.some(accepted =>
    keyOf(dep) === keyOf(accepted) && (!queue.has(keyOf(dep))
      || queue.get(keyOf(dep)).revision === accepted.revision))).map(dep => `dependency_pending:${keyOf(dep)}`);
}

function machineReasons(candidate, card, snapshot, policy, state) {
  const seat = snapshot.seats.find(entry => entry.id === candidate.seatId);
  const machine = snapshot.machines.find(entry => entry.id === candidate.machine);
  const host = policy.placementByKind[card.kind] ?? policy.placementByKind.default;
  const reasons = [];
  if (!host || host !== candidate.machine) reasons.push('placement_unavailable');
  if (seat.busy || state.seats.has(seat.id)) reasons.push('seat_busy');
  if (!machine || !fresh(machine.health, snapshot.asOfMs, policy.machineTtlMs)) return [...reasons, 'machine_unknown'];
  if (candidate.harness !== 'crew' || !machine.adapterVersions.includes(CREW_ADAPTER_VERSION)) reasons.push('adapter_unqualified');
  if (!machine.credentialBindings.includes(candidate.accountId)) reasons.push('credential_missing');
  if (card.needs.some(need => !machine.tools.includes(need))) reasons.push('tools_missing');
  if (machine.activeSeats + (state.machines.get(machine.id) ?? 0) >= machine.maxSeats) reasons.push('machine_full');
  const health = machine.health.value;
  const limits = policy.machineLimits;
  if ([health.cpuPct, health.memPressurePct, health.diskFree, health.memUsed, health.memTotal].includes(null)) {
    reasons.push('machine_headroom_unknown');
  } else if (health.cpuPct >= limits.cpuPct || health.memPressurePct >= limits.memPressurePct
    || health.diskFree < limits.minDiskFreeBytes || health.memTotal - health.memUsed < limits.minFreeMemoryBytes) {
    reasons.push('machine_headroom');
  }
  return reasons;
}

function lowRisk(card) {
  return card.difficulty !== 'hard' && card.effectClass !== 'external' && card.drill.length > 0;
}

function rankCandidates(entries, policy) {
  const remaining = [...entries];
  const ranked = [];
  while (remaining.length) {
    const minimum = remaining.reduce((best, entry) => ratioCompare(entry.time, best.time) < 0 ? entry : best).time;
    const tied = remaining.filter(entry => entry.time.numerator * minimum.denominator * PPM
      <= minimum.numerator * entry.time.denominator * BigInt(policy.ranking.tieRatioPpm));
    tied.sort((a, b) => ratioCompare(a.cost, b.cost)
      || ratioCompare(a.time, b.time) || compare(a.candidate.id, b.candidate.id));
    const chosen = tied[0];
    chosen.score.rank = ranked.length + 1;
    ranked.push(chosen);
    remaining.splice(remaining.indexOf(chosen), 1);
  }
  return ranked;
}

export function estimateCharges(candidate, card, snapshot, policy) {
  const prior = priorFor(candidate, card, policy, snapshot);
  const account = snapshot.accounts.find(entry => entry.id === candidate.accountId);
  if (!prior || prior.rateAsOfMs > snapshot.asOfMs || !account?.windows.length) return null;
  const charges = [];
  for (const window of ordered(account.windows)) {
    const rate = window.unit === 'usdMicros' ? prior.rates.usdMicrosPerMTok : prior.rates.quotaMillionthsPerMTok;
    if (rate === null) return null;
    const estimate = ceilRatio(BigInt(prior.tokenEstimate) * BigInt(rate), PPM);
    charges.push({ accountId: account.id, windowId: window.id, unit: window.unit,
      estimate, maxLiability: estimate, source: `${prior.rateSource}@${prior.rateAsOfMs}` });
  }
  return charges;
}

function budget(candidate, charges, snapshot, policy, state) {
  const account = snapshot.accounts.find(entry => entry.id === candidate.accountId);
  const reasons = [];
  let normalizedCostPpm = 0;
  let cost = { numerator: 0n, denominator: 1n };
  for (const charge of charges) {
    const window = account.windows.find(entry => entry.id === charge.windowId);
    const suffix = `${account.id}:${window.id}`;
    if (window.accountId !== account.id) { reasons.push(`window_account_mismatch:${suffix}`); continue; }
    if (!fresh(window.remaining, snapshot.asOfMs, policy.balanceTtlMs)) {
      reasons.push(`balance_${window.remaining.value === null ? 'unknown' : 'stale'}:${suffix}`); continue;
    }
    if ((window.kind !== 'prepaid' && window.resetsAtMs === null)
      || (window.resetsAtMs !== null && window.resetsAtMs <= snapshot.asOfMs)
      || (window.startsAtMs !== null && window.startsAtMs > snapshot.asOfMs)) {
      reasons.push(`reset_unknown:${suffix}`); continue;
    }
    let reserve = window.reserve;
    if (account.orchestratorCount > 0) {
      const capacity = window.unit === 'usdMicros' ? policy.dailyLimits[account.id]?.usdMicros : window.capacity;
      if (capacity === null || capacity === undefined) { reasons.push(`reserve_unknown:${suffix}`); continue; }
      const fraction = ceilRatio(BigInt(capacity) * BigInt(policy.reserveFractionPpm), PPM);
      reserve = Math.max(reserve, fraction, window.unit === 'usdMicros' ? policy.prepaidReserveFloorMicros : 0);
    }
    const override = activeOverride({ overrides: policy.accountOverrides, accountId: account.id, windowId: window.id, nowMs: snapshot.asOfMs });
    if (override) {
      const pools = snapshot.accounts.flatMap(a => a.windows.filter(w => w.id === override.escrowPoolId).map(w => ({ account: a, window: w })));
      if (pools.length !== 1 || pools[0].account.status !== 'verified' || pools[0].window.unit !== window.unit
        || override.unit !== window.unit || !fresh(pools[0].window.remaining, snapshot.asOfMs, policy.balanceTtlMs)
        || pools[0].account.id === account.id && pools[0].window.id === window.id) {
        reasons.push(`escrow_unavailable:${suffix}`); continue;
      }
    }
    const available = window.remaining.value + (override?.amount || 0) - reserve - window.heldLiability
      - (state.spend.get(canonicalJson([account.id, window.id])) ?? 0);
    if (available <= 0 || charge.estimate > available) { reasons.push(`budget_insufficient:${suffix}`); continue; }
    normalizedCostPpm = Math.max(normalizedCostPpm, ceilRatio(BigInt(charge.estimate) * PPM, BigInt(available)));
    const ratio = { numerator: BigInt(charge.estimate), denominator: BigInt(available) };
    if (ratioCompare(ratio, cost) > 0) cost = ratio;
  }
  return { reasons, normalizedCostPpm, cost };
}

function assess(card, candidates, snapshot, policy, state) {
  const entries = [];
  const excluded = [];
  for (const candidate of candidates) {
    const reasons = machineReasons(candidate, card, snapshot, policy, state);
    const evidence = modelState(candidate, snapshot, policy);
    reasons.push(...evidence.reasons);
    if (card.pin && candidate.id !== card.pin.candidateId) reasons.push('pin_mismatch');
    for (const exclusion of policy.exclusions) {
      if (scopeMatches(exclusion.scope, candidate)) reasons.push(`policy_exclusion:${exclusion.approvalId}`);
    }
    if (card.effectClass === 'workspace' && !card.resources.some(resource =>
      resource.kind === 'file' || resource.kind === 'tree')) reasons.push('resource_scope_unknown');
    if (reasons.length) {
      excluded.push({ candidateId: candidate.id, reasons: [...new Set(reasons)].sort(compare) });
      continue;
    }
    const prior = priorFor(candidate, card, policy, snapshot);
    const floor = policy.capabilityFloors.filter(entry => entry.difficulty === card.difficulty
      && [card.kind, 'code', '*'].includes(entry.kind));
    if (!floor.length || !prior || floor.some(entry => prior.capabilityScorePpm < entry.minimumScorePpm)) reasons.push('capability_floor');
    const fitness = fitnessEstimate(candidate, card, snapshot, policy);
    const charges = estimateCharges(candidate, card, snapshot, policy);
    if (!fitness || !charges) reasons.push('no_estimate');
    const affordability = charges ? budget(candidate, charges, snapshot, policy, state) : null;
    if (affordability) reasons.push(...affordability.reasons);
    const claims = [...card.resources.map(canonicalResource),
      { repoId: null, kind: 'seat', key: candidate.seatId, mode: 'write' }];
    if (conflictingResources(claims, state.claims).length) reasons.push('resource_conflict');
    const exploreOnly = evidence.state === 'listed' && card.pin === null;
    if (exploreOnly && (!lowRisk(card) || candidate.model === null || (fitness?.exactSamples ?? 0) >= 5)) {
      reasons.push('model_requires_pin_or_exploration');
    }
    if (reasons.length) {
      excluded.push({ candidateId: candidate.id, reasons: [...new Set(reasons)].sort(compare) });
    } else {
      const { exactSamples, time, ...scores } = fitness;
      entries.push({ candidate, charges, claims, exactSamples, time, cost: affordability.cost, exploreOnly,
        score: { ...candidate, ...scores, normalizedCostPpm: affordability.normalizedCostPpm,
          rank: 1, constraints: [evidence.state] } });
    }
  }
  const ranked = [...rankCandidates(entries.filter(entry => !entry.exploreOnly), policy),
    ...rankCandidates(entries.filter(entry => entry.exploreOnly), policy)];
  ranked.forEach((entry, index) => { entry.score.rank = index + 1; });
  return { entries: ranked, excluded };
}

function explorationSlots(cards, assessments, policy, batchId) {
  const lowRiskCards = cards.filter(lowRisk);
  if (lowRiskCards.length < Math.max(10, policy.exploration.minimumBatch)) return new Set();
  const count = safeNumber(BigInt(lowRiskCards.length) * BigInt(Math.min(100_000, policy.exploration.fractionPpm)) / PPM);
  const eligible = lowRiskCards.filter(card => card.pin === null && assessments.get(keyOf(card)).entries
    .some(entry => entry.candidate.model !== null && entry.exactSamples < 5));
  const hash = card => canonicalHash([policy.version, batchId, card.project, card.card, card.revision]);
  eligible.sort((a, b) => compare(hash(a), hash(b)) || compare(revisionOf(a), revisionOf(b)));
  return new Set(eligible.slice(0, count).map(keyOf));
}

function choose(card, assessment, slots, snapshot, policy, batchId, state) {
  if (slots.has(keyOf(card))) {
    const hash = entry => canonicalHash([snapshot.hash, batchId, card.project, card.card, entry.candidate.id]);
    const explorers = assessment.entries.filter(entry => entry.candidate.model !== null && entry.exactSamples < 5);
    explorers.sort((a, b) => a.exactSamples - b.exactSamples || compare(hash(a), hash(b))
      || compare(a.candidate.id, b.candidate.id));
    const entry = explorers[0];
    if (entry) {
      const counter = state.accounts.get(entry.candidate.accountId);
      if (counter && !counter.revisions.has(revisionOf(card))
        && BigInt(counter.exploration + 1) * PPM <= BigInt(counter.lowRisk + 1)
          * BigInt(Math.min(100_000, policy.exploration.fractionPpm))) return { entry, exploration: true };
    }
  }
  const entry = assessment.entries.find(entry => !entry.exploreOnly);
  return entry ? { entry, exploration: false } : null;
}

function criticalPaths(cards, assessments) {
  const memo = new Map();
  function path(card) {
    if (memo.has(keyOf(card))) return memo.get(keyOf(card));
    const duration = Math.min(...(assessments.get(keyOf(card))?.entries.map(entry => entry.score.expectedMs) ?? []));
    const downstream = cards.filter(child => child.deps.some(dep => keyOf(dep) === keyOf(card))).map(path);
    const value = (Number.isFinite(duration) ? duration : 0) + Math.max(0, ...downstream);
    memo.set(keyOf(card), value);
    return value;
  }
  cards.forEach(path);
  return memo;
}

function applySelection(card, selection, state, snapshot) {
  const { entry, exploration } = selection;
  state.seats.add(entry.candidate.seatId);
  state.machines.set(entry.candidate.machine, (state.machines.get(entry.candidate.machine) ?? 0) + 1);
  state.claims.push(...entry.claims);
  for (const charge of entry.charges) {
    const key = canonicalJson([charge.accountId, charge.windowId]);
    state.spend.set(key, safeNumber(BigInt(state.spend.get(key) ?? 0) + BigInt(charge.estimate)));
  }
  state.admissions++;
  if (lowRisk(card)) {
    const counter = state.accounts.get(entry.candidate.accountId);
    if (counter && !counter.revisions.has(revisionOf(card))) {
      counter.lowRisk++;
      if (exploration) counter.exploration++;
      counter.revisions.add(revisionOf(card));
    }
  }
  if (selection.fairness) state.waits.set(card.project, snapshot.asOfMs);
}

function sumSpend(assignments) {
  const totals = new Map();
  for (const assignment of assignments) {
    for (const charge of assignment.estimates) {
      const key = canonicalJson([charge.accountId, charge.windowId, charge.unit]);
      const total = totals.get(key) ?? { ...charge, estimate: 0, maxLiability: 0, source: 'planner:expected-only' };
      total.estimate = safeNumber(BigInt(total.estimate) + BigInt(charge.estimate));
      total.maxLiability = total.estimate;
      totals.set(key, total);
    }
  }
  return ordered([...totals.values()]);
}

function unique(values, key) {
  const seen = new Set();
  for (const value of values) {
    const id = key(value);
    if (seen.has(id)) throw new Error('snapshot_invalid: duplicate identity');
    seen.add(id);
  }
}

export function plan(input) {
  return solve(input, false);
}

export function nextAdmission(input) {
  return solve(input, true);
}

function solve(input, firstOnly) {
  const snapshot = verifySnapshot(input.snapshot);
  const policy = PolicySchema.parse(input.policy);
  const { hash, ...policyContent } = policy;
  if (hash !== canonicalHash(policyContent)) throw new Error('policy_invalid');
  if (snapshot.policyVersion !== policy.version || snapshot.plannerVersion !== policy.plannerVersion) throw new Error('policy_stale');
  const cards = z.array(WorkCardSchema).max(200).parse(input.cards);
  for (const field of ['accounts', 'machines', 'seats', 'breakers', 'claims']) unique(snapshot[field], value => value.id);
  unique(snapshot.projectScheduling, value => value.project);
  unique(snapshot.schedulingCounters.accounts, value => value.accountId);
  for (const account of snapshot.accounts) unique(account.windows, value => value.id);
  const queue = validateQueue(snapshot, cards);
  const byKey = new Map(queue.map(card => [keyOf(card), card]));
  const batchId = `b-${canonicalHash(ordered(queue.map(card => [card.project, card.card, card.revision]))).slice(7)}`;
  const candidates = deriveCandidates(snapshot, policy);
  const state = { claims: [...snapshot.claims], seats: new Set(), machines: new Map(), spend: new Map(),
    admissions: snapshot.schedulingCounters.admissions,
    waits: new Map(snapshot.projectScheduling.map(project => [project.project, project.fairnessWaitSinceMs])),
    accounts: new Map(snapshot.schedulingCounters.accounts.map(account => [account.accountId,
      { lowRisk: account.lowRiskCards24h, exploration: account.explorationAdmissions24h,
        revisions: new Set(account.admittedCardRevisions) }])) };
  const waiting = [];
  const ready = [];
  const assessments = new Map();
  const schedules = new Map(snapshot.projectScheduling.map(project => [project.project, project]));
  for (const card of queue) {
    const reasons = readiness(card, snapshot, byKey, !firstOnly && policy.modeByProject[card.project] === 'shadow');
    if (firstOnly && card.depsBasis === 'board') reasons.push('board_projection_only');
    if (!schedules.has(card.project)) reasons.push('project_schedule_unknown');
    if (!Object.hasOwn(policy.modeByProject, card.project) || policy.modeByProject[card.project] === 'off') reasons.push('project_off');
    if (policy.kill.fleet || policy.kill.projects.includes(card.project)) reasons.push('kill_switch');
    if (reasons.length) waiting.push({ project: card.project, card: card.card, reasons: reasons.sort(compare) });
    else ready.push(card);
    assessments.set(keyOf(card), assess(card, candidates, snapshot, policy, state));
  }
  const paths = criticalPaths(queue, assessments);
  const slots = explorationSlots(ready, assessments, policy, batchId);
  const order = (a, b) => priorityPpm(b, schedules.get(b.project), policy, snapshot.asOfMs)
    - priorityPpm(a, schedules.get(a.project), policy, snapshot.asOfMs)
    || paths.get(keyOf(b)) - paths.get(keyOf(a)) || a.readySinceMs - b.readySinceMs
    || compare(a.project, b.project) || a.card - b.card;
  ready.sort(order);
  const assignments = [];
  while (ready.length) {
    const options = ready.map(card => {
      const assessment = assess(card, candidates, snapshot, policy, state);
      assessments.set(keyOf(card), assessment);
      return { card, assessment, selection: choose(card, assessment, slots, snapshot, policy, batchId, state) };
    }).filter(option => option.selection);
    if (!options.length) break;
    let winner = options[0];
    if ((state.admissions + 1) % 10 === 0) {
      const fairness = options.filter(option => state.waits.get(option.card.project) !== null
        && snapshot.asOfMs - state.waits.get(option.card.project) >= 20 * HOUR);
      fairness.sort((a, b) => state.waits.get(a.card.project) - state.waits.get(b.card.project)
        || (schedules.get(a.card.project).readySinceMs ?? a.card.readySinceMs)
          - (schedules.get(b.card.project).readySinceMs ?? b.card.readySinceMs)
        || compare(a.card.project, b.card.project) || a.card.readySinceMs - b.card.readySinceMs || a.card.card - b.card.card);
      if (fairness.length) { winner = fairness[0]; winner.selection.fairness = true; }
    }
    const { card, assessment, selection } = winner;
    const { entry, exploration } = selection;
    assignments.push({ project: card.project, card: card.card, cardRevision: card.revision,
      candidate: entry.candidate, eligible: assessment.entries.map(value => value.score), excluded: assessment.excluded,
      expectedMs: entry.score.expectedMs, estimates: entry.charges, parallelGroup: 0,
      reason: selection.fairness ? 'fairness' : exploration ? 'exploration' : card.pin ? 'pinned' : 'ranked',
      expectedAdmissionCounter: state.admissions + 1, exploration, claims: entry.claims });
    if (firstOnly) return deepFreeze(assignments[0]);
    applySelection(card, selection, state, snapshot);
    ready.splice(ready.indexOf(card), 1);
  }
  if (firstOnly) return null;
  for (const card of ready) {
    const assessment = assessments.get(keyOf(card));
    const reasons = [...new Set(assessment.excluded.flatMap(entry => entry.reasons))];
    if (assessment.entries.some(entry => entry.exploreOnly)) reasons.push('exploration_unavailable');
    if (!reasons.length) reasons.push('no_candidates');
    waiting.push({ project: card.project, card: card.card, reasons: reasons.sort(compare) });
    assignments.push({ project: card.project, card: card.card, cardRevision: card.revision, candidate: null,
      eligible: assessment.entries.map(entry => entry.score), excluded: assessment.excluded, expectedMs: null,
      estimates: [], parallelGroup: null, reason: reasons.join(';'), expectedAdmissionCounter: state.admissions,
      exploration: false, claims: [] });
  }
  waiting.sort((a, b) => compare(a.project, b.project) || a.card - b.card);
  const chosen = assignments.filter(assignment => assignment.candidate !== null);
  const decision = DecisionSchema.parse({ schemaVersion: 1, id: 'pending', snapshotId: snapshot.id,
    snapshotHash: snapshot.hash, policyVersion: policy.version, plannerVersion: policy.plannerVersion,
    cardsHash: hashCards(cards), batchId, mode: 'shadow', createdAtMs: snapshot.asOfMs,
    assignments, waiting, expectedWallMs: chosen.length ? Math.max(...chosen.map(entry => entry.expectedMs)) : null,
    expectedSpend: sumSpend(chosen), feasible: waiting.length === 0,
    explanation: ['Shadow only; estimates simulate E, not B5 liability reservations.',
      `schedulingRevision:${snapshot.schedulingCounters.schedulingRevision}`] });
  return deepFreeze({ ...decision, id: `d-${hashDecision(decision).slice(7)}` });
}
