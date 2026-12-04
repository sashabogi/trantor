import { z } from 'zod';
import { advise, loadWorld } from '../../bin/advise.mjs';
import { redactKeys } from '../redact.mjs';
import { canonicalHash, canonicalJson } from './snapshot.mjs';
import { plan } from './planner.mjs';
import { reject } from './admission.mjs';
import { executionRows, fenceExecution } from './executor.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DAY = 86400_000;
export const FIRST_WAVE_DRILLS = Array.from({ length: 25 }, (_, i) => `D${i + 1}`).filter(id => id !== 'D12');
export const RolloutApprovalSchema = z.strictObject({ cohortId: text, testedSha: z.string().regex(/^[a-f0-9]{40}$/),
  checks: z.strictObject({ crewMatrix: text, healthyCanaries: text, accountMappings: text, spendReconciliation: text }) });
const key = card => `${card.project}:${card.card}`;
const sanitize = value => JSON.parse(redactKeys(JSON.stringify(value, (name, item) =>
  /secret|password|api.?key|access.?token|authorization/i.test(name) ? '<redacted>' : item)));

export function captureShadow({ snapshot, policy, cards, packages, world }) {
  if (cards.some(card => policy.modeByProject[card.project] !== 'shadow')) reject('shadow_required');
  if (packages.length !== cards.length) reject('card_stale');
  const decision = plan({ snapshot, policy, cards });
  const legacy = advise({ packages }, world);
  const bindings = Object.fromEntries(Object.entries(world.roster).map(([executor, entry]) => {
    const seats = snapshot.seats.filter(seat => seat.harness === 'crew' && seat.id === entry.session);
    return [executor, seats.length === 1 ? { seatId: seats[0].id, harness: seats[0].harness, machine: seats[0].machine } : null];
  }));
  const mapping = { version: 1, bindings };
  const companion = sanitize({ snapshotId: snapshot.id, policyVersion: policy.version,
    input: { packages }, world, output: legacy, mapping: { ...mapping, hash: canonicalHash(mapping) } });
  const companionId = canonicalHash(companion);
  const comparisons = cards.map((card, index) => {
    const old = legacy.routing[index];
    const assignment = decision.assignments.find(a => key(a) === key(card));
    const candidate = assignment?.candidate || null;
    const binding = ['orchestrator', 'scrooge'].includes(old.executor) ? null : bindings[old.executor];
    const comparable = Boolean(binding);
    const differences = [];
    if (comparable) {
      for (const field of ['seatId', 'harness', 'machine']) if (binding[field] !== candidate?.[field]) differences.push(field);
      if (old.model != null && old.model !== candidate?.model) differences.push('model');
      const effort = z.string().safeParse(old.effort?.params?.reasoning_effort ?? old.effort);
      if (effort.success && effort.data !== candidate?.effort) differences.push('effort');
    }
    return { project: card.project, card: card.card, cardRevision: card.revision,
      stratum: { kind: card.kind, difficulty: card.difficulty, size: card.size, effectClass: card.effectClass,
        machine: policy.placementByKind[card.kind] || policy.placementByKind.default || null },
      category: !comparable ? 'not-comparable' : differences.length ? 'disagreement' : 'agreement', differences,
      legacy: { executor: old.executor, binding: binding || null, model: old.model || null,
        reason: old.reason, costUsd: old.est_cost_usd ?? null },
      planner: { candidate, reason: assignment?.reason || decision.waiting.find(a => key(a) === key(card))?.reasons.join(';'),
        expectedMs: assignment?.expectedMs ?? null, estimates: assignment?.estimates || [] } };
  });
  return sanitize({ snapshotId: snapshot.id, policyVersion: policy.version, asOfMs: snapshot.asOfMs,
    companionId, companion, decision, comparisons });
}

export function shadowSummary(ticks, ratings = [], throughMs = Infinity) {
  const first = new Map();
  for (const tick of [...ticks].sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id))) {
    if (tick.atMs > throughMs) continue;
    for (const row of tick.comparisons) if (!first.has(key(row))) first.set(key(row), { ...row, tickId: tick.id, atMs: tick.atMs });
  }
  const rows = [...first.values()].map(row => ({ ...row, rating: ratings.find(r => r.tickId === row.tickId && r.card === row.card && r.project === row.project)?.rating || null }));
  const disagreements = rows.filter(r => r.category === 'disagreement');
  const agreements = rows.filter(r => r.category === 'agreement').length;
  const notComparable = rows.filter(r => r.category === 'not-comparable').length;
  const unrated = disagreements.filter(r => r.rating == null).length;
  const atLeastAsGood = disagreements.filter(r => r.rating === 'at-least-as-good').length;
  const activeDays = new Set(rows.map(r => Math.floor(r.atMs / DAY))).size;
  const startedAtMs = rows.length ? Math.min(...rows.map(r => r.atMs)) : null;
  const weekComplete = startedAtMs != null && throughMs - startedAtMs >= 7 * DAY;
  return { rows, cards: rows.length, activeDays, startedAtMs, throughMs, weekComplete,
    agreements, disagreements: disagreements.length, notComparable, unrated, atLeastAsGood,
    agreementFraction: agreements + disagreements.length ? agreements / (agreements + disagreements.length) : null,
    ratedGoodFraction: disagreements.length ? atLeastAsGood / disagreements.length : 1,
    eligible: rows.length - notComparable >= 20 && activeDays >= 5 && weekComplete && unrated === 0
      && (!disagreements.length || atLeastAsGood / disagreements.length >= 0.8),
    exclusions: { notComparable, repeatedCards: ticks.reduce((n, tick) => n + tick.comparisons.length, 0) - rows.length } };
}

async function records(client, orgId, action) {
  return (await client.query("SELECT row FROM dispatcher_audit WHERE org_id=$1 AND row->>'action'=$2 ORDER BY at_ms,(row->>'sequence')::bigint NULLS FIRST,id", [orgId, action])).rows.map(r => r.row);
}
const safetyEpoch = rows => canonicalHash(rows.filter(r => r.result === 'fail').map(r => r.id).sort());

export async function validateRolloutApproval(client, orgId, approval) {
  const rollout = RolloutApprovalSchema.parse(approval.rollout);
  const cohorts = await records(client, orgId, 'rollout-frozen');
  const cohort = cohorts.find(c => c.id === rollout.cohortId);
  if (!cohort?.summary.eligible) reject('shadow_evidence_required', 403);
  const drills = await records(client, orgId, 'rollout-drill');
  for (const id of FIRST_WAVE_DRILLS) {
    const receipts = drills.filter(d => d.drill === id);
    const latest = receipts.at(-1);
    if (!latest || latest.result !== 'pass' || latest.testedSha !== rollout.testedSha
      || !approval.drills.some(d => d.id === id && d.evidenceRef === latest.evidenceRef)) reject('drill_evidence_required', 403);
  }
  return { safetyEpoch: safetyEpoch(drills), cohortId: cohort.id, testedSha: rollout.testedSha };
}

export function createRolloutOperations({ service, requireRole, clock, advisorWorld = loadWorld }) {
  const { store } = service;
  const owner = (client, orgId, actor) => requireRole(client, orgId, actor, '*', ['owner'], true);
  const audit = async (client, orgId, action, payload, actor) => {
    const sequence = Number((await client.query('SELECT count(*) AS n FROM dispatcher_audit WHERE org_id=$1', [orgId])).rows[0].n);
    const record = { action, ...payload, actor: actor.pubkey, atMs: clock(), sequence };
    record.id = canonicalHash(record);
    await store.audit(client, orgId, record);
    return record;
  };
  const summary = async (client, orgId, project) => shadowSummary(
    (await records(client, orgId, 'rollout-shadow')).filter(t => t.project === project),
    await records(client, orgId, 'rollout-rating'), clock());
  const stop = async (client, orgId, reason, actor) => {
    await client.query(`INSERT INTO dispatcher_control VALUES($1,'*',true,$2)
      ON CONFLICT(org_id,scope) DO UPDATE SET enabled=true,row=EXCLUDED.row`,
    [orgId, { project: null, enabled: true, reason, actor: actor.pubkey, atMs: clock() }]);
    const live = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1
      AND state NOT IN ('accepted','failed','cancelled','expired')`, [orgId])).rows;
    for (const { id } of live) await fenceExecution(client, orgId, await executionRows(client, orgId, id), reason, clock());
    return live.length;
  };
  return {
    async shadowTick(orgId, input, actor) {
      const request = z.strictObject({ project: text, snapshotId: text.optional() }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const authority = await service.readAdvice(client, { orgId, request });
        const cards = authority.snapshot.readyQueue.filter(c => c.project === request.project);
        const tasks = (await client.query('SELECT id,title FROM tasks WHERE org_id=$1 AND project=$2', [orgId, request.project])).rows;
        const packages = cards.map(card => {
          const task = tasks.find(t => Number(t.id) === card.card);
          if (!task) reject('card_stale');
          return { title: task.title, difficulty: card.difficulty, kind: card.kind };
        });
        const captured = captureShadow({ ...authority, cards, packages, world: await advisorWorld() });
        return audit(client, orgId, 'rollout-shadow', { project: request.project, ...captured }, actor);
      });
    },
    async rolloutReport(orgId, input, actor) {
      const { project } = z.strictObject({ project: text }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        return { schemaVersion: 1, shadow: await summary(client, orgId, project),
          drills: await records(client, orgId, 'rollout-drill'), deferred: ['D12'] };
      });
    },
    async rateShadow(orgId, input, actor) {
      const request = z.strictObject({ tickId: text, project: text, card: integer.min(1),
        rating: z.enum(['at-least-as-good', 'worse']), reason: text }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const row = (await summary(client, orgId, request.project)).rows.find(r => r.tickId === request.tickId && r.card === request.card);
        if (!row || row.category !== 'disagreement' || row.rating) reject('rating_conflict');
        return audit(client, orgId, 'rollout-rating', request, actor);
      });
    },
    async freezeRollout(orgId, input, actor) {
      const request = z.strictObject({ project: text }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        return audit(client, orgId, 'rollout-frozen', { project: request.project, summary: await summary(client, orgId, request.project) }, actor);
      });
    },
    async recordDrill(orgId, input, actor) {
      const request = z.strictObject({ drill: z.enum([...FIRST_WAVE_DRILLS, 'D12']), result: z.enum(['pass','fail','deferred']),
        testedSha: z.string().regex(/^[a-f0-9]{40}$/), evidenceRef: text, reason: text }).parse(input);
      if ((request.drill === 'D12') !== (request.result === 'deferred')) reject('drill_scope_invalid', 422);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const stopped = request.result === 'fail' ? await stop(client, orgId, `failed:${request.drill}`, actor) : 0;
        return audit(client, orgId, 'rollout-drill', { ...request, stopped, scope: 'first-wave-crew' }, actor);
      });
    },
    async rollbackPolicy(orgId, input, actor) {
      const request = z.strictObject({ expectedVersion: text, version: text, reason: text }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const current = (await client.query('SELECT policy_version FROM dispatcher_authority_state WHERE org_id=$1', [orgId])).rows[0];
        if (current?.policy_version !== request.expectedVersion) reject('policy_stale');
        const previous = (await records(client, orgId, 'policy-activated')).find(r => r.version === request.version);
        if (!previous) reject('rollback_policy_unknown');
        const stopped = await stop(client, orgId, request.reason, actor);
        await client.query('UPDATE dispatcher_authority_state SET revision=revision+1,policy_version=$2 WHERE org_id=$1', [orgId, request.version]);
        return audit(client, orgId, 'policy-rollback', { ...request, stopped }, actor);
      });
    },
    async checkApproval(client, orgId, approval, approvalId) {
      const validated = await validateRolloutApproval(client, orgId, approval);
      const approvals = await records(client, orgId, 'rollout-approved');
      const registered = approvals.filter(r => r.approvalId === approvalId).at(-1);
      if (!registered || registered.approvalHash !== canonicalHash(approval) || registered.safetyEpoch !== validated.safetyEpoch) reject('promotion_reapproval_required', 403);
      return validated;
    },
  };
}
