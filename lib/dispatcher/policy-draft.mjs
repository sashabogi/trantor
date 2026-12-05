import { z } from 'zod';
import { createPolicy, verifyPolicy, LEGACY_RATE_INPUTS } from './policy.mjs';
import { verifySnapshot, canonicalHash, canonicalJson } from './snapshot.mjs';
import { classifyAttemptVerification } from './acceptance.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const SampleSchema = z.object({ id: text, project: text, ts: integer,
  duration_ms: integer, tokens: integer.nullable(),
  attempt: z.object({ id: text, provider: text, harness: text, model: text.nullable(),
    difficulty: z.enum(['easy', 'medium', 'hard']), infraFailure: z.boolean() }).passthrough(),
  usage: z.object({ priceVersion: text.nullable().optional() }).passthrough().optional(),
  executionAttemptId: text.nullable().optional(),
}).passthrough();
export const PolicyDraftRequestSchema = z.strictObject({ project: text, version: text.optional() });
const key = row => JSON.stringify([row.provider, row.harness, row.model, row.difficulty]);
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

function collectSamples(turns, project, nowMs, bound, snapshot, policy, acceptances) {
  const groups = new Map();
  const seen = new Set();
  const excluded = { invalid: 0, duplicate: 0, future: 0, unknownModel: 0, infrastructure: 0 };
  for (const input of turns) {
    const parsed = SampleSchema.safeParse(input);
    if (!parsed.success) { excluded.invalid++; continue; }
    const row = parsed.data;
    if (row.project !== project) continue;
    if (seen.has(row.id)) { excluded.duplicate++; continue; }
    seen.add(row.id);
    if (row.ts > nowMs) { excluded.future++; continue; }
    if (row.attempt.model === 'unknown') { excluded.unknownModel++; continue; }
    if (row.attempt.infraFailure) { excluded.infrastructure++; continue; }
    const seat = bound.find(entry => entry.id === row.attempt.seat
      && (entry.harness === row.attempt.harness || entry.harness === 'crew' && entry.agent === row.attempt.harness)
      && supportsModel(entry, row.attempt.model, snapshot, policy));
    const account = seat && snapshot.accounts.find(entry => entry.id === seat.accountId);
    const identity = { provider: account?.provider ?? row.attempt.provider, harness: seat?.harness ?? row.attempt.harness,
      model: row.attempt.model, difficulty: row.attempt.difficulty };
    const groupKey = key(identity);
    if (!groups.has(groupKey)) groups.set(groupKey, { ...identity, rows: [], tokens: [], durations: [], judged: 0, passes: 0, acceptances: new Set() });
    const group = groups.get(groupKey);
    group.rows.push(row);
    if (row.tokens !== null) group.tokens.push(row.tokens);
    if (row.duration_ms > 0) group.durations.push(row.duration_ms);
    const acceptance = acceptances.find(record => record.attemptId === (row.executionAttemptId ?? row.attempt.id)
      && record.atMs <= nowMs);
    const verification = classifyAttemptVerification({ ...row.attempt, acceptance, executionAttemptId: row.executionAttemptId });
    if (['accepted', 'failed'].includes(verification.status) && !group.acceptances.has(verification.acceptance.id)) {
      group.acceptances.add(verification.acceptance.id);
      group.judged++;
      if (verification.status === 'accepted') group.passes++;
    }
  }
  return { groups, excluded };
}

function ratesFor(group, policy) {
  const prior = policy.qualityPriors.filter(row => row.provider === group.provider && row.model === group.model
    && (row.harness === undefined || row.harness === group.harness) && row.difficulty === group.difficulty)
    .sort((a, b) => b.rateAsOfMs - a.rateAsOfMs || canonicalJson(a).localeCompare(canonicalJson(b)))[0];
  if (prior) return { rates: prior.rates, priceVersion: prior.priceVersion,
    rateSource: `policy:${policy.version}:${prior.rateSource}`, rateAsOfMs: prior.rateAsOfMs };
  const seed = LEGACY_RATE_INPUTS.find(row => row.model === group.model);
  return seed ? { rates: seed.rates, priceVersion: null, rateSource: seed.rateSource, rateAsOfMs: seed.rateAsOfMs }
    : { rates: { usdMicrosPerMTok: null, quotaMillionthsPerMTok: null }, priceVersion: null,
      rateSource: 'unobserved: no active policy rate or legacy model rate', rateAsOfMs: 0 };
}

export function draftPolicy({ policy: inputPolicy, snapshot: inputSnapshot, turns, acceptances = [], project, version, createdBy, nowMs }) {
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
  const { groups, excluded } = collectSamples(turns, project, nowMs, bound, snapshot, policy, acceptances);
  const qualityPriors = [];
  const samples = [];
  for (const group of [...groups.values()].sort((a, b) => key(a).localeCompare(key(b)))) {
    const sampleCount = group.rows.length;
    const priceVersions = [...new Set(group.rows.map(row => row.usage?.priceVersion ?? null))]
      .sort((a, b) => String(a).localeCompare(String(b)));
    const sample = { provider: group.provider, harness: group.harness, model: group.model, difficulty: group.difficulty,
      sampleCount, tokenSampleCount: group.tokens.length, durationSampleCount: group.durations.length,
      judged: group.judged, passes: group.passes, priceVersions,
      recordedProviders: [...new Set(group.rows.map(row => row.attempt.provider))].sort(),
      recordedHarnesses: [...new Set(group.rows.map(row => row.attempt.harness))].sort(),
      medianTokens: group.tokens.length ? median(group.tokens) : null,
      medianDurationMs: group.durations.length ? median(group.durations) : null };
    const matchingSeats = bound.filter(seat => seat.harness === group.harness && supportsModel(seat, group.model, snapshot, policy)
      && snapshot.accounts.find(account => account.id === seat.accountId)?.provider === group.provider);
    const efforts = [...new Set(snapshot.models.filter(model => model.provider === group.provider && model.model === group.model
      && matchingSeats.some(seat => model.accountId === null || model.accountId === seat.accountId))
      .flatMap(model => model.efforts))].sort();
    const reason = !group.tokens.length || !group.durations.length ? 'no_measurements'
      : !matchingSeats.length ? 'no_bound_seat' : !efforts.length ? 'no_effort_evidence' : null;
    samples.push({ ...sample, reason });
    if (reason) continue;
    const qualityPpm = Number((BigInt(group.passes) + 1n) * 1_000_000n / (BigInt(group.judged) + 2n));
    const rates = ratesFor(group, policy);
    for (const effort of efforts) qualityPriors.push({ provider: group.provider, harness: group.harness,
      model: group.model, effort, kind: '*', difficulty: group.difficulty,
      durationMs: sample.medianDurationMs, tokenEstimate: sample.medianTokens,
      capabilityScorePpm: qualityPpm, successPseudoCount: group.passes, failurePseudoCount: group.judged - group.passes,
      sampleCount, tokenSampleCount: group.tokens.length, durationSampleCount: group.durations.length,
      judged: group.judged, passes: group.passes, priceVersions,
      source: `turn-history:${project}:${canonicalHash(group.rows.map(row => row.id).sort())}; pooled across effort and kind`,
      sourceDateMs: group.rows.reduce((latest, row) => Math.max(latest, row.ts), 0), ...rates });
  }
  const { hash: _hash, ...previous } = policy;
  const draft = createPolicy({ ...previous, parentVersion: policy.version,
    version: version || `${policy.version}-draft-${nowMs}`, createdAtMs: nowMs, createdBy,
    roster: [...policy.roster.filter(row => !snapshot.seats.some(seat => seat.id === row.seatId
      && (seat.project === project || seat.project === undefined))), ...roster],
    qualityPriors: [...policy.qualityPriors.filter(prior => !bound.some(seat => (prior.harness === undefined || prior.harness === seat.harness)
      && snapshot.accounts.find(account => account.id === seat.accountId)?.provider === prior.provider)), ...qualityPriors] });
  if (draft.version === policy.version) throw new Error('draft_version_must_change');
  return { policy: draft, summary: { project, snapshotId: snapshot.id, parentVersion: policy.version,
    rosterEntries: roster.length, priorsDerived: qualityPriors.length, rowsRead: turns.length,
    verifiedAcceptancesRead: acceptances.length, excluded, samples,
    seatsWithoutSamples: roster.filter(seat => !qualityPriors.some(prior => prior.harness === seat.harness && prior.model === seat.model))
      .map(seat => seat.seatId),
    priorsWithUnknownRates: qualityPriors.filter(prior => Object.values(prior.rates).some(rate => rate === null)).length } };
}

export async function draftPolicyFromStore({ service, orgId, input, actor, requireRole, clock = Date.now }) {
  const request = PolicyDraftRequestSchema.parse(input);
  return service.store.locked(orgId, async client => {
    await requireRole(client, orgId, actor, '*', ['owner'], true);
    const authority = await service.readAdvice(client, { orgId, request: { project: request.project } });
    const turns = (await client.query("SELECT row FROM turns WHERE org_id=$1 AND row->>'project'=$2 ORDER BY ts,id",
      [orgId, request.project])).rows.map(row => row.row);
    const acceptances = (await client.query(`SELECT a.row FROM dispatcher_acceptances a
      JOIN dispatcher_verification_jobs j ON j.org_id=a.org_id AND j.id=a.job_id AND j.acceptance_id=a.id
      WHERE a.org_id=$1 AND j.project=$2 AND j.state IN ('passed','failed') ORDER BY (a.row->>'atMs')::bigint DESC,a.id`,
    [orgId, request.project])).rows.map(row => row.row);
    return draftPolicy({ ...authority, ...request, turns, acceptances, createdBy: actor.pubkey, nowMs: clock() });
  });
}
