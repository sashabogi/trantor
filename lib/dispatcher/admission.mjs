import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SnapshotSchema, PolicySchema, WorkCardSchema, DecisionSchema, ChargeSchema,
  UsageEventSchema, ActualChargeSchema } from './schemas.mjs';
import { canonicalHash, canonicalJson, createSnapshot, verifySnapshot, hashDecision } from './snapshot.mjs';
import { verifyPolicy, projectMode } from './policy.mjs';
import { nextAdmission } from './planner.mjs';
import { canonicalResource, conflictingResources } from './resources.mjs';
import { admitCharges, activeOverride, validateBindingRepairEvidence } from './accounts.mjs';
import { heldLiability } from './spend.mjs';
import { CREW_ADAPTER_VERSION, LaunchInputSchema, normalizeLaunch } from './harness/contract.mjs';
import { DispatcherStoreError } from './store.mjs';
import { blockingBreakers } from './breakers.mjs';
import { executionRows, saveExecution, fenceExecution, finishStop, usageSummary } from './executor.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const unit = z.enum(['usdMicros', 'quotaMillionths']);
const windowKey = value => JSON.stringify([value.accountId, value.windowId, value.unit]);
export const DispatchRequestSchema = z.strictObject({ schemaVersion: z.literal(1), project: text,
  decisionId: text, card: integer.min(1), cardRevision: integer, idempotencyKey: text, expectedPolicyVersion: text });
export const WindowLedgerSchema = z.strictObject({ accountId: text, windowId: text, unit,
  availableBeforeReserve: integer.nullable(), externalHold: integer,
  reflection: z.array(z.strictObject({ attemptId: text, amount: integer })), evidenceId: text });
export const AdmissionAuthoritySchema = z.strictObject({
  snapshot: SnapshotSchema, policy: PolicySchema, card: WorkCardSchema,
  binding: z.strictObject({ accountId: text.nullable(), revision: text, frozen: z.boolean() }),
  windowLedgers: z.array(WindowLedgerSchema),
  adapter: z.strictObject({ version: text, qualified: z.boolean(), generationFencing: z.boolean(),
    heartbeat: z.boolean(), boundedSpend: z.boolean(), writeBoundary: z.boolean(),
    effectClasses: z.array(text), inFlightBounds: z.array(z.strictObject({ accountId: text, windowId: text, unit, amount: integer })) }),
  launch: LaunchInputSchema.omit({ launchToken: true, generation: true, attemptId: true, resume: true }),
  producerIdentityIds: z.array(text).min(1), orchestrator: z.boolean(),
});

export const TopUpRequestSchema = z.strictObject({ schemaVersion: z.literal(1), idempotencyKey: text,
  action: z.enum(['approve', 'stop']), expectedLeaseRevision: integer.min(1), expectedGeneration: integer.min(1),
  expectedAccountBindingRevision: text, expectedPolicyVersion: text, spendEvidenceHash: text,
  newEstimates: z.array(z.strictObject({ accountId: text, windowId: text, unit, totalEstimate: integer })), reason: text });
export const BindingRepairRequestSchema = z.strictObject({ schemaVersion: z.literal(1), idempotencyKey: text,
  expectedBindingRevision: text, expectedFromAccountId: text.nullable(), toAccountId: text, identityEvidenceId: text,
  expectedAffectedLeaseSetHash: text, expectedPolicyVersion: text, outstandingLeaseAction: z.literal('stop-settle-reacquire'), reason: text });
export const RepairAuthoritySchema = z.strictObject({
  seat: z.strictObject({ seatId: text, machine: text, accountId: text.nullable(), bindingRevision: text,
    credentialFingerprint: text, credentialRevision: text }),
  evidence: z.strictObject({ id: text, collectorPubkey: text, signature: text, seatId: text, machine: text,
    provider: text, billingSubject: text, toAccountId: text, credentialFingerprint: text, credentialRevision: text, observedAtMs: integer }),
  accounts: z.array(z.strictObject({ id: text, provider: text, subject: text, status: z.enum(['verified','unmapped']) })),
  policyVersion: text, collectorAuthorized: z.boolean(), unaccountedUsage: z.boolean(),
  uncertainCharges: z.array(z.strictObject({ id: text, leaseId: text, accountId: text, windowId: text, unit, amount: integer, evidenceRef: text })),
});
export const BindingSettlementSchema = z.strictObject({ id: text, leaseId: text, evidenceRef: text,
  events: z.array(UsageEventSchema).min(1), actualCharges: z.array(ActualChargeSchema).min(1), settledHoldIds: z.array(text) });
export const ReplacementAuthoritySchema = z.strictObject({ verified: z.literal(true), previousAttemptId: text,
  checkpointRef: text, baseSha: z.string().regex(/^[0-9a-f]{40}$/), targetMachine: text, receiptId: text });

export function reject(code, status = 409, resource = null, retryAtMs = null) {
  const error = new DispatcherStoreError(code, status);
  error.reasons = [{ code, resource, retryAtMs }];
  throw error;
}

const RoleSchema = z.enum(['read', 'write', 'approver', 'owner']);
const StoredScopesSchema = z.union([z.array(z.strictObject({ project: text, role: RoleSchema })),
  z.record(text, RoleSchema)]);

export function storedScopeAllows(identity, project, roles, wildcardOnly = false) {
  const parsed = StoredScopesSchema.safeParse(identity?.scopes);
  if (!parsed.success) return false;
  const scopes = Array.isArray(parsed.data) ? parsed.data
    : Object.entries(parsed.data).map(([project, role]) => ({ project, role }));
  return scopes.some(scope => roles.includes(scope.role)
    && (scope.project === '*' || !wildcardOnly && scope.project === project));
}

export async function requireIdentity(client, orgId, actor, project, financial = false, producers = []) {
  const identity = (await client.query('SELECT * FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, actor.pubkey])).rows[0];
  if (!identity || identity.revoked_at != null) reject('permission_denied', 403);
  if (financial) {
    if (identity.kind !== 'human' || !storedScopeAllows(identity, project, ['owner'], true) || producers.includes(identity.pubkey)) {
      reject('permission_denied', 403);
    }
  } else if (!storedScopeAllows(identity, project, ['write', 'approver', 'owner'])) reject('permission_denied', 403);
  return identity;
}

export async function activeLeases(client, orgId) {
  const leases = (await client.query("SELECT row FROM dispatcher_leases WHERE org_id=$1 AND state IN ('held','quarantined','reconciled')",
    [orgId])).rows.map(row => row.row);
  const uncertain = (await client.query("SELECT id,row FROM dispatcher_binding_liabilities WHERE org_id=$1 AND state='held'", [orgId])).rows;
  const escrow = (await client.query('SELECT row FROM dispatcher_escrow_reservations WHERE org_id=$1', [orgId])).rows;
  return leases.concat(uncertain.map(r => ({ attemptId: `binding-liability:${r.id}`, charges: [], holds: [r.row], reflected: {} })),
    escrow.map(r => ({ attemptId: `escrow:${r.row.override.id}`, charges: [], holds: [r.row.hold], reflected: {} })));
}

async function reserveOverrides(client, orgId, authority, charges, leases, nowMs) {
  for (const charge of charges) {
    const override = activeOverride({ overrides: authority.policy.accountOverrides, accountId: charge.accountId, windowId: charge.windowId, nowMs });
    if (!override) continue;
    const pools = authority.snapshot.accounts.flatMap(a => a.windows.filter(w => w.id === override.escrowPoolId)
      .map(w => ({ account: a, window: w })));
    if (pools.length !== 1 || override.unit !== charge.unit || pools[0].window.unit !== override.unit
      || pools[0].account.status !== 'verified' || pools[0].account.id === charge.accountId && pools[0].window.id === charge.windowId) reject('escrow_unavailable', 429);
    const { account, window } = pools[0];
    const previous = (await client.query('SELECT row FROM dispatcher_escrow_reservations WHERE org_id=$1 AND override_id=$2', [orgId, override.id])).rows[0]?.row;
    if (previous && canonicalHash(previous.override) !== canonicalHash(override)) reject('idempotency_conflict');
    const accounts = ledgerAccounts(authority, leases);
    const debit = { accountId: account.id, windowId: window.id, unit: window.unit, estimate: 0,
      maxLiability: previous ? 0 : override.amount, source: override.approvalId };
    const funding = admitCharges({ accounts, charges: [debit], policy: authority.policy, nowMs });
    if (!funding.admit) reject('escrow_unavailable', 429);
    if (previous) continue;
    const hold = { accountId: account.id, windowId: window.id, unit: window.unit, amount: override.amount };
    await client.query('INSERT INTO dispatcher_escrow_reservations VALUES($1,$2,$3,$4,$5,$6,$7)',
      [orgId, override.id, account.id, window.id, window.unit, override.amount, { override, hold }]);
    leases.push({ attemptId: `escrow:${override.id}`, charges: [], holds: [hold], reflected: {} });
  }
}

// Ledgers are conservative epoch/watermark balances before dispatcher holds. Reflection can reduce only proved-included spend.
export function ledgerAccounts(authority, leases, excludingAttempt = null) {
  const accounts = structuredClone(authority.snapshot.accounts);
  const ledgers = new Map(authority.windowLedgers.map(row => [windowKey(row), row]));
  if (ledgers.size !== authority.windowLedgers.length) reject('schema_invalid', 422);
  for (const account of accounts) for (const window of account.windows) {
    const key = windowKey({ accountId: account.id, windowId: window.id, unit: window.unit });
    const ledger = ledgers.get(key);
    if (!ledger) {
      window.remaining.value = null;
      window.remaining.status = 'unknown';
      continue;
    }
    window.remaining.value = ledger.availableBeforeReserve;
    window.heldLiability = ledger.externalHold;
    for (const lease of leases) {
      if (lease.attemptId === excludingAttempt) continue;
      for (const charge of lease.holds || lease.charges.map(c => ({ ...c, amount: c.maxLiability }))) {
        if (windowKey(charge) !== key) continue;
        const reflected = ledger.reflection.find(row => row.attemptId === lease.attemptId)?.amount || 0;
        const held = charge.amount;
        window.heldLiability += Math.max(0, held - Math.max(0, reflected - (lease.reflected?.[key] || 0)));
      }
    }
  }
  return accounts;
}

export async function requireUnfrozen(client, orgId, candidate, binding) {
  const freeze = (await client.query('SELECT account_id FROM dispatcher_account_freezes WHERE org_id=$1 AND account_id=$2',
    [orgId, candidate.accountId])).rows[0];
  const persisted = (await client.query('SELECT account_id,frozen,row FROM dispatcher_account_bindings WHERE org_id=$1 AND seat_id=$2',
    [orgId, candidate.seatId])).rows[0];
  if (freeze || persisted && (persisted.frozen || persisted.account_id !== candidate.accountId
    || persisted.row.bindingRevision !== binding.revision)) reject('account_binding_changed');
}

export async function killed(client, orgId, project) {
  return (await client.query(`SELECT scope FROM dispatcher_control WHERE org_id=$1 AND enabled
    AND scope=ANY($2::text[])`, [orgId, ['*', project]])).rows.length > 0;
}

function launchLimits(charges, authority) {
  const dollars = charges.filter(c => c.unit === 'usdMicros');
  if (!dollars.length || dollars.length !== charges.length) reject('spend_unbounded', 429);
  return { ...authority.launch.limits, maxSpendMicros: Math.min(...dollars.map(c => c.maxLiability)),
    estimateMicros: Math.min(...dollars.map(c => c.estimate)), windows: dollars.map(c => ({
      accountId: c.accountId, windowId: c.windowId, unit: c.unit,
      maxInFlightCharge: authority.adapter.inFlightBounds.find(b => windowKey(b) === windowKey(c)).amount })) };
}

export function boundedCharges(estimates, authority) {
  const bounds = new Map(authority.adapter.inFlightBounds.map(bound => [windowKey(bound), bound.amount]));
  if (bounds.size !== authority.adapter.inFlightBounds.length) reject('schema_invalid', 422);
  return estimates.map(input => {
    const charge = ChargeSchema.parse(input);
    const bound = bounds.get(windowKey(charge));
    if (bound === undefined) reject('spend_unbounded', 429, charge.windowId);
    const maxLiability = heldLiability(charge.estimate, bound);
    if (!Number.isSafeInteger(maxLiability)) reject('spend_unbounded', 429, charge.windowId);
    return { ...charge, maxLiability };
  });
}

export function requireQualified(authority) {
  const adapter = authority.adapter;
  if (!adapter.qualified || adapter.version !== CREW_ADAPTER_VERSION || !adapter.boundedSpend
    || !adapter.generationFencing || !adapter.heartbeat || !adapter.effectClasses.includes(authority.card.effectClass)
    || (authority.card.effectClass === 'workspace' && !adapter.writeBoundary)) reject('dispatch_unavailable', 503);
}

export async function persistAttempt(client, orgId, attempt, lease, generation) {
  await client.query(`INSERT INTO dispatcher_attempts(org_id,id,project,card,card_revision,decision_id,
    lease_id,generation,idempotency_key,request_hash,launch_token,state,row)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
  [orgId, attempt.id, attempt.project, attempt.card, attempt.cardRevision, attempt.decisionId, lease.id,
    attempt.generation, attempt.idempotencyKey, attempt.requestHash, attempt.launchToken, attempt.state, attempt]);
  await client.query('INSERT INTO dispatcher_leases(org_id,id,attempt_id,generation,state,row) VALUES($1,$2,$3,$4,$5,$6)',
    [orgId, lease.id, attempt.id, lease.generation, lease.state, lease]);
  await client.query(`INSERT INTO dispatcher_attempt_generations(org_id,attempt_id,generation,launch_token,fenced,row)
    VALUES($1,$2,$3,$4,false,$5)`, [orgId, attempt.id, attempt.generation, attempt.launchToken, generation]);
  for (const claim of lease.claims) await client.query(`INSERT INTO dispatcher_claims
    (org_id,id,attempt_id,generation,repo_id,kind,key,mode,state,row) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
  [orgId, claim.id, attempt.id, claim.generation, claim.repoId, claim.kind, claim.key, claim.mode, claim.state, claim]);
}

export async function enqueue(client, orgId, attempt, command, payload, nowMs) {
  const id = randomUUID();
  await client.query(`INSERT INTO dispatcher_outbox(org_id,id,attempt_id,generation,launch_token,command,state,
    delivery_count,next_at_ms,payload_hash,row) VALUES($1,$2,$3,$4,$5,$6,'ready',0,$7,$8,$9)
    ON CONFLICT(org_id,launch_token,command) WHERE state IN ('ready','claimed') DO NOTHING`,
  [orgId, id, attempt.id, attempt.generation, attempt.launchToken, command, nowMs, canonicalHash(payload), payload]);
  return id;
}

function response(attempt, replayed) {
  return { schemaVersion: 1, attemptId: attempt.id, leaseId: attempt.leaseId, state: attempt.state,
    generation: attempt.generation, replayed };
}

async function decisionFor(client, orgId, request) {
  const persisted = (await client.query('SELECT row FROM dispatcher_decisions WHERE org_id=$1 AND id=$2 AND project=$3',
    [orgId, request.decisionId, request.project])).rows[0]?.row;
  if (!persisted) reject('decision_stale');
  const decision = DecisionSchema.parse(persisted);
  if (decision.id !== `d-${hashDecision(decision).slice(7)}`) reject('decision_stale');
  const stored = (await client.query('SELECT row FROM dispatcher_snapshots WHERE org_id=$1 AND id=$2',
    [orgId, decision.snapshotId])).rows[0]?.row;
  if (!stored) reject('snapshot_gone', 410);
  let snapshot;
  try { snapshot = verifySnapshot(stored); } catch { reject('snapshot_invalid'); }
  if (snapshot.hash !== decision.snapshotHash) reject('snapshot_invalid');
  return { decision, snapshot };
}

function checkAuthority(authority, request, snapshot, decision) {
  verifyPolicy(authority.policy);
  verifySnapshot(authority.snapshot);
  if (authority.policy.kill.fleet || authority.policy.kill.projects.includes(request.project)) reject('kill_switch', 503);
  if (projectMode(authority.policy, request.project) !== 'admit') reject('dispatch_unavailable', 503);
  if (authority.policy.version !== request.expectedPolicyVersion || decision.policyVersion !== authority.policy.version) reject('policy_stale');
  if (authority.card.project !== request.project || authority.card.card !== request.card
    || authority.card.revision !== request.cardRevision) reject('card_stale');
  if (authority.snapshot.revision !== snapshot.revision
    || authority.snapshot.policyVersion !== authority.policy.version) reject('snapshot_stale');
  if (authority.binding.frozen) reject('account_binding_changed');
  requireQualified(authority);
}

function ensureBudget(authority, accounts, charges, nowMs) {
  const result = admitCharges({ accounts, charges, policy: authority.policy, nowMs, orchestrator: authority.orchestrator,
    overrides: authority.policy.accountOverrides });
  if (!result.admit) reject('budget_deferred', 429, result.reasons.join(','));
}

export function createAdmission({ store, readAuthority, readReplacement, clock = Date.now }) {
  const admission = {
    readAuthority,
    async dispatch(orgId, input, actor, previousAttemptId = null) {
      const request = DispatchRequestSchema.parse(input);
      const requestHash = canonicalHash(previousAttemptId ? { ...request, previousAttemptId } : request);
      return store.locked(orgId, async client => {
        const nowMs = clock();
        await requireIdentity(client, orgId, actor, request.project);
        const prior = (await client.query(`SELECT row FROM dispatcher_attempts
          WHERE org_id=$1 AND project=$2 AND idempotency_key=$3`, [orgId, request.project, request.idempotencyKey])).rows[0]?.row;
        if (prior) {
          if (prior.requestHash !== requestHash) reject('idempotency_conflict');
          return response(prior, true);
        }
        if (!store.isReady(orgId)) reject('dispatch_unavailable', 503);
        if (await killed(client, orgId, request.project)) reject('kill_switch', 503);
        const { decision, snapshot } = await decisionFor(client, orgId, request);
        const assignment = decision.assignments.find(a => a.project === request.project && a.card === request.card);
        if (!assignment?.candidate || assignment.cardRevision !== request.cardRevision) reject('decision_stale');
        const authority = AdmissionAuthoritySchema.parse(await readAuthority(client, { orgId, request, actor, nowMs }));
        if (actor.standby && authority.card.effectClass !== 'workspace') reject('permission_denied', 403);
        if (authority.card.depsBasis === 'board') reject('board_projection_only');
        checkAuthority(authority, request, snapshot, decision);
        const candidate = assignment.candidate;
        let parent = null, handoff = null;
        if (!previousAttemptId && (await client.query(`SELECT id FROM dispatcher_attempts
          WHERE org_id=$1 AND project=$2 AND card=$3 AND card_revision=$4
          AND state IN ('accepted','failed','cancelled','expired') LIMIT 1`,
        [orgId, request.project, request.card, request.cardRevision])).rows.length) reject('handoff_required');
        if (previousAttemptId) {
          parent = await executionRows(client, orgId, previousAttemptId);
          if (parent.attempt.project !== request.project || parent.attempt.card !== request.card
            || !['failed','cancelled','expired'].includes(parent.attempt.state) || !parent.fenced
            || !parent.generation.stopProof || !parent.generation.usageSettled || !parent.generation.checkpointRef
            || parent.lease.claims.length || parent.lease.unresolvedLiability.length) reject('handoff_unresolved');
          if (parent.attempt.swapCount >= 2) reject('swap_limit');
          const child = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1 AND row->>'parentAttemptId'=$2`,
            [orgId, previousAttemptId])).rows[0];
          if (child) reject('attempt_conflict');
          handoff = ReplacementAuthoritySchema.parse(await readReplacement(client, { orgId, request, previousAttemptId, candidate, actor }));
          if (handoff.previousAttemptId !== previousAttemptId || handoff.checkpointRef !== parent.generation.checkpointRef
            || handoff.targetMachine !== candidate.machine || handoff.baseSha !== authority.launch.baseSha) reject('handoff_unresolved');
        }
        await requireUnfrozen(client, orgId, candidate, authority.binding);
        const persistedBreakers = (await client.query('SELECT row FROM dispatcher_breakers WHERE org_id=$1', [orgId])).rows.map(r => r.row);
        const blocked = blockingBreakers(persistedBreakers, candidate);
        if (blocked.length) reject('breaker_deferred', 429, null, Math.max(...blocked.map(b => b.retryAtMs || 0)));
        const account = authority.snapshot.accounts.find(a => a.id === candidate.accountId);
        if (authority.binding.accountId !== candidate.accountId || account?.bindingRevision !== authority.binding.revision
          || snapshot.accounts.find(a => a.id === candidate.accountId)?.bindingRevision !== authority.binding.revision) reject('account_binding_changed');
        const live = (await client.query(`SELECT row FROM dispatcher_attempts WHERE org_id=$1
          AND state NOT IN ('accepted','failed','cancelled','expired')`, [orgId])).rows.map(row => row.row);
        if (live.some(a => a.project === request.project && a.card === request.card)) reject('attempt_conflict');
        const leases = await activeLeases(client, orgId);
        const claims = (await client.query('SELECT row FROM dispatcher_claims WHERE org_id=$1', [orgId])).rows.map(row => row.row);
        if (conflictingResources(assignment.claims, claims).length) reject('resource_conflict');
        const counters = (await client.query('SELECT revision,admissions,row FROM dispatcher_scheduling WHERE org_id=$1', [orgId])).rows[0];
        if (!counters) reject('dispatch_unavailable', 503);
        if (Number(counters.revision) !== snapshot.schedulingCounters.schedulingRevision
          || Number(counters.admissions) + 1 !== assignment.expectedAdmissionCounter) reject('schedule_changed');
        const charges = boundedCharges(assignment.estimates, authority);
        await reserveOverrides(client, orgId, authority, charges, leases, nowMs);
        const accounts = ledgerAccounts(authority, leases);
        if (account.windows.some(window => !charges.some(c => c.accountId === account.id
          && c.windowId === window.id && c.unit === window.unit))) reject('snapshot_stale');
        ensureBudget(authority, accounts, charges, nowMs);
        const current = { ...authority.snapshot, asOfMs: nowMs, accounts,
          claims: [...new Map([...authority.snapshot.claims, ...claims].map(c => [c.id, c])).values()],
          readyQueue: authority.snapshot.readyQueue.filter(card => !live.some(a => a.project === card.project && a.card === card.card)),
          schedulingCounters: { ...counters.row, admissions: Number(counters.admissions), schedulingRevision: Number(counters.revision) } };
        delete current.id;
        delete current.hash;
        const next = nextAdmission({ snapshot: createSnapshot(current), policy: authority.policy, cards: current.readyQueue });
        if (!next || next.project !== request.project || next.card !== request.card || next.candidate.id !== candidate.id
          || canonicalJson(next.estimates) !== canonicalJson(assignment.estimates)) reject('schedule_changed');
        const attemptId = randomUUID(), leaseId = randomUUID(), launchToken = randomUUID();
        const requests = assignment.claims.map(canonicalResource);
        const manifest = authority.launch.manifest.map(r => canonicalResource({ ...r, repoId: authority.launch.repoId || null }));
        if (canonicalJson(manifest) !== canonicalJson(requests.filter(r => ['file', 'tree'].includes(r.kind)))) reject('claims_invalid', 422);
        const generation = parent ? parent.attempt.generation + 1 : 1;
        const launch = normalizeLaunch({ ...authority.launch, attemptId, generation, launchToken,
          limits: launchLimits(charges, authority) });
        if (launch.accountBindingRef !== authority.binding.revision || launch.host !== candidate.machine
          || launch.project !== request.project) reject('account_binding_changed');
        const attempt = { schemaVersion: 1, id: attemptId, project: request.project, card: request.card,
          cardRevision: request.cardRevision, decisionId: decision.id, leaseId, generation,
          idempotencyKey: request.idempotencyKey, requestHash, launchToken, producerIdentityIds: authority.producerIdentityIds,
          candidate, actualModel: null, actualEffort: null, state: 'reserved', createdAtMs: nowMs,
          startedAtMs: null, endedAtMs: null, failure: null, turns: [], usage: [], baseSha: launch.baseSha,
          artifact: null, acceptance: null, swapCount: parent ? parent.attempt.swapCount + 1 : 0, parentAttemptId: previousAttemptId };
        const lease = { schemaVersion: 1, id: leaseId, attemptId, generation, revision: 1,
          accountBindingRevision: authority.binding.revision, charges,
          claims: requests.map(r => ({ ...r, id: randomUUID(), attemptId, generation, state: 'held' })),
          state: 'held', acquiredAtMs: nowMs, lastBeatMs: null, expiresAtMs: nowMs + authority.policy.leaseSilenceMs,
          stopReason: null, stopProofId: null, actualCharges: [], unresolvedLiability: [],
          holds: charges.map(c => ({ accountId: c.accountId, windowId: c.windowId, unit: c.unit, amount: c.maxLiability })),
          reflected: {}, beatSequence: -1 };
        actor.checkOrchestrator?.();
        await persistAttempt(client, orgId, attempt, lease, { launch, processIdentity: null,
          heartbeatSequence: -1, stopProof: null, usageSettled: false, policyVersion: authority.policy.version, handoff });
        await enqueue(client, orgId, attempt, 'launch', launch, nowMs);
        const updated = structuredClone(counters.row);
        updated.admissions = Number(counters.admissions) + (parent ? 0 : 1);
        for (const counter of updated.accounts) if (!parent && counter.accountId === candidate.accountId) {
          const identity = canonicalJson([request.project, request.card, request.cardRevision]);
          if (!counter.admittedCardRevisions.includes(identity)) {
            counter.admittedCardRevisions.push(identity);
            if (authority.card.difficulty === 'easy' && authority.card.effectClass !== 'external') counter.lowRiskCards24h++;
            if (assignment.exploration) counter.explorationAdmissions24h++;
          }
        }
        await client.query('UPDATE dispatcher_scheduling SET admissions=$2,row=$3 WHERE org_id=$1', [orgId, updated.admissions, updated]);
        await store.audit(client, orgId, { atMs: nowMs, action: 'admitted', actor: actor.pubkey,
          attemptId, requestHash, charges, admissionCounter: updated.admissions, exploration: assignment.exploration });
        return response(attempt, false);
      });
    },
    replace(orgId, input, previousAttemptId, actor) { return admission.dispatch(orgId, input, actor, previousAttemptId); },
  };
  return admission;
}

async function receipt(client, orgId, project, route, request) {
  const row = (await client.query(`SELECT request_hash,response FROM dispatcher_idempotency
    WHERE org_id=$1 AND project=$2 AND route=$3 AND key=$4`, [orgId, project, route, request.idempotencyKey])).rows[0];
  if (!row) return null;
  if (row.request_hash !== canonicalHash(request)) reject('idempotency_conflict');
  return { status: row.response.status >= 400 ? row.response.status : 200, body: { ...row.response.body, replayed: true } };
}

async function recordReceipt(client, orgId, project, route, request, result, nowMs) {
  await client.query('INSERT INTO dispatcher_idempotency VALUES($1,$2,$3,$4,$5,$6,$7)',
    [orgId, project, route, request.idempotencyKey, canonicalHash(request), result, nowMs]);
}

async function stopBudgetAsk(client, orgId, rows, ask, state, nowMs) {
  ask.state = state;
  rows.lease.stopReason = state === 'expired' ? 'budget-ask-expired' : 'budget-ask-stopped';
  if (!rows.generation.stopReceipt || !await finishStop(client, orgId, rows, rows.generation.stopReceipt, nowMs)) {
    await fenceExecution(client, orgId, rows, rows.lease.stopReason, nowMs);
    rows.attempt.state = 'reconciling';
    await saveExecution(client, orgId, rows);
  }
  await client.query('UPDATE dispatcher_budget_asks SET state=$3,row=$4 WHERE org_id=$1 AND id=$2',
    [orgId, ask.id, ask.state, ask]);
}

export function createFinancialOperations({ store, readAuthority, readRepairAuthority, readSettlement, clock = Date.now }) {
  async function audited(action, orgId, actor, operation) {
    try { return await store.locked(orgId, operation); }
    catch (error) {
      if (error.status && error.status < 500) await store.locked(orgId, client => store.audit(client, orgId,
        { atMs: clock(), action: `${action}-denied`, actor: actor.pubkey, code: error.code }));
      throw error;
    }
  }
  return {
    async topUp(orgId, attemptId, askId, input, actor) {
      const request = TopUpRequestSchema.parse(input);
      return audited('top-up', orgId, actor, async client => {
        const nowMs = clock();
        const rows = await executionRows(client, orgId, attemptId);
        await requireIdentity(client, orgId, actor, rows.attempt.project, true, rows.attempt.producerIdentityIds);
        const route = `/dispatch/${attemptId}/top-ups/${askId}/decision`;
        const replay = await receipt(client, orgId, rows.attempt.project, route, request);
        if (replay) return replay;
        const ask = (await client.query(`SELECT row FROM dispatcher_budget_asks
          WHERE org_id=$1 AND id=$2 AND attempt_id=$3`, [orgId, askId, attemptId])).rows[0]?.row;
        if (!ask) reject('ask_missing', 404);
        if (ask.state === 'expired' || (ask.expiresAtMs <= nowMs && ['pending', 'stopping'].includes(ask.state))) reject('ask_expired', 410);
        if (!['pending', 'stopping'].includes(ask.state) || request.expectedLeaseRevision !== rows.lease.revision
          || request.expectedGeneration !== rows.attempt.generation || request.spendEvidenceHash !== ask.spendEvidenceHash
          || request.expectedAccountBindingRevision !== rows.lease.accountBindingRevision
          || request.expectedPolicyVersion !== ask.policyVersion) reject('ask_stale');
        const old = { charges: rows.lease.charges, holds: rows.lease.holds, generation: rows.attempt.generation,
          revision: rows.lease.revision, stopProof: rows.generation.stopProof, launchToken: rows.attempt.launchToken };
        if (request.action === 'stop') {
          if (request.newEstimates.length) reject('schema_invalid', 422);
          await stopBudgetAsk(client, orgId, rows, ask, 'stopped', nowMs);
        } else {
          if (!store.isReady(orgId)) reject('dispatch_unavailable', 503);
          if (await killed(client, orgId, rows.attempt.project)) reject('kill_switch', 503);
          if (rows.attempt.state !== 'paused' || ask.state !== 'pending' || !rows.generation.stopReceipt
            || !rows.generation.usageSettled || !rows.lease.stopProofId || rows.lease.unresolvedLiability.length) reject('attempt_conflict');
          const authority = AdmissionAuthoritySchema.parse(await readAuthority(client, { orgId,
            request: { project: rows.attempt.project, card: rows.attempt.card }, actor, nowMs }));
          verifyPolicy(authority.policy);
          requireQualified(authority);
          await requireUnfrozen(client, orgId, rows.attempt.candidate, authority.binding);
          if (authority.policy.kill.fleet || authority.policy.kill.projects.includes(rows.attempt.project)) reject('kill_switch', 503);
          if (authority.policy.version !== request.expectedPolicyVersion) reject('policy_stale');
          if (authority.binding.frozen || authority.binding.revision !== rows.lease.accountBindingRevision
            || authority.binding.accountId !== rows.attempt.candidate.accountId) reject('account_binding_changed');
          const held = (await client.query('SELECT row FROM dispatcher_claims WHERE org_id=$1', [orgId])).rows.map(r => r.row);
          if (rows.lease.claims.some(c => !held.some(h => h.id === c.id && h.attemptId === attemptId && h.generation === rows.attempt.generation))
            || conflictingResources(rows.lease.claims, held.filter(c => c.attemptId !== attemptId)).length) reject('resource_conflict');
          const summary = usageSummary(rows.attempt, rows.lease);
          if (summary.stopNewCalls) reject('usage_unknown');
          const estimates = new Map(request.newEstimates.map(e => [windowKey(e), e.totalEstimate]));
          if (estimates.size !== request.newEstimates.length || estimates.size !== rows.lease.charges.length
            || rows.lease.charges.some(c => !estimates.has(windowKey(c)))) reject('schema_invalid', 422);
          if (!rows.lease.charges.some(c => estimates.get(windowKey(c)) > c.estimate)) reject('schema_invalid', 422);
          const charges = boundedCharges(rows.lease.charges.map(c => {
            const estimate = estimates.get(windowKey(c));
            if (estimate < c.estimate || estimate < (summary.windows[c.windowId]?.S || 0)) reject('schema_invalid', 422);
            return { ...c, estimate, maxLiability: Math.max(estimate, c.maxLiability) };
          }), authority);
          const reflected = {};
          const holds = charges.map((c, i) => {
            if (c.maxLiability < rows.lease.charges[i].maxLiability) reject('schema_invalid', 422);
            const key = windowKey(c);
            const ledger = authority.windowLedgers.find(w => windowKey(w) === key);
            if (!ledger) reject('budget_deferred', 429);
            const included = ledger.reflection.find(r => r.attemptId === attemptId)?.amount || 0;
            if (included > (summary.windows[c.windowId]?.S || 0)) reject('reflection_invalid');
            reflected[key] = included;
            const oldHold = rows.lease.holds.find(h => windowKey(h) === key)?.amount || 0;
            const amount = Math.max(oldHold, Math.max(c.maxLiability, summary.windows[c.windowId]?.S || 0) - included, 0);
            return { accountId: c.accountId, windowId: c.windowId, unit: c.unit, amount };
          });
          const liveLeases = await activeLeases(client, orgId);
          await reserveOverrides(client, orgId, authority, charges, liveLeases, nowMs);
          ensureBudget(authority, ledgerAccounts(authority, liveLeases, attemptId),
            charges.map((c, i) => ({ ...c, maxLiability: holds[i].amount })), nowMs);
          const dollars = charges.filter(c => c.unit === 'usdMicros');
          if (!dollars.length) reject('spend_unbounded', 429);
          const predecessor = rows.generation.stopReceipt;
          const spentMicros = Math.max(predecessor.spentMicros, ...dollars.map(c => summary.windows[c.windowId]?.S || 0));
          const checkpointRef = rows.generation.checkpointRef;
          if (!checkpointRef) reject('checkpoint_missing');
          const resume = { previousGeneration: rows.attempt.generation, previousLaunchToken: rows.attempt.launchToken,
            checkpointRef, cumulative: { spentMicros, calls: predecessor.calls } };
          rows.attempt.generation++;
          rows.attempt.launchToken = randomUUID();
          rows.attempt.state = 'reserved';
          rows.lease.generation = rows.attempt.generation;
          rows.lease.revision++;
          rows.lease.charges = charges;
          rows.lease.holds = holds;
          rows.lease.reflected = reflected;
          rows.lease.state = 'held';
          rows.lease.stopReason = null;
          rows.lease.stopProofId = null;
          rows.lease.lastBeatMs = null;
          rows.lease.beatSequence = -1;
          rows.lease.expiresAtMs = nowMs + 600_000;
          rows.lease.claims = rows.lease.claims.map(c => ({ ...c, generation: rows.attempt.generation, state: 'held' }));
          const launch = normalizeLaunch({ ...authority.launch, attemptId, generation: rows.attempt.generation,
            launchToken: rows.attempt.launchToken, resume, limits: launchLimits(charges, authority) });
          rows.generation = { launch, processIdentity: null, stopProof: null, usageSettled: false, policyVersion: authority.policy.version };
          rows.fenced = false;
          await client.query(`INSERT INTO dispatcher_attempt_generations VALUES($1,$2,$3,$4,false,$5)`,
            [orgId, attemptId, rows.attempt.generation, rows.attempt.launchToken, rows.generation]);
          await saveExecution(client, orgId, rows);
          await enqueue(client, orgId, rows.attempt, 'resume', launch, nowMs);
          ask.state = 'approved';
        }
        ask.decisionId = randomUUID();
        await client.query('UPDATE dispatcher_budget_asks SET state=$3,row=$4 WHERE org_id=$1 AND id=$2', [orgId, ask.id, ask.state, ask]);
        const result = { status: request.action === 'approve' || rows.attempt.state === 'reconciling' ? 202 : 200,
          body: { schemaVersion: 1, decisionId: ask.decisionId, askId, attemptId, leaseId: rows.lease.id,
            leaseRevision: rows.lease.revision, generation: rows.attempt.generation, state: rows.attempt.state,
            charges: rows.lease.charges, unreflectedHolds: rows.lease.holds, replayed: false } };
        await recordReceipt(client, orgId, rows.attempt.project, route, request, result, nowMs);
        await store.audit(client, orgId, { atMs: nowMs, action: 'top-up-decision', actor: actor.pubkey, reason: request.reason,
          askId, attemptId, requestHash: canonicalHash(request), evidenceHash: ask.spendEvidenceHash, old,
          result, policyVersion: ask.policyVersion, bindingRevision: ask.accountBindingRevision, stopProof: rows.generation.stopProof });
        return result;
      });
    },
    async expireAsks(orgId) {
      return store.locked(orgId, async client => {
        const asks = (await client.query(`SELECT row FROM dispatcher_budget_asks WHERE org_id=$1
          AND state IN ('stopping','pending') AND expires_at_ms <= $2`, [orgId, clock()])).rows.map(r => r.row);
        for (const ask of asks) {
          await stopBudgetAsk(client, orgId, await executionRows(client, orgId, ask.attemptId), ask, 'expired', clock());
          await store.audit(client, orgId, { atMs: clock(), action: 'top-up-expired', askId: ask.id, attemptId: ask.attemptId });
        }
        return asks.length;
      });
    },
    async repairBinding(orgId, seatId, input, actor) {
      const request = BindingRepairRequestSchema.parse(input);
      return audited('binding-repair', orgId, actor, async client => {
        await requireIdentity(client, orgId, actor, '', true);
        const route = `/dispatcher/account-bindings/${seatId}/repairs`;
        const replay = await receipt(client, orgId, '', route, request);
        if (replay) return replay;
        if (!store.isReady(orgId)) reject('dispatch_unavailable', 503);
        const authority = RepairAuthoritySchema.parse(await readRepairAuthority(client, { orgId, seatId, request, nowMs: clock() }));
        await requireCollector(client, orgId, authority);
        if (authority.seat.seatId !== seatId) reject('schema_invalid', 422);
        const binding = await bindingRow(client, orgId, authority.seat);
        const leases = await seatLeases(client, orgId, seatId);
        const active = leases.filter(l => !['accepted','failed','cancelled','expired'].includes(l.attemptState));
        if (active.some(l => l.producers.includes(actor.pubkey))) reject('permission_denied', 403);
        const check = validateBindingRepairEvidence({ request, evidence: authority.evidence,
          seat: { ...authority.seat, accountId: binding.account_id, bindingRevision: binding.row.bindingRevision },
          accounts: authority.accounts, policyVersion: authority.policyVersion,
          activeLeaseSetHash: affectedLeaseSetHash(active), nowMs: clock() });
        if (!check.ok) {
          if (check.code !== 'account_subject_conflict') reject(check.code, check.status);
          for (const accountId of check.implicatedAccountIds) await client.query(`INSERT INTO dispatcher_account_freezes
            VALUES($1,$2,'account_subject_conflict',$3) ON CONFLICT(org_id,account_id) DO NOTHING`,
          [orgId, accountId, { evidenceId: check.evidenceId, seatId }]);
          await client.query('UPDATE dispatcher_account_bindings SET frozen=true WHERE org_id=$1 AND seat_id=$2', [orgId, seatId]);
          const result = { status: 409, body: { schemaVersion: 1, code: check.code, replayed: false } };
          await store.audit(client, orgId, { atMs: clock(), action: 'binding-conflict', actor: actor.pubkey, seatId, evidenceId: check.evidenceId });
          await recordReceipt(client, orgId, '', route, request, result, clock());
          return result;
        }
        const existing = (await client.query("SELECT id FROM dispatcher_account_binding_repairs WHERE org_id=$1 AND seat_id=$2 AND state='reconciling'",
          [orgId, seatId])).rows[0];
        if (existing) reject('repair_conflict');
        const repair = { id: randomUUID(), ...check.repair, request, actor: actor.pubkey, oldBindingRevision: binding.row.bindingRevision,
          newBindingRevision: null, affectedLeaseIds: active.map(l => l.id), createdAtMs: clock(), expiresAtMs: clock() + 1800_000,
          state: 'reconciling', reasons: [], credentialRevision: authority.seat.credentialRevision };
        await client.query('UPDATE dispatcher_account_bindings SET frozen=true WHERE org_id=$1 AND seat_id=$2', [orgId, seatId]);
        for (const lease of active) {
          const rows = await executionRows(client, orgId, lease.attemptId);
          rows.lease.stopReason = 'binding-repair';
          await fenceExecution(client, orgId, rows, 'binding-repair', clock());
          await client.query(`UPDATE dispatcher_budget_asks SET state='superseded',row=row || '{"state":"superseded"}'::jsonb
            WHERE org_id=$1 AND attempt_id=$2 AND state IN ('stopping','pending')`, [orgId, lease.attemptId]);
        }
        for (const charge of authority.uncertainCharges) {
          if (!leases.some(l => l.id === charge.leaseId)) reject('lease_set_changed');
          await client.query(`INSERT INTO dispatcher_binding_liabilities VALUES($1,$2,$3,'held',$4)
            ON CONFLICT(org_id,id) DO NOTHING`, [orgId, charge.id, charge.leaseId, charge]);
        }
        const unsettled = (await client.query(`SELECT id FROM dispatcher_binding_liabilities
          WHERE org_id=$1 AND lease_id=ANY($2::text[]) AND state='held'`, [orgId, leases.map(l => l.id)])).rows;
        if (!active.length && !authority.unaccountedUsage && !unsettled.length) await applyRepair(client, orgId, repair, binding);
        await client.query('INSERT INTO dispatcher_account_binding_repairs VALUES($1,$2,$3,$4,$5,$6)',
          [orgId, repair.id, seatId, repair.state, repair.expiresAtMs, repair]);
        const result = { status: repair.state === 'applied' ? 200 : 202, body: repairResponse(repair) };
        await recordReceipt(client, orgId, '', route, request, result, clock());
        await store.audit(client, orgId, { atMs: clock(), action: 'binding-repair', actor: actor.pubkey,
          requestHash: canonicalHash(request), repair, leaseDisposition: leases.map(l => ({ leaseId: l.id, charges: l.charges, holds: l.holds })) });
        return result;
      });
    },
    async reconcileRepair(orgId, repairId) {
      return store.locked(orgId, async client => {
        const repair = (await client.query('SELECT row FROM dispatcher_account_binding_repairs WHERE org_id=$1 AND id=$2',
          [orgId, repairId])).rows[0]?.row;
        if (!repair) reject('repair_missing', 404);
        if (repair.state !== 'reconciling') return repairResponse(repair);
        const leases = await seatLeases(client, orgId, repair.seatId);
        if (clock() >= repair.expiresAtMs) {
          repair.state = 'expired';
          repair.reasons = ['repair_expired'];
        } else {
          const authority = RepairAuthoritySchema.parse(await readRepairAuthority(client,
            { orgId, seatId: repair.seatId, request: repair.request, nowMs: clock() }));
          const binding = await bindingRow(client, orgId, authority.seat);
          const check = validateBindingRepairEvidence({ request: repair.request, evidence: authority.evidence,
            seat: { ...authority.seat, accountId: binding.account_id, bindingRevision: binding.row.bindingRevision },
            accounts: authority.accounts, policyVersion: authority.policyVersion,
            activeLeaseSetHash: repair.request.expectedAffectedLeaseSetHash, nowMs: clock() });
          const collector = await collectorAllowed(client, orgId, authority);
          const unexpected = leases.some(l => !repair.affectedLeaseIds.includes(l.id)
            && !['accepted','failed','cancelled','expired'].includes(l.attemptState));
          if (!check.ok || !collector || unexpected || authority.seat.credentialRevision !== repair.credentialRevision) {
            repair.state = 'conflicted';
            repair.reasons = [check.code || (unexpected ? 'lease_set_changed' : 'credential_changed')];
          } else {
            const unsettled = (await client.query(`SELECT id FROM dispatcher_binding_liabilities
              WHERE org_id=$1 AND lease_id=ANY($2::text[]) AND state='held'`, [orgId, leases.map(l => l.id)])).rows;
            const safe = repair.affectedLeaseIds.every(id => leases.some(l => l.id === id && l.usageSettled
              && l.stopProofId && ['accepted','failed','cancelled','expired'].includes(l.attemptState)));
            if (safe && !authority.unaccountedUsage && !unsettled.length) await applyRepair(client, orgId, repair, binding);
          }
        }
        await client.query('UPDATE dispatcher_account_binding_repairs SET state=$3,row=$4 WHERE org_id=$1 AND id=$2',
          [orgId, repair.id, repair.state, repair]);
        await store.audit(client, orgId, { atMs: clock(), action: 'binding-reconciled', repairId, state: repair.state,
          leaseDisposition: leases.map(l => ({ leaseId: l.id, holds: l.holds, stopProofId: l.stopProofId })) });
        return repairResponse(repair);
      });
    },
    async settleBinding(orgId, settlementId, actor) {
      return audited('binding-settlement', orgId, actor, async client => {
        await requireIdentity(client, orgId, actor, '', true);
        const evidence = await readSettlement(client, { orgId, settlementId });
        if (!evidence?.verified) reject('evidence_unverified', 422);
        const settlement = BindingSettlementSchema.parse(evidence.settlement);
        if (settlement.id !== settlementId) reject('evidence_unverified', 422);
        const hash = canonicalHash(settlement);
        const previous = (await client.query('SELECT evidence_hash FROM dispatcher_reconciliations WHERE org_id=$1 AND id=$2',
          [orgId, settlementId])).rows[0];
        if (previous) {
          if (previous.evidence_hash !== hash) reject('idempotency_conflict');
          return { replayed: true };
        }
        const leaseRow = (await client.query('SELECT attempt_id FROM dispatcher_leases WHERE org_id=$1 AND id=$2',
          [orgId, settlement.leaseId])).rows[0];
        if (!leaseRow) reject('lease_set_changed');
        const rows = await executionRows(client, orgId, leaseRow.attempt_id);
        if (!rows.fenced || !rows.generation.stopReceipt || !rows.generation.usageSettled) reject('attempt_conflict');
        if (rows.attempt.producerIdentityIds.includes(actor.pubkey)) reject('permission_denied', 403);
        const shadows = (await client.query(`SELECT id,row FROM dispatcher_binding_liabilities
          WHERE org_id=$1 AND lease_id=$2 AND state='held'`, [orgId, settlement.leaseId])).rows;
        if (settlement.settledHoldIds.some(id => !shadows.some(s => s.id === id))) reject('lease_set_changed');
        const keys = new Set([...rows.lease.charges, ...shadows.map(s => s.row)].map(windowKey));
        if (settlement.actualCharges.some(c => c.amount === null || c.confidence !== 'billed' || !keys.has(windowKey(c)))
          || new Set(settlement.actualCharges.map(windowKey)).size !== keys.size) reject('schema_invalid', 422);
        for (const event of settlement.events) {
          if (event.attemptId !== rows.attempt.id || event.generation > rows.attempt.generation
            || event.charges.some(c => c.confidence !== 'billed' || c.amount === null || !keys.has(windowKey(c)))
            || event.replacesEventId && !rows.attempt.usage.some(e => e.id === event.replacesEventId)) reject('evidence_unverified', 422);
          const previousEvent = (await client.query('SELECT row FROM dispatcher_usage WHERE org_id=$1 AND event_id=$2', [orgId, event.id])).rows[0]?.row;
          if (previousEvent && canonicalHash(previousEvent) !== canonicalHash(event)) reject('idempotency_conflict');
          if (!previousEvent) {
            await client.query('INSERT INTO dispatcher_usage VALUES($1,$2,$3,$4,$5,$6,$7)',
              [orgId, event.id, event.attemptId, event.accountId, event.requestId, event.generation, event]);
            rows.attempt.usage.push(event);
          }
        }
        rows.lease.actualCharges = settlement.actualCharges;
        rows.lease.holds = settlement.actualCharges.map(c => ({ accountId: c.accountId, windowId: c.windowId, unit: c.unit, amount: c.amount }));
        rows.lease.reflected = {};
        rows.lease.revision++;
        await saveExecution(client, orgId, rows);
        await client.query("UPDATE dispatcher_binding_liabilities SET state='settled' WHERE org_id=$1 AND id=ANY($2::text[])",
          [orgId, settlement.settledHoldIds]);
        await client.query('INSERT INTO dispatcher_reconciliations VALUES($1,$2,$3,$4)', [orgId, settlementId, hash, settlement]);
        await store.audit(client, orgId, { atMs: clock(), action: 'binding-settlement', actor: actor.pubkey,
          settlementId, evidenceRef: settlement.evidenceRef, actualCharges: settlement.actualCharges });
        return { replayed: false };
      });
    },
  };
}

export function affectedLeaseSetHash(leases) {
  return canonicalHash(leases.map(l => ({ id: l.id, revision: l.revision })).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

async function collectorAllowed(client, orgId, authority) {
  const row = (await client.query('SELECT kind,revoked_at FROM identities WHERE org_id=$1 AND pubkey=$2',
    [orgId, authority.evidence.collectorPubkey])).rows[0];
  return authority.collectorAuthorized && row?.kind === 'tool' && row.revoked_at == null
    && authority.evidence.machine === authority.seat.machine;
}

async function requireCollector(client, orgId, authority) {
  if (!await collectorAllowed(client, orgId, authority)) reject('evidence_unverified', 422);
}

async function bindingRow(client, orgId, seat) {
  await client.query(`INSERT INTO dispatcher_account_bindings VALUES($1,$2,1,$3,false,$4)
    ON CONFLICT(org_id,seat_id) DO NOTHING`, [orgId, seat.seatId, seat.accountId, { bindingRevision: seat.bindingRevision, history: [] }]);
  return (await client.query('SELECT * FROM dispatcher_account_bindings WHERE org_id=$1 AND seat_id=$2', [orgId, seat.seatId])).rows[0];
}

async function seatLeases(client, orgId, seatId) {
  const result = await client.query(`SELECT l.row,a.state,a.row AS attempt,g.row AS generation
    FROM dispatcher_leases l JOIN dispatcher_attempts a ON a.org_id=l.org_id AND a.id=l.attempt_id
    JOIN dispatcher_attempt_generations g ON g.org_id=a.org_id AND g.attempt_id=a.id AND g.generation=a.generation
    WHERE a.org_id=$1 AND a.row->'candidate'->>'seatId'=$2`, [orgId, seatId]);
  return result.rows.map(r => ({ ...r.row, attemptState: r.state, producers: r.attempt.producerIdentityIds, usageSettled: r.generation.usageSettled }));
}

async function applyRepair(client, orgId, repair, binding) {
  repair.state = 'applied';
  repair.newBindingRevision = `binding-${randomUUID()}`;
  const row = { bindingRevision: repair.newBindingRevision,
    history: [...binding.row.history, { accountId: binding.account_id, bindingRevision: binding.row.bindingRevision, repairId: repair.id }] };
  await client.query(`UPDATE dispatcher_account_bindings SET account_id=$3,revision=revision+1,frozen=false,row=$4
    WHERE org_id=$1 AND seat_id=$2`, [orgId, repair.seatId, repair.toAccountId, row]);
}

function repairResponse(repair) {
  return { schemaVersion: 1, repairId: repair.id, state: repair.state, seatId: repair.seatId,
    oldBindingRevision: repair.oldBindingRevision, newBindingRevision: repair.newBindingRevision,
    fromAccountId: repair.fromAccountId, toAccountId: repair.toAccountId, affectedLeaseIds: repair.affectedLeaseIds,
    expiresAtMs: repair.expiresAtMs, reasons: repair.reasons, replayed: false };
}
