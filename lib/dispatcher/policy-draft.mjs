import { z } from 'zod';
import { createPolicy, verifyPolicy, LEGACY_RATE_INPUTS } from './policy.mjs';
import { verifySnapshot, createSnapshot, canonicalHash, canonicalJson } from './snapshot.mjs';
import { plan } from './planner.mjs';
import { classifyAttemptVerification } from './acceptance.mjs';
import { isInfraFailure } from '../fitness.mjs';
import { CREW_ADAPTER_VERSION } from './harness/contract.mjs';
import { calibrateQuotaRates } from './quota-calibration.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const difficulty = z.enum(['easy', 'medium', 'hard']);
const SampleSchema = z.object({ id: text, project: text, ts: integer, duration_ms: integer,
  card: integer.optional(), persona: text.optional(), agent: text.optional(), model: text.nullable().optional(),
  attempt: z.object({ id: text, provider: text, harness: text, model: text.nullable(),
    seat: text.optional(), effort: text.nullable().optional(), difficulty: text, infraFailure: z.boolean() }).passthrough().nullish(),
  usage: z.unknown().optional(), executionAttemptId: text.nullable().optional(),
  outcome: text.optional(), exit: z.number().int().nullable().optional(), effExit: z.number().int().nullable().optional(),
  emptyOutput: z.boolean().optional(), emptyTurn: z.boolean().optional(),
}).passthrough();
const UsageSchema = z.object({ input: integer, output: integer, cacheRead: integer.optional(),
  cacheWrite: integer.optional(), priceVersion: text.nullable().optional() }).passthrough();
export const PolicyDraftRequestSchema = z.strictObject({ project: text, version: text.optional() });
const key = row => JSON.stringify([row.provider, row.harness, row.model, row.difficulty, row.effort, row.seatId ?? null]);
const median = values => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.ceil(sorted[middle - 1] / 2 + sorted[middle] / 2);
};

function supportsModel(seat, model, snapshot, policy) {
  if (seat.model === model) return true;
  return model !== null && snapshot.models.some(entry => entry.invocation.status === 'ok'
    && entry.invocation.value?.seatId === seat.id && entry.invocation.value?.model === model
    && entry.invocation.observedAtMs !== null
    && entry.invocation.observedAtMs <= snapshot.asOfMs
    && snapshot.asOfMs - entry.invocation.observedAtMs <= policy.invocationTtlMs);
}

const increment = (counts, reason) => { counts[reason] = (counts[reason] || 0) + 1; };

function measurementExclusion(row) {
  if (row.attempt?.infraFailure || isInfraFailure(row.outcome)) return 'infrastructure';
  if (row.outcome === 'no-delivery') return 'no_delivery';
  if (row.emptyOutput) return 'empty_output';
  if (row.emptyTurn || row.outcome === 'empty') return 'empty_turn';
  if (['failed', 'errored', 'error', 'api-error', 'rejected'].includes(row.outcome)) return 'failed_or_errored';
  if (row.exit != null && row.exit !== 0 || row.effExit != null && row.effExit !== 0) return 'nonzero_exit';
  if (row.outcome !== 'completed') return 'outcome_not_completed';
  return null;
}

const SeatAttributionSchema = z.object({ project: text, persona: text.optional(),
  attempt: z.object({ seat: text.optional() }).passthrough().nullish() }).passthrough();

function collectSamples(turns, project, nowMs, bound, snapshot, policy, acceptances, cards) {
  const groups = new Map();
  const seen = new Set();
  const excluded = {};
  const tokenExcluded = {};
  const recovered = { withoutAttempt: 0, cardDifficulty: 0 };
  const seats = new Map(bound.map(seat => [seat.id, { seatId: seat.id, rowsRead: 0, qualifyingTurns: 0,
    durationSampleCount: 0, tokenSampleCount: 0, excluded: {}, tokenExcluded: {}, durationExcluded: {} }]));
  for (const input of turns) {
    const attribution = SeatAttributionSchema.safeParse(input);
    const source = attribution.success ? attribution.data : null;
    const seatSummary = source?.project === project
      ? seats.get(source.attempt?.seat ?? `${source.persona}:${project}`) : undefined;
    if (seatSummary) seatSummary.rowsRead++;
    const exclude = reason => {
      increment(excluded, reason);
      if (seatSummary) increment(seatSummary.excluded, reason);
    };
    const parsed = SampleSchema.safeParse(input);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      exclude(`invalid_${issue.path.join('_') || 'row'}_${issue.code}`);
      continue;
    }
    const row = parsed.data;
    if (row.project !== project) continue;
    if (seen.has(row.id)) { exclude('duplicate'); continue; }
    seen.add(row.id);
    if (row.ts > nowMs) { exclude('future'); continue; }
    const measurementReason = measurementExclusion(row);
    if (measurementReason) exclude(measurementReason);
    if (measurementReason === 'infrastructure') continue;
    const excludeMapping = reason => { if (!measurementReason) exclude(reason); };
    const card = cards.find(card => card.project === project && card.card === row.card);
    const recordedDifficulty = difficulty.safeParse(row.attempt?.difficulty);
    const cardDifficulty = difficulty.safeParse(card?.difficulty);
    if (!recordedDifficulty.success && !cardDifficulty.success) { excludeMapping('difficulty_unknown'); continue; }
    const seatId = row.attempt?.seat ?? (row.persona ? `${row.persona}:${project}` : null);
    const recordedModel = row.attempt?.model ?? row.model ?? null;
    const harness = row.attempt?.harness ?? row.agent;
    const seat = bound.find(entry => entry.id === seatId
      && (entry.harness === harness || entry.harness === 'crew' && entry.agent === harness)
      && (entry.model === null || supportsModel(entry, recordedModel, snapshot, policy)));
    if (!seat) { excludeMapping('no_bound_seat'); continue; }
    if (recordedModel === 'unknown' && seat.model !== null) { excludeMapping('unknownModel'); continue; }
    const account = snapshot.accounts.find(entry => entry.id === seat.accountId);
    const effort = row.attempt?.effort;
    const identity = { provider: account.provider, harness: seat.harness, model: seat.model === null ? null : recordedModel,
      difficulty: recordedDifficulty.success ? recordedDifficulty.data : cardDifficulty.data,
      effort: !effort || effort === 'unknown' ? 'default' : effort };
    if (seat.model === null || account.windows.some(window => window.unit === 'quotaMillionths')) identity.seatId = seat.id;
    if (!measurementReason && !row.attempt) recovered.withoutAttempt++;
    if (!measurementReason && !recordedDifficulty.success) recovered.cardDifficulty++;
    const groupKey = key(identity);
    if (!groups.has(groupKey)) groups.set(groupKey, { ...identity, rows: [], tokens: [], cacheReads: [],
      tokenExcluded: {}, durationExcluded: {}, seatIds: new Set(), durations: [], judged: 0, passes: 0, acceptances: new Set() });
    const group = groups.get(groupKey);
    group.seatIds.add(seat.id);
    if (!measurementReason) {
      group.rows.push(row);
      seatSummary.qualifyingTurns++;
      const usage = UsageSchema.safeParse(row.usage);
      const tokens = usage.success ? usage.data.input + usage.data.output : null;
      const tokenReason = row.usage == null ? 'no_structured_usage' : !usage.success ? 'invalid_structured_usage'
        : !Number.isSafeInteger(tokens) ? 'token_sum_overflow' : null;
      if (tokenReason) {
        increment(tokenExcluded, tokenReason);
        increment(group.tokenExcluded, tokenReason);
        increment(seatSummary.tokenExcluded, tokenReason);
      } else {
        group.tokens.push(tokens);
        seatSummary.tokenSampleCount++;
        if (usage.data.cacheRead !== undefined) group.cacheReads.push(usage.data.cacheRead);
      }
      if (row.duration_ms > 0) {
        group.durations.push(row.duration_ms);
        seatSummary.durationSampleCount++;
      } else {
        increment(group.durationExcluded, 'zero_duration');
        increment(seatSummary.durationExcluded, 'zero_duration');
      }
    }
    if (!row.attempt) continue;
    const acceptance = acceptances.find(record => record.attemptId === (row.executionAttemptId ?? row.attempt.id)
      && record.atMs <= nowMs);
    const verification = classifyAttemptVerification({ ...row.attempt, acceptance, executionAttemptId: row.executionAttemptId });
    if (['accepted', 'failed'].includes(verification.status) && !group.acceptances.has(verification.acceptance.id)) {
      group.acceptances.add(verification.acceptance.id);
      group.judged++;
      if (verification.status === 'accepted') group.passes++;
    }
  }
  return { groups, excluded, tokenExcluded, recovered, seats };
}

function ratesFor(group, policy) {
  const prior = policy.qualityPriors.filter(row => row.provider === group.provider && row.model === group.model
    && (row.harness === undefined || row.harness === group.harness) && row.difficulty === group.difficulty
    && (row.seatId === undefined || row.seatId === group.seatId))
    .sort((a, b) => b.rateAsOfMs - a.rateAsOfMs || canonicalJson(a).localeCompare(canonicalJson(b)))[0];
  if (prior) return { rates: prior.rates, priceVersion: prior.priceVersion,
    rateSource: `policy:${policy.version}:${prior.rateSource}`, rateAsOfMs: prior.rateAsOfMs };
  const seed = LEGACY_RATE_INPUTS.find(row => row.model === group.model);
  return seed ? { rates: seed.rates, priceVersion: null, rateSource: seed.rateSource, rateAsOfMs: seed.rateAsOfMs }
    : { rates: { usdMicrosPerMTok: null, quotaMillionthsPerMTok: null }, priceVersion: null,
      rateSource: 'unobserved: no active policy rate or legacy model rate', rateAsOfMs: 0 };
}

function measuredRatesFor(group, policy, bound, calibration) {
  const existing = ratesFor(group, policy);
  const seat = bound.find(row => row.id === group.seatId);
  const account = calibration.accounts.find(row => row.accountId === seat?.accountId);
  if (!account?.windows.length) return existing;
  return { ...existing, rates: { ...existing.rates, quotaMillionthsPerMTok: account.quotaMillionthsPerMTok },
    rateSource: account.rateSource ?? `unobserved:${account.reason}`, rateAsOfMs: account.rateAsOfMs ?? 0 };
}

function draftPlacement(policy, snapshot, roster, priors) {
  const hosts = new Map();
  for (const seat of roster) {
    const machine = snapshot.machines.find(row => row.id === seat.host);
    const bound = snapshot.seats.find(row => row.id === seat.seatId);
    const account = snapshot.accounts.find(row => row.id === bound.accountId);
    if (seat.harness !== 'crew' || !seat.adapterVersions.includes(CREW_ADAPTER_VERSION)
      || bound.busy || machine.health.status !== 'ok' || machine.health.observedAtMs === null
      || machine.health.observedAtMs > snapshot.asOfMs || snapshot.asOfMs - machine.health.observedAtMs > policy.machineTtlMs
      || !machine.credentialBindings.includes(account.id) || machine.maxSeats <= machine.activeSeats
      || !priors.some(prior => prior.provider === account.provider && prior.harness === seat.harness
        && prior.model === seat.model && (prior.seatId === undefined || prior.seatId === seat.seatId))) continue;
    hosts.set(seat.host, (hosts.get(seat.host) ?? 0) + 1);
  }
  const host = policy.placementByKind.default ?? [...hosts].sort((a, b) => b[1] - a[1]
    || a[0].localeCompare(b[0]))[0]?.[0] ?? null;
  return { host, excludedSeats: roster.filter(seat => seat.host !== host).map(seat => seat.seatId).sort() };
}

export function draftPolicy({ policy: inputPolicy, snapshot: inputSnapshot, turns, acceptances = [], cards, project, version, createdBy, nowMs,
  balanceHistory = [], seatHistory = [], calibrationTurns = turns }) {
  const policy = verifyPolicy(inputPolicy);
  const snapshot = verifySnapshot(inputSnapshot);
  if (snapshot.policyVersion !== policy.version) throw new Error('policy_stale');
  const bound = snapshot.seats.filter(seat => (seat.project === project || seat.project === undefined)
    && snapshot.accounts.some(account => account.id === seat.accountId && account.status === 'verified')
    && snapshot.machines.some(machine => machine.id === seat.machine));
  const roster = bound.map(seat => {
    const entry = { seatId: seat.id, harness: seat.harness, enabled: true, host: seat.machine, model: seat.model,
      adapterVersions: snapshot.machines.find(machine => machine.id === seat.machine).adapterVersions };
    if (seat.agent !== undefined) entry.agent = seat.agent;
    return entry;
  });
  const minimumSamples = policy.priorMinimumSamples ?? 5;
  const quotaCalibration = calibrateQuotaRates({ accounts: snapshot.accounts, balanceHistory, seatHistory,
    turns: calibrationTurns, nowMs, minimumIntervals: policy.quotaCalibrationMinimumIntervals ?? 5 });
  const { groups, excluded, tokenExcluded, recovered, seats } = collectSamples(turns, project, nowMs, bound, snapshot, policy, acceptances, cards ?? snapshot.readyQueue);
  const qualityPriors = [];
  const samples = [];
  for (const group of [...groups.values()].sort((a, b) => key(a).localeCompare(key(b)))) {
    const sampleCount = group.rows.length;
    const priceVersions = [...new Set(group.rows.map(row => { const usage = UsageSchema.safeParse(row.usage); return usage.success ? usage.data.priceVersion ?? null : null; }))]
      .sort((a, b) => String(a).localeCompare(String(b)));
    const sample = { provider: group.provider, harness: group.harness, model: group.model, difficulty: group.difficulty,
      effort: group.effort,
      sampleCount, tokenSampleCount: group.tokens.length, durationSampleCount: group.durations.length,
      seatIds: [...group.seatIds].sort(), durationExcluded: group.durationExcluded,
      tokenExcluded: group.tokenExcluded, cacheReadSampleCount: group.cacheReads.length,
      medianCacheReadTokens: group.cacheReads.length ? median(group.cacheReads) : null,
      judged: group.judged, passes: group.passes, priceVersions,
      recordedProviders: [...new Set(group.rows.map(row => row.attempt?.provider ?? null))].sort(),
      recordedHarnesses: [...new Set(group.rows.map(row => row.attempt?.harness ?? row.agent ?? null))].sort(),
      recordedModels: [...new Set(group.rows.map(row => row.attempt?.model ?? row.model ?? null))].sort(),
      medianTokens: group.tokens.length ? median(group.tokens) : null,
      medianDurationMs: group.durations.length ? median(group.durations) : null };
    if (group.seatId) sample.seatId = group.seatId;
    const reasons = [];
    if (group.durations.length < minimumSamples) reasons.push('insufficient_duration_samples');
    if (group.tokens.length < minimumSamples) reasons.push('insufficient_token_samples');
    const reason = reasons[0] ?? null;
    samples.push({ ...sample, reason, reasons, estimateStatus: reason ? 'no_estimate' : 'estimated' });
    if (reason) continue;
    const qualityPpm = Number((BigInt(group.passes) + 1n) * 1_000_000n / (BigInt(group.judged) + 2n));
    const rates = measuredRatesFor(group, policy, bound, quotaCalibration);
    const prior = { provider: group.provider, harness: group.harness,
      model: group.model, effort: group.effort, kind: '*', difficulty: group.difficulty,
      durationMs: sample.medianDurationMs, tokenEstimate: sample.medianTokens,
      capabilityScorePpm: qualityPpm, successPseudoCount: group.passes, failurePseudoCount: group.judged - group.passes,
      sampleCount, tokenSampleCount: group.tokens.length, durationSampleCount: group.durations.length,
      judged: group.judged, passes: group.passes, priceVersions,
      source: `turn-history:${project}:${canonicalHash(group.rows.map(row => row.id).sort())}; pooled across kind`,
      sourceDateMs: group.rows.reduce((latest, row) => Math.max(latest, row.ts), 0), ...rates };
    if (group.seatId) prior.seatId = group.seatId;
    qualityPriors.push(prior);
  }
  const seatSummaries = [...seats.values()].map(seat => {
    const results = samples.filter(sample => sample.seatIds.includes(seat.seatId)).map(sample => ({
      difficulty: sample.difficulty, effort: sample.effort, model: sample.model,
      durationSampleCount: sample.durationSampleCount, tokenSampleCount: sample.tokenSampleCount,
      medianDurationMs: sample.medianDurationMs, reasons: sample.reasons, estimateStatus: sample.estimateStatus,
      prior: qualityPriors.find(prior => key(prior) === key(sample)) ?? null,
    }));
    return { ...seat, results, reason: results.some(result => result.prior) ? null
      : !seat.rowsRead ? 'no_turns' : !seat.qualifyingTurns ? 'no_qualifying_turns' : 'insufficient_samples' };
  });
  const { hash: _hash, ...previous } = policy;
  const placement = draftPlacement(policy, snapshot, roster, qualityPriors);
  const draft = createPolicy({ ...previous, parentVersion: policy.version,
    priorMinimumSamples: minimumSamples,
    quotaCalibrationMinimumIntervals: quotaCalibration.minimumIntervals,
    placementByKind: placement.host ? { ...policy.placementByKind, default: placement.host } : policy.placementByKind,
    version: version || `${policy.version}-draft-${nowMs}`, createdAtMs: nowMs, createdBy,
    roster: [...policy.roster.filter(row => !snapshot.seats.some(seat => seat.id === row.seatId
      && (seat.project === project || seat.project === undefined))), ...roster],
    qualityPriors: [...policy.qualityPriors.filter(prior => !bound.some(seat => (prior.harness === undefined || prior.harness === seat.harness)
      && snapshot.accounts.find(account => account.id === seat.accountId)?.provider === prior.provider)), ...qualityPriors] });
  if (draft.version === policy.version) throw new Error('draft_version_must_change');
  const { id: _snapshotId, hash: _snapshotHash, ...snapshotFields } = snapshot;
  const previewSnapshot = createSnapshot({ ...snapshotFields, policyVersion: draft.version });
  const readyCards = snapshot.readyQueue.filter(card => card.project === project);
  const preview = plan({ snapshot: previewSnapshot, policy: draft, cards: readyCards });
  const planning = { sourceSnapshotId: snapshot.id, readyCards: readyCards.length,
    assignedCards: preview.assignments.filter(row => row.candidate).length,
    assignments: preview.assignments.map(row => ({ project: row.project, card: row.card,
      candidate: row.candidate, reason: row.reason, excluded: row.excluded })), waiting: preview.waiting };
  return { policy: draft, summary: { project, snapshotId: snapshot.id, parentVersion: policy.version,
    rosterEntries: roster.length, priorsDerived: qualityPriors.length, rowsRead: turns.length,
    verifiedAcceptancesRead: acceptances.length, excluded, tokenExcluded, recovered, samples,
    priorMinimumSamples: minimumSamples, seats: seatSummaries, quotaCalibration,
    placement, planning,
    machineCapacity: { maxSeatsByMachine: policy.machineLimits.maxSeatsByMachine ?? {},
      source: policy.machineLimits.maxSeatsSource ?? null },
    tokenBasis: 'non-cache input + output',
    seatsWithoutSamples: roster.filter(seat => !qualityPriors.some(prior => prior.harness === seat.harness && prior.model === seat.model
      && (prior.seatId === undefined || prior.seatId === seat.seatId)))
      .map(seat => seat.seatId),
    priorsWithUnknownRates: qualityPriors.filter(prior => Object.values(prior.rates).some(rate => rate === null)).length } };
}

export async function draftPolicyFromStore({ service, orgId, input, actor, requireRole, clock = Date.now }) {
  const request = PolicyDraftRequestSchema.parse(input);
  const loaded = await service.store.locked(orgId, async client => {
    await requireRole(client, orgId, actor, '*', ['owner'], true);
    const authority = await service.readAdvice(client, { orgId, request: { project: request.project } });
    const calibrationTurns = (await client.query('SELECT row FROM turns WHERE org_id=$1 ORDER BY ts,id',
      [orgId])).rows.map(row => row.row);
    const turns = calibrationTurns.filter(row => row.project === request.project);
    const history = (await client.query(`SELECT kind,row FROM dispatcher_evidence
      WHERE org_id=$1 AND kind IN ('account','seat') ORDER BY observed_at_ms,id,revision`, [orgId])).rows;
    const ids = [...new Set(turns.map(row => row.card).filter(id => Number.isSafeInteger(id) && id > 0))];
    const cards = (await client.query(`SELECT id AS card,project,difficulty FROM tasks
      WHERE org_id=$1 AND project=$2 AND id=ANY($3::bigint[])`, [orgId, request.project, ids])).rows
      .map(row => ({ ...row, card: Number(row.card) }));
    for (const card of authority.snapshot.readyQueue) if (!cards.some(row => row.card === card.card)) cards.push(card);
    const acceptances = (await client.query(`SELECT a.row FROM dispatcher_acceptances a
      JOIN dispatcher_verification_jobs j ON j.org_id=a.org_id AND j.id=a.job_id AND j.acceptance_id=a.id
      WHERE a.org_id=$1 AND j.project=$2 AND j.state IN ('passed','failed') ORDER BY (a.row->>'atMs')::bigint DESC,a.id`,
    [orgId, request.project])).rows.map(row => row.row);
    return { authority, turns, calibrationTurns, acceptances, cards, history, nowMs: clock() };
  });
  return draftPolicy({ ...loaded.authority, ...request, turns: loaded.turns, calibrationTurns: loaded.calibrationTurns,
    acceptances: loaded.acceptances, cards: loaded.cards,
    balanceHistory: loaded.history.filter(row => row.kind === 'account').map(row => row.row),
    seatHistory: loaded.history.filter(row => row.kind === 'seat').map(row => row.row),
    createdBy: actor.pubkey, nowMs: loaded.nowMs });
}
