import { z } from 'zod';
import { advise, loadWorld } from '../../bin/advise.mjs';
import { redactKeys } from '../redact.mjs';
import { loadSeatRecord } from '../seat-record.mjs';
import { ingestEvent, newRegister, resolveUsage } from './spend.mjs';
import { canonicalHash, canonicalJson } from './snapshot.mjs';
import { plan } from './planner.mjs';
import { reject } from './admission.mjs';
import { executionRows, fenceExecution, KillSchema } from './executor.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const DAY = 86400_000;
export const SHADOW_INTERVAL_MS = 30 * 60_000;
export const ShadowGrantSchema = z.strictObject({ grantId: text, projects: z.array(text).min(1).max(1000),
  expiresAtMs: integer.nullable().optional(), revoked: z.boolean() });
export const FIRST_WAVE_DRILLS = Array.from({ length: 25 }, (_, i) => `D${i + 1}`).filter(id => id !== 'D12');
export const RolloutApprovalSchema = z.strictObject({ cohortId: text, testedSha: z.string().regex(/^[a-f0-9]{40}$/),
  baselineId: text, checks: z.strictObject({ crewMatrix: text, healthyCanaries: text, accountMappings: text, spendReconciliation: text }) });
export function rolloutPolicyHash(policy) {
  const { hash: _hash, version: _version, parentVersion: _parent, createdAtMs: _at, createdBy: _by, modeByProject: _modes, ...rules } = policy;
  return canonicalHash(rules);
}
const key = card => `${card.project}:${card.card}`;
const sanitize = value => JSON.parse(redactKeys(JSON.stringify(value, (name, item) =>
  /secret|password|api.?key|(?:access|refresh).?token|authorization|^token$/i.test(name) ? '<redacted>' : item)));

export function captureShadow({ snapshot, policy, cards, packages, world, project = cards[0]?.project }) {
  if (cards.some(card => policy.modeByProject[card.project] !== 'shadow')) reject('shadow_required');
  if (packages.length !== cards.length) reject('card_stale');
  const decision = plan({ snapshot, policy, cards });
  const legacy = advise({ packages }, world);
  const bindings = Object.fromEntries(Object.entries(world.roster).map(([executor, entry]) => {
    const scoped = snapshot.seats.filter(seat => seat.harness === 'crew'
      && (seat.project === undefined || seat.project === project));
    const exact = scoped.filter(seat => seat.id === entry.session || seat.id === `${entry.session}:${project}`);
    const matching = scoped.filter(seat => policy.roster.some(row => row.enabled
      && row.seatId === seat.id && row.host === seat.machine && row.harness === seat.harness)
      && [entry.cli, executor].includes(seat.agent)
      && snapshot.accounts.some(account => account.id === seat.accountId && account.status === 'verified'
        && account.provider === entry.provider));
    const seats = matching.length ? matching : exact;
    const identities = seats.map(seat => ({ seatId: seat.id, harness: seat.harness, machine: seat.machine }));
    return [executor, identities.length === 1 ? { ...identities[0], matchBy: 'seat' }
      : identities.length > 1 ? { matchBy: 'cli', agent: executor, seats: identities } : null];
  }));
  const mapping = { version: 2, bindings };
  const policyFingerprint = rolloutPolicyHash(policy);
  const companion = sanitize({ snapshotId: snapshot.id, policyVersion: policy.version,
    input: { packages }, world, output: legacy, mapping: { ...mapping, hash: canonicalHash(mapping) } });
  const companionId = canonicalHash(companion);
  const comparisons = cards.map((card, index) => {
    const old = legacy.routing[index];
    const assignment = decision.assignments.find(a => key(a) === key(card));
    const candidate = assignment?.candidate || null;
    const binding = ['orchestrator', 'scrooge', 'sub-agent'].includes(old.executor) ? null : bindings[old.executor];
    const comparable = Boolean(binding);
    const costByAccount = new Map();
    for (const charge of assignment?.estimates || []) if (charge.unit === 'usdMicros') {
      costByAccount.set(charge.accountId, Math.max(costByAccount.get(charge.accountId) || 0, charge.estimate));
    }
    const plannerUsd = costByAccount.size ? [...costByAccount.values()].reduce((a, b) => a + b, 0) / 1_000_000 : null;
    const differences = [];
    if (comparable) {
      if (binding.matchBy === 'cli') {
        if (!binding.seats.some(seat => ['seatId', 'harness', 'machine'].every(field => seat[field] === candidate?.[field]))) differences.push('cli');
      } else {
        for (const field of ['seatId', 'harness', 'machine']) if (binding[field] !== candidate?.[field]) differences.push(field);
      }
      if (old.model != null && old.model !== candidate?.model) differences.push('model');
      const effort = z.string().safeParse(old.effort?.params?.reasoning_effort ?? old.effort);
      if (effort.success && effort.data !== candidate?.effort) differences.push('effort');
    }
    return { project: card.project, card: card.card, cardRevision: card.revision,
      stratum: { kind: card.kind, difficulty: card.difficulty, size: card.size, effectClass: card.effectClass,
        machine: policy.placementByKind[card.kind] || policy.placementByKind.default || null },
      estimateComparison: { costDeltaUsd: old.est_cost_usd != null && plannerUsd != null ? plannerUsd - old.est_cost_usd : null,
        legacyUsd: old.est_cost_usd ?? null, plannerUsd, timeDeltaMs: null },
      category: !comparable ? 'not-comparable' : differences.length ? 'disagreement' : 'agreement', differences,
      legacy: { executor: old.executor, binding: binding || null, model: old.model || null,
        reason: old.reason, costUsd: old.est_cost_usd ?? null },
      planner: { candidate, reason: assignment?.reason || decision.waiting.find(a => key(a) === key(card))?.reasons.join(';'),
        expectedMs: assignment?.expectedMs ?? null, estimates: assignment?.estimates || [] } };
  });
  return sanitize({ snapshotId: snapshot.id, policyVersion: policy.version, asOfMs: snapshot.asOfMs,
    companionId, companion, policyFingerprint, decision, comparisons });
}

export function shadowSummary(ticks, ratings = [], throughMs = Infinity) {
  const first = new Map();
  const observed = ticks.filter(tick => tick.atMs <= throughMs).sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
  for (const tick of observed) {
    for (const row of tick.comparisons) {
      const previous = first.get(key(row));
      if (!previous || previous.category === 'not-comparable' && row.category !== 'not-comparable') {
        first.set(key(row), { ...row, tickId: tick.id, atMs: tick.atMs });
      }
    }
  }
  const rows = [...first.values()].map(row => ({ ...row, rating: ratings.find(r => r.tickId === row.tickId && r.card === row.card && r.project === row.project)?.rating || null }));
  const disagreements = rows.filter(r => r.category === 'disagreement');
  const agreements = rows.filter(r => r.category === 'agreement').length;
  const notComparable = rows.filter(r => r.category === 'not-comparable').length;
  const unrated = disagreements.filter(r => r.rating == null).length;
  const fingerprints = [...new Set(observed.map(t => t.policyFingerprint))];
  const atLeastAsGood = disagreements.filter(r => r.rating === 'at-least-as-good').length;
  const activeDays = new Set(rows.map(r => Math.floor(r.atMs / DAY))).size;
  const eligibleRows = rows.filter(r => r.category !== 'not-comparable');
  const comparableActiveDays = new Set(eligibleRows.map(r => Math.floor(r.atMs / DAY))).size;
  const startedAtMs = eligibleRows.length ? Math.min(...eligibleRows.map(r => r.atMs)) : null;
  const weekComplete = startedAtMs != null && throughMs - startedAtMs >= 7 * DAY;
  return { rows, tickCount: observed.length, latestTickAtMs: observed.at(-1)?.atMs ?? null,
    policyFingerprint: fingerprints.length === 1 ? fingerprints[0] : null, cards: rows.length, activeDays, comparableActiveDays, startedAtMs, throughMs, weekComplete,
    agreements, disagreements: disagreements.length, notComparable, unrated, atLeastAsGood,
    agreementFraction: agreements + disagreements.length ? agreements / (agreements + disagreements.length) : null,
    ratedGoodFraction: disagreements.length ? atLeastAsGood / disagreements.length : 1,
    eligible: rows.length - notComparable >= 20 && comparableActiveDays >= 5 && weekComplete && unrated === 0
      && (!disagreements.length || atLeastAsGood / disagreements.length >= 0.8),
    exclusions: { notComparable, repeatedCards: observed.reduce((n, tick) => n + tick.comparisons.length, 0) - rows.length } };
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
  const baseline = (await records(client, orgId, 'rollout-baseline')).find(b => b.id === rollout.baselineId);
  if (!baseline || baseline.project !== cohort.project || baseline.throughMs - baseline.fromMs < 7 * DAY) reject('baseline_required', 403);
  const drills = await records(client, orgId, 'rollout-drill');
  for (const id of FIRST_WAVE_DRILLS) {
    const receipts = drills.filter(d => d.drill === id);
    const latest = receipts.at(-1);
    const failure = receipts.filter(r => r.result === 'fail').at(-1);
    if (failure && failure.testedSha === latest?.testedSha) reject('drill_new_artifact_required', 403);
    if (!latest || latest.result !== 'pass' || latest.testedSha !== rollout.testedSha
      || !approval.drills.some(d => d.id === id && d.evidenceRef === latest.evidenceRef)) reject('drill_evidence_required', 403);
  }
  return { safetyEpoch: safetyEpoch(drills), cohortId: cohort.id, testedSha: rollout.testedSha };
}

async function currentAdvisorWorld(project) {
  const world = loadWorld();
  world.record = await loadSeatRecord({ project });
  return world;
}

export function createRolloutOperations({ service, requireRole, clock, advisorWorld = currentAdvisorWorld }) {
  const { store } = service;
  const owner = (client, orgId, actor) => requireRole(client, orgId, actor, '*', ['owner'], true);
  const audit = async (client, orgId, action, payload, actor) => {
    const sequence = Number((await client.query(
      'UPDATE dispatcher_locks SET audit_sequence=audit_sequence+1 WHERE org_id=$1 RETURNING audit_sequence',
      [orgId])).rows[0].audit_sequence);
    const record = sanitize({ action, ...payload, actor: actor.pubkey, atMs: clock(), sequence });
    record.id = canonicalHash(record);
    await store.audit(client, orgId, record);
    return record;
  };
  const summary = async (client, orgId, project, policyVersion) => shadowSummary(
    (await records(client, orgId, 'rollout-shadow')).filter(t => t.project === project && (!policyVersion || t.policyVersion === policyVersion)),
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
  const capture = async (client, orgId, request, actor, provenance = {}) => {
    const authority = await service.readAdvice(client, { orgId, request });
    if (authority.policy.modeByProject[request.project] !== 'shadow') reject('shadow_required');
    const cards = authority.snapshot.readyQueue.filter(c => c.project === request.project);
    const tasks = (await client.query('SELECT id,title FROM tasks WHERE org_id=$1 AND project=$2', [orgId, request.project])).rows;
    const packages = cards.map(card => {
      const task = tasks.find(t => Number(t.id) === card.card);
      if (!task) reject('card_stale');
      return { title: task.title, difficulty: card.difficulty, kind: card.kind };
    });
    const captured = captureShadow({ ...authority, cards, packages, world: await advisorWorld(request.project), project: request.project });
    return audit(client, orgId, 'rollout-shadow', { project: request.project, ...captured, ...provenance }, actor);
  };
  return {
    async registerShadowGrant(orgId, input, actor) {
      const grant = ShadowGrantSchema.parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        await client.query(`INSERT INTO dispatcher_shadow_grants VALUES($1,$2,$3,$4)
          ON CONFLICT(org_id,grant_id) DO UPDATE SET approved_by=EXCLUDED.approved_by,row=EXCLUDED.row`,
        [orgId, grant.grantId, actor.pubkey, grant]);
        await audit(client, orgId, 'shadow-grant-registered', { ...grant, approvedBy: actor.pubkey }, actor);
        return grant;
      });
    },
    async shadowProjects(orgId) {
      const policy = (await store.pool.query(`SELECT p.row FROM dispatcher_authority_state a
        JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id=$1`, [orgId])).rows[0]?.row;
      return Object.entries(policy?.modeByProject || {}).filter(([, mode]) => mode === 'shadow')
        .map(([project]) => ({ project, policyVersion: policy.version }));
    },
    async scheduledShadowTick(orgId, project) {
      return store.locked(orgId, async client => {
        const policy = (await client.query(`SELECT p.row FROM dispatcher_authority_state a
          JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id=$1`, [orgId])).rows[0]?.row;
        if (policy?.modeByProject[project] !== 'shadow') return { skipped: 'shadow_required' };
        const grants = (await client.query('SELECT * FROM dispatcher_shadow_grants WHERE org_id=$1 ORDER BY grant_id', [orgId])).rows;
        let reason = grants.length ? 'shadow_grant_wrong_project' : 'shadow_grant_missing';
        let selected;
        for (const grant of grants.filter(g => g.row.projects.includes(project))) {
          if (grant.row.revoked) { reason = 'shadow_grant_revoked'; continue; }
          if (grant.row.expiresAtMs != null && grant.row.expiresAtMs <= clock()) { reason = 'shadow_grant_expired'; continue; }
          try { await owner(client, orgId, { pubkey: grant.approved_by }); }
          catch (error) {
            if (error.code !== 'permission_denied') throw error;
            reason = 'shadow_grant_owner_revoked';
            continue;
          }
          selected = grant;
          break;
        }
        if (!selected) return { skipped: reason };
        const last = (await client.query(`SELECT at_ms FROM dispatcher_audit WHERE org_id=$1
          AND row->>'action'='rollout-shadow' AND row->>'project'=$2 ORDER BY at_ms DESC LIMIT 1`, [orgId, project])).rows[0];
        const intervalMs = policy.shadowIntervalMs ?? SHADOW_INTERVAL_MS;
        const nextAtMs = last ? Number(last.at_ms) + intervalMs : clock();
        if (nextAtMs > clock()) return { nextAtMs };
        const tick = await capture(client, orgId, { project }, { pubkey: selected.approved_by },
          { approvedBy: selected.approved_by, grantId: selected.grant_id });
        return { tickId: tick.id, nextAtMs: tick.atMs + intervalMs };
      });
    },
    async shadowTick(orgId, input, actor) {
      const request = z.strictObject({ project: text, snapshotId: text.optional() }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        return capture(client, orgId, request, actor);
      });
    },
    async rolloutReport(orgId, input, actor) {
      const { project, policyVersion } = z.strictObject({ project: text, policyVersion: text.optional() }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const baseline = (await records(client, orgId, 'rollout-baseline')).filter(b => b.project === project).at(-1);
        const latestShadow = (await records(client, orgId, 'rollout-shadow')).filter(r => r.project === project).at(-1);
        const lastSnapshot = latestShadow ? (await client.query('SELECT row FROM dispatcher_snapshots WHERE org_id=$1 AND id=$2', [orgId, latestShadow.snapshotId])).rows[0]?.row : null;
        const trial = await storedCohort(client, orgId, project, { fromMs: baseline?.throughMs ?? 0, throughMs: clock() });
        return { schemaVersion: 1, shadow: await summary(client, orgId, project, policyVersion),
          baseline: baseline || null, trial, cohortComparison: compareCohorts(baseline?.cohort, trial),
          operationalMetrics: { status: 'not-established', activeSeatsVsFeasible: lastSnapshot ? { asOfMs: lastSnapshot.asOfMs,
              activeSeats: lastSnapshot.machines.reduce((n, m) => n + m.activeSeats, 0),
              feasiblePlanned: latestShadow.decision.assignments.filter(a => a.candidate).length } : null, canaryLatencyMs: null,
            eligibleWindowUse: null, oversubscribedAdmissions: null, permissionBreaches: null },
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
      const request = z.strictObject({ project: text, policyVersion: text.optional() }).parse(input);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        return audit(client, orgId, 'rollout-frozen', { project: request.project, summary: await summary(client, orgId, request.project, request.policyVersion) }, actor);
      });
    },
    async freezeBaseline(orgId, input, actor) {
      const request = z.strictObject({ project: text, fromMs: integer, throughMs: integer }).parse(input);
      if (request.throughMs > clock() || request.throughMs - request.fromMs < 7 * DAY) reject('baseline_period_invalid', 422);
      return store.locked(orgId, async client => {
        await owner(client, orgId, actor);
        const promoted = (await client.query(`SELECT p.row FROM dispatcher_policies p JOIN dispatcher_audit a
          ON a.org_id=p.org_id AND a.row->>'version'=p.version
          WHERE p.org_id=$1 AND a.row->>'action'='policy-activated'`, [orgId])).rows;
        if (promoted.some(p => p.row.modeByProject[request.project] === 'admit')) reject('baseline_already_promoted');
        const cohort = await storedCohort(client, orgId, request.project, request);
        return audit(client, orgId, 'rollout-baseline', { ...request, cohort }, actor);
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
    async clearControl(orgId, input, actor) {
      const control = KillSchema.parse(input);
      if (control.enabled) reject('schema_invalid', 422);
      return store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, control.project || '*', ['owner'], control.project == null);
        const policy = (await client.query(`SELECT p.row FROM dispatcher_policies p JOIN dispatcher_authority_state s
          ON s.org_id=p.org_id AND s.policy_version=p.version WHERE p.org_id=$1`, [orgId])).rows[0]?.row;
        if (policy && Object.entries(policy.modeByProject).some(([project, mode]) => mode === 'admit' && (control.project == null || project === control.project))) {
          const activated = (await records(client, orgId, 'policy-activated')).filter(r => r.version === policy.version).at(-1);
          if (!activated) reject('promotion_reapproval_required', 403);
          const approval = await service.evidence(client, orgId, 'promotion', activated.approvalId);
          await service.checkApproval(client, orgId, approval, activated.approvalId);
          if (approval.policyHash !== policy.hash) reject('promotion_unapproved', 403);
        }
        await client.query(`INSERT INTO dispatcher_control VALUES($1,$2,false,$3)
          ON CONFLICT(org_id,scope) DO UPDATE SET enabled=false,row=EXCLUDED.row`,
        [orgId, control.project || '*', { ...control, actor: actor.pubkey, atMs: clock() }]);
        await audit(client, orgId, 'kill-control', control, actor);
        return { enabled: false, stopped: 0 };
      });
    },
    async checkApproval(client, orgId, approval, approvalId) {
      const epoch = safetyEpoch(await records(client, orgId, 'rollout-drill'));
      const approvals = await records(client, orgId, 'rollout-approved');
      const registered = approvals.find(r => r.approvalId === approvalId && r.approvalHash === canonicalHash(approval) && r.safetyEpoch === epoch);
      if (!registered) reject('promotion_reapproval_required', 403);
      return validateRolloutApproval(client, orgId, approval);
    },
  };
}

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
function cost(attempt) {
  if (!attempt.usage.length) return null;
  const usage = resolveUsage(attempt.usage.reduce((register, event) => ingestEvent(register, event).register, newRegister()));
  let amount = 0;
  for (const request of Object.values(usage.requests)) {
    const dollars = Object.values(request.windows).filter(w => w.unit === 'usdMicros');
    if (!dollars.length || dollars.some(w => w.unbounded || w.unknown || w.resolved == null)) return null;
    amount += Math.max(...dollars.map(w => w.resolved));
  }
  return amount;
}
export function acceptedCohort(rows, { fromMs, throughMs }) {
  const grouped = new Map();
  for (const { attempt, card, policy } of rows) {
    if (attempt.createdAtMs > throughMs) continue;
    const id = key(attempt);
    const previous = grouped.get(id) || { project: attempt.project, card: attempt.card, readyAtMs: null,
      acceptedAtMs: null, attempts: 0, failures: 0, cancelled: 0, bounces: 0, costMicros: 0, unknownCost: false,
      stratum: card ? { kind: card.kind, difficulty: card.difficulty, size: card.size, effectClass: card.effectClass,
        machine: policy.placementByKind[card.kind] || policy.placementByKind.default || null } : null };
    if (card?.readySinceMs != null) previous.readyAtMs = Math.min(previous.readyAtMs ?? Infinity, card.readySinceMs);
    previous.attempts++;
    if (attempt.endedAtMs != null && attempt.endedAtMs <= throughMs && (attempt.state === 'failed' || attempt.acceptance?.result === 'fail')) previous.failures++;
    if (attempt.state === 'cancelled' && attempt.endedAtMs != null && attempt.endedAtMs <= throughMs) previous.cancelled++;
    if (attempt.acceptance?.result === 'fail' && attempt.acceptance.atMs <= throughMs) previous.bounces++;
    const amount = cost({ ...attempt, usage: attempt.usage.filter(e => e.receivedAtMs <= throughMs) });
    if (amount == null) previous.unknownCost = true;
    else previous.costMicros += amount;
    if (attempt.state === 'accepted' && attempt.acceptance?.result === 'pass' && attempt.acceptance.atMs <= throughMs) {
      previous.acceptedAtMs = Math.min(previous.acceptedAtMs ?? Infinity, attempt.acceptance.atMs);
    }
    grouped.set(id, previous);
  }
  const cards = [...grouped.values()].filter(c => c.readyAtMs != null && c.readyAtMs >= fromMs && c.readyAtMs < throughMs)
    .map(c => ({ ...c, costMicros: c.unknownCost ? null : c.costMicros,
      cycleMs: c.acceptedAtMs == null ? null : c.acceptedAtMs - c.readyAtMs }));
  const groups = new Map();
  for (const card of cards) {
    const stratumKey = canonicalJson(card.stratum);
    const group = groups.get(stratumKey) || [];
    group.push(card);
    groups.set(stratumKey, group);
  }
  return { fromMs, throughMs, cards, admittedCards: cards.length,
    pendingCards: cards.filter(c => c.acceptedAtMs == null).length,
    unknownReadyCards: [...grouped.values()].filter(c => c.readyAtMs == null).length,
    strata: [...groups].map(([id, entries]) => {
      const accepted = entries.filter(c => c.acceptedAtMs != null);
      const attempts = entries.reduce((n, c) => n + c.attempts, 0);
      return { id, stratum: entries[0].stratum, admitted: entries.length, accepted: accepted.length,
        pending: entries.length - accepted.length, attempts,
        failures: entries.reduce((n, c) => n + c.failures, 0), cancelled: entries.reduce((n, c) => n + c.cancelled, 0),
        bounces: entries.reduce((n, c) => n + c.bounces, 0),
        medianCycleMs: median(accepted.map(c => c.cycleMs)),
        costPerAcceptedMicros: accepted.length && entries.every(c => c.costMicros != null)
          ? entries.reduce((n, c) => n + c.costMicros, 0) / accepted.length : null,
        batchWallMs: accepted.length === entries.length ? Math.max(...accepted.map(c => c.acceptedAtMs)) - Math.min(...entries.map(c => c.readyAtMs)) : null };
    }) };
}
export function compareCohorts(baseline, trial) {
  return trial.strata.map(group => {
    const previous = baseline?.strata.find(b => b.id === group.id);
    const established = previous && group.stratum != null && previous.accepted >= 20 && group.accepted >= 20
      && previous.medianCycleMs > 0 && group.medianCycleMs != null
      && previous.costPerAcceptedMicros != null && group.costPerAcceptedMicros != null;
    return { stratum: group.stratum, baseline: previous || null, trial: group,
      matchedAccepted: previous ? Math.min(previous.accepted, group.accepted) : 0,
      status: established ? 'measured' : 'not-established',
      cycleTargetMet: established ? group.medianCycleMs <= previous.medianCycleMs * 0.6 : null,
      costTargetMet: established ? group.costPerAcceptedMicros <= previous.costPerAcceptedMicros : null,
      failureTargetMet: established ? group.failures / group.attempts <= previous.failures / previous.attempts : null,
      bounceTargetMet: established ? group.bounces / group.attempts <= previous.bounces / previous.attempts : null };
  });
}
async function storedCohort(client, orgId, project, period) {
  const rows = (await client.query(`SELECT a.row AS attempt,s.row AS snapshot,p.row AS policy FROM dispatcher_attempts a
    JOIN dispatcher_decisions d ON d.org_id=a.org_id AND d.id=a.decision_id
    JOIN dispatcher_snapshots s ON s.org_id=d.org_id AND s.id=d.snapshot_id
    JOIN dispatcher_policies p ON p.org_id=s.org_id AND p.version=s.policy_version
    WHERE a.org_id=$1 AND a.project=$2`, [orgId, project])).rows;
  return acceptedCohort(rows.map(row => ({ attempt: row.attempt, policy: row.policy,
    card: row.snapshot.readyQueue.find(c => key(c) === key(row.attempt)) })), period);
}

export function createShadowScheduler({ service, orgId, clock = Date.now, log = console.error }) {
  const states = new Map();
  let running = false;
  let discoveryRetryAtMs = 0;
  let discoveryFailures = 0;
  let discoveryReason = null;
  const backoff = failures => Math.min(30_000, 1000 * 2 ** Math.min(failures - 1, 5));
  return async () => {
    if (running || clock() < discoveryRetryAtMs) return;
    running = true;
    try {
      const projects = await service.shadowProjects(orgId);
      discoveryFailures = 0;
      discoveryReason = null;
      const active = new Set(projects.map(entry => entry.project));
      for (const project of states.keys()) if (!active.has(project)) states.delete(project);
      for (const { project, policyVersion } of projects) {
        let state = states.get(project);
        if (!state || state.policyVersion !== policyVersion) {
          state = { policyVersion, nextAtMs: 0, failures: 0, reason: null };
          states.set(project, state);
        }
        if (clock() < state.nextAtMs) continue;
        try {
          const result = await service.scheduledShadowTick(orgId, project);
          if (result.skipped && state.reason !== result.skipped) log(`[trantor] shadow ${project}: ${result.skipped}`);
          state.reason = result.skipped || null;
          state.failures = 0;
          state.nextAtMs = result.nextAtMs ?? clock() + 30_000;
        } catch (error) {
          const reason = error.code || 'shadow_tick_failed';
          if (state.reason !== reason) log(`[trantor] shadow ${project}: ${reason}`);
          state.reason = reason;
          state.nextAtMs = clock() + backoff(++state.failures);
        }
      }
    } catch (error) {
      const reason = error.code || 'shadow_schedule_failed';
      if (discoveryReason !== reason) log(`[trantor] shadow schedule: ${reason}`);
      discoveryReason = reason;
      discoveryRetryAtMs = clock() + backoff(++discoveryFailures);
    } finally { running = false; }
  };
}
