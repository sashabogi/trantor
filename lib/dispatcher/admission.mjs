import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { SnapshotSchema, PolicySchema, WorkCardSchema, DecisionSchema, ChargeSchema } from './schemas.mjs';
import { canonicalHash, canonicalJson, createSnapshot, verifySnapshot, hashDecision } from './snapshot.mjs';
import { verifyPolicy, projectMode } from './policy.mjs';
import { plan } from './planner.mjs';
import { canonicalResource, conflictingResources } from './resources.mjs';
import { admitCharges } from './accounts.mjs';
import { heldLiability } from './spend.mjs';
import { CREW_ADAPTER_VERSION, LaunchInputSchema } from './harness/contract.mjs';
import { DispatcherStoreError } from './store.mjs';
import { blockingBreakers } from './breakers.mjs';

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
  launch: LaunchInputSchema.omit({ launchToken: true, generation: true, attemptId: true }),
  producerIdentityIds: z.array(text).min(1), orchestrator: z.boolean(),
});

export function reject(code, status = 409, resource = null, retryAtMs = null) {
  const error = new DispatcherStoreError(code, status);
  error.reasons = [{ code, resource, retryAtMs }];
  throw error;
}

export async function requireIdentity(client, orgId, actor, project, financial = false, producers = []) {
  const identity = (await client.query('SELECT * FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, actor.pubkey])).rows[0];
  if (!identity || identity.revoked_at != null) reject('permission_denied', 403);
  if (financial) {
    if (identity.kind !== 'human' || identity.scopes['*'] !== 'owner' || producers.includes(identity.pubkey)) {
      reject('permission_denied', 403);
    }
  } else if (!['write', 'approver', 'owner'].includes(identity.scopes[project])
    && !['write', 'approver', 'owner'].includes(identity.scopes['*'])) reject('permission_denied', 403);
  return identity;
}

export async function activeLeases(client, orgId) {
  return (await client.query("SELECT row FROM dispatcher_leases WHERE org_id=$1 AND state IN ('held','quarantined','reconciled')",
    [orgId])).rows.map(row => row.row);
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
      for (const charge of lease.charges) {
        if (windowKey(charge) !== key) continue;
        const reflected = ledger.reflection.find(row => row.attemptId === lease.attemptId)?.amount || 0;
        const held = lease.holds?.find(row => windowKey(row) === key)?.amount ?? charge.maxLiability;
        window.heldLiability += Math.max(0, held - Math.max(0, reflected - (lease.reflected?.[key] || 0)));
      }
    }
  }
  return accounts;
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
  const result = admitCharges({ accounts, charges, policy: authority.policy, nowMs, orchestrator: authority.orchestrator });
  if (!result.admit) reject('budget_deferred', 429, result.reasons.join(','));
}

export function createAdmission({ store, readAuthority, clock = Date.now }) {
  return {
    readAuthority,
    async dispatch(orgId, input, actor) {
      const request = DispatchRequestSchema.parse(input);
      const requestHash = canonicalHash(request);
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
        const { decision, snapshot } = await decisionFor(client, orgId, request);
        const assignment = decision.assignments.find(a => a.project === request.project && a.card === request.card);
        if (!assignment?.candidate || assignment.cardRevision !== request.cardRevision) reject('decision_stale');
        const authority = AdmissionAuthoritySchema.parse(await readAuthority(client, { orgId, request, actor, nowMs }));
        checkAuthority(authority, request, snapshot, decision);
        const candidate = assignment.candidate;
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
        const accounts = ledgerAccounts(authority, leases);
        const charges = boundedCharges(assignment.estimates, authority);
        if (account.windows.some(window => !charges.some(c => c.accountId === account.id
          && c.windowId === window.id && c.unit === window.unit))) reject('snapshot_stale');
        ensureBudget(authority, accounts, charges, nowMs);
        const current = { ...authority.snapshot, asOfMs: nowMs, accounts,
          claims: [...new Map([...authority.snapshot.claims, ...claims].map(c => [c.id, c])).values()],
          readyQueue: authority.snapshot.readyQueue.filter(card => !live.some(a => a.project === card.project && a.card === card.card)),
          schedulingCounters: { ...counters.row, admissions: Number(counters.admissions), schedulingRevision: Number(counters.revision) } };
        delete current.id;
        delete current.hash;
        const arbitration = plan({ snapshot: createSnapshot(current), policy: authority.policy, cards: current.readyQueue });
        const next = arbitration.assignments.find(a => a.candidate);
        if (!next || next.project !== request.project || next.card !== request.card || next.candidate.id !== candidate.id
          || canonicalJson(next.estimates) !== canonicalJson(assignment.estimates)) reject('schedule_changed');
        const attemptId = randomUUID(), leaseId = randomUUID(), launchToken = randomUUID();
        const requests = assignment.claims.map(canonicalResource);
        const manifest = authority.launch.manifest.map(r => canonicalResource({ ...r, repoId: authority.launch.repoId || null }));
        if (canonicalJson(manifest) !== canonicalJson(requests.filter(r => ['file', 'tree'].includes(r.kind)))) reject('claims_invalid', 422);
        const launch = LaunchInputSchema.parse({ ...authority.launch, attemptId, generation: 1, launchToken });
        if (launch.accountBindingRef !== authority.binding.revision || launch.host !== candidate.machine
          || launch.project !== request.project) reject('account_binding_changed');
        const attempt = { schemaVersion: 1, id: attemptId, project: request.project, card: request.card,
          cardRevision: request.cardRevision, decisionId: decision.id, leaseId, generation: 1,
          idempotencyKey: request.idempotencyKey, requestHash, launchToken, producerIdentityIds: authority.producerIdentityIds,
          candidate, actualModel: null, actualEffort: null, state: 'reserved', createdAtMs: nowMs,
          startedAtMs: null, endedAtMs: null, failure: null, turns: [], usage: [], baseSha: launch.baseSha,
          artifact: null, acceptance: null, swapCount: 0, parentAttemptId: null };
        const lease = { schemaVersion: 1, id: leaseId, attemptId, generation: 1, revision: 1,
          accountBindingRevision: authority.binding.revision, charges,
          claims: requests.map(r => ({ ...r, id: randomUUID(), attemptId, generation: 1, state: 'held' })),
          state: 'held', acquiredAtMs: nowMs, lastBeatMs: null, expiresAtMs: nowMs + authority.policy.leaseSilenceMs,
          stopReason: null, stopProofId: null, actualCharges: [], unresolvedLiability: [],
          holds: charges.map(c => ({ accountId: c.accountId, windowId: c.windowId, unit: c.unit, amount: c.maxLiability })),
          reflected: {}, beatSequence: -1 };
        await persistAttempt(client, orgId, attempt, lease, { launch, processIdentity: null,
          heartbeatSequence: -1, stopProof: null, usageSettled: false, policyVersion: authority.policy.version });
        await enqueue(client, orgId, attempt, 'launch', launch, nowMs);
        const updated = structuredClone(counters.row);
        updated.admissions = Number(counters.admissions) + 1;
        for (const counter of updated.accounts) if (counter.accountId === candidate.accountId) {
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
  };
}
