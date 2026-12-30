import { z } from 'zod';
import { prepareBoardProjection, applyBoardProjection, boardChangeVersion, currentRegistryHash } from './board-bridge.mjs';
import { createRolloutOperations, createShadowScheduler, RolloutApprovalSchema, validateRolloutApproval, rolloutPolicyHash } from './rollout.mjs';
import { AccountSchema, MachineSchema, SeatSchema, ModelEvidenceSchema, FitnessCellSchema,
  ProjectScheduleSchema, WorkCardSchema, PolicySchema } from './schemas.mjs';
import { createAdmission, createFinancialOperations, AdmissionAuthoritySchema, WindowLedgerSchema,
  RepairAuthoritySchema, BindingSettlementSchema, ReplacementAuthoritySchema, requireIdentity,
  storedScopeAllows, reject } from './admission.mjs';
import { createExecutor, executionRows, KillSchema } from './executor.mjs';
import { canonicalHash, canonicalJson, currentEvidence, buildStoredSnapshot, verifySnapshot, projectSnapshot } from './snapshot.mjs';
import { verifyPolicy } from './policy.mjs';
import { CREW_ADAPTER_VERSION } from './harness/contract.mjs';
import { taskFromRow } from '../store-pg.mjs';
import { fenceExecution } from './executor.mjs';
import { createVerifier } from './verifier.mjs';
import { plan } from './planner.mjs';
import { newRegister, ingestEvent, resolveUsage } from './spend.mjs';
import { MINUTE_MS, publishRates, forecastToReset, initialPacingState, pacingHysteresis,
  lowBalanceWarning, weeklyProposal, weeklyRunMs, isoWeekOf, evidenceDates, dailyTotalsFromReceipts } from './forecast.mjs';

const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const LaunchAuthoritySchema = AdmissionAuthoritySchema.pick({ adapter: true, launch: true,
  producerIdentityIds: true, orchestrator: true }).extend({ project: text, card: integer.min(1),
  cardRevision: integer, candidateId: text });
// served by dispatcher_audit_action_recent; exported so its plan is tested against a large log (#15196)
export const PACING_PREVIOUS_SQL = `SELECT row FROM dispatcher_audit WHERE org_id=$1
  AND row->>'action'='pacing-sample' AND row->>'accountId'=$2 ORDER BY at_ms DESC LIMIT 1`;
export const DrillSpecSchema = z.strictObject({ id: text, project: text, kind: z.enum(['manual', 'command']),
  registryHash: text, probeIds: z.array(text), machine: text, argv: z.array(text),
  environment: z.record(text, text), timeoutMs: integer.min(1), evidenceRequirements: z.array(text) });
export const EvidenceSchemas = {
  account: AccountSchema, machine: MachineSchema, seat: SeatSchema, model: ModelEvidenceSchema,
  fitness: FitnessCellSchema, projectSchedule: ProjectScheduleSchema, ledger: WindowLedgerSchema,
  launch: LaunchAuthoritySchema, repair: RepairAuthoritySchema.omit({ collectorAuthorized: true, policyVersion: true }),
  settlement: BindingSettlementSchema, replacement: ReplacementAuthoritySchema,
  drill: DrillSpecSchema,
  promotion: z.strictObject({ policyHash: text, result: z.literal('pass'), approvalId: text,
    drills: z.array(z.strictObject({ id: text, result: z.literal('pass'), evidenceRef: text })),
    rollout: RolloutApprovalSchema }),
};
const sources = { account: ['balances'], ledger: ['balances', 'attempt-receipt'], machine: ['machine-beat', 'machine-beats'],
  seat: ['machine-beat', 'machine-beats', 'presence'], model: ['machine-beat', 'machine-beats', 'presence', 'discovery-catalog'], fitness: ['acceptance'], projectSchedule: ['owner'],
  launch: ['adapter-record'], repair: ['collector'], settlement: ['adapter-record'],
  replacement: ['adapter-record'], drill: ['owner'], promotion: ['owner'] };
export const RegisterEvidenceSchema = z.strictObject({ kind: z.enum(Object.keys(EvidenceSchemas)), id: text,
  expectedRevision: integer.optional(), source: z.enum(['balances', 'attempt-receipt', 'machine-beat', 'machine-beats', 'presence', 'discovery-catalog', 'adapter-record', 'acceptance', 'collector', 'owner']),
  sourceRef: text, observedAtMs: integer, expiresAtMs: integer, record: z.json() });
export const BridgeGrantSchema = z.strictObject({ grantId: text, scope: z.literal('org'),
  kinds: z.array(z.enum(['account-window', 'machine', 'seat', 'model', 'card'])).min(1).max(5),
  sources: z.array(z.enum(['balances', 'machine-beats', 'presence', 'discovery-catalog', 'board'])).min(1).max(5),
  expiresAtMs: integer.nullable().optional(), revoked: z.boolean() });

async function evidenceActor(client, orgId, actor, request, nowMs) {
  if (!actor?.grant) {
    await requireRole(client, orgId, actor, '*', ['owner'], true);
    if (request.expectedRevision === undefined) reject('schema_invalid', 422);
    return { approvedBy: actor.pubkey, grantId: null };
  }
  const { grant: grantId } = z.strictObject({ grant: text }).parse(actor);
  const grant = (await client.query('SELECT * FROM dispatcher_bridge_grants WHERE org_id=$1 AND grant_id=$2',
    [orgId, grantId])).rows[0];
  const kind = ['account', 'ledger'].includes(request.kind) ? 'account-window' : request.kind;
  if (!grant || grant.revoked_at_ms != null || grant.expires_at_ms != null && Number(grant.expires_at_ms) <= nowMs
    || grant.row.scope !== 'org' || !grant.row.kinds.includes(kind) || !grant.row.sources.includes(request.source)) reject('permission_denied', 403);
  await requireRole(client, orgId, { pubkey: grant.approved_by }, '*', ['owner'], true);
  return { approvedBy: grant.approved_by, grantId };
}

const ROUTINE_BEAT_KINDS = new Set(['machine', 'seat']);

function observationContent(kind, row) {
  const record = structuredClone(row);
  const observations = kind === 'account' ? record.windows.map(window => window.remaining)
    : kind === 'machine' ? [record.health]
      : kind === 'model' ? [record.catalog, record.entitlement, record.invocation] : [];
  for (const observation of observations) delete observation.receivedAtMs;
  return record;
}

function beatContent(kind, row) {
  const record = observationContent(kind, row);
  if (kind === 'machine') {
    record.health.observedAtMs = record.health.observedAtMs === null ? null : 'beat';
    delete record.health.sourceRevision;
  } else if (kind === 'seat') {
    record.lastBeatMs = record.lastBeatMs === null ? null : 'beat';
  }
  return record;
}

function replayMatches(kind, previous, record) {
  const prior = observationContent(kind, previous.row);
  if (kind === 'seat' && prior.lastBeatMs !== null && record.lastBeatMs === Number(previous.observed_at_ms)) {
    prior.lastBeatMs = Number(previous.observed_at_ms);
  }
  return canonicalHash(prior) === canonicalHash(observationContent(kind, record));
}

export async function requireRole(client, orgId, actor, project, roles, wildcardOnly = false) {
  const identity = (await client.query('SELECT * FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, actor.pubkey])).rows[0];
  if (!identity || identity.revoked_at != null || !storedScopeAllows(identity, project, roles, wildcardOnly)) reject('permission_denied', 403);
  return identity;
}

export function createDispatcherOperations({ durableStore, orgId: configuredOrg, adapters = new Map(), clock = Date.now, source = '', advisorWorld,
  evidenceSources, diagnostics, dispatcherBridgeGrant = process.env.RELAY_DISPATCHER_BRIDGE_GRANT || null }) {
  const store = durableStore.createDispatcherStore();
  function prepareEvidence(input) {
    const request = RegisterEvidenceSchema.parse(input);
    const record = EvidenceSchemas[request.kind].parse(request.record);
    if (!sources[request.kind].includes(request.source) || request.observedAtMs > clock()
      || request.expiresAtMs <= clock() || request.expiresAtMs <= request.observedAtMs) reject('evidence_unverified', 422);
    return { request, record };
  }
  async function registerEvidenceWithClient(client, orgId, { request, record }, actor) {
    const nowMs = clock();
    const { approvedBy, grantId } = await evidenceActor(client, orgId, actor, request, nowMs);
    if (request.expiresAtMs <= nowMs) reject('evidence_unverified', 422);
    const previous = (await client.query(`SELECT * FROM dispatcher_evidence WHERE org_id=$1 AND kind=$2 AND id=$3
      ORDER BY revision DESC LIMIT 1`, [orgId, request.kind, request.id])).rows[0];
    const previousRevision = Number(previous?.revision || 0);
    if (request.expectedRevision !== undefined && previousRevision !== request.expectedRevision) reject('evidence_stale');
    if (record.id !== undefined && record.id !== request.id) reject('schema_invalid', 422);
    if (grantId && previous) {
      if (request.observedAtMs < Number(previous.observed_at_ms)) reject('evidence_stale');
      if (request.observedAtMs === Number(previous.observed_at_ms)) {
        if (previous.grant_id !== grantId || previous.registered_by !== approvedBy || previous.source !== request.source
          || previous.source_ref !== request.sourceRef
          || !replayMatches(request.kind, previous, record)) reject('evidence_conflict');
        return { id: request.id, revision: previousRevision, replayed: true };
      }
    }
    if (previous && ROUTINE_BEAT_KINDS.has(request.kind)
      && request.observedAtMs > Number(previous.observed_at_ms)
      && previous.grant_id === grantId && previous.registered_by === approvedBy && previous.source === request.source
      && canonicalHash(beatContent(request.kind, previous.row)) === canonicalHash(beatContent(request.kind, record))) {
      // Refresh freshness in place without adding a revision or audit row; keep seat's initial lastBeatMs for calibration (#15199).
      if (request.kind === 'machine') {
        await client.query(`UPDATE dispatcher_evidence
          SET source_ref=$5,observed_at_ms=$6,expires_at_ms=$7,registered_at_ms=$8,hash=$9,row=$10
          WHERE org_id=$1 AND kind=$2 AND id=$3 AND revision=$4`,
        [orgId, request.kind, request.id, previousRevision, request.sourceRef, request.observedAtMs,
          request.expiresAtMs, nowMs, canonicalHash(record), record]);
      } else {
        await client.query(`UPDATE dispatcher_evidence
          SET source_ref=$5,observed_at_ms=$6,expires_at_ms=$7,registered_at_ms=$8
          WHERE org_id=$1 AND kind=$2 AND id=$3 AND revision=$4`,
        [orgId, request.kind, request.id, previousRevision, request.sourceRef, request.observedAtMs,
          request.expiresAtMs, nowMs]);
      }
      return grantId ? { id: request.id, revision: previousRevision, replayed: true } : { id: request.id, revision: previousRevision };
    }
    if (request.kind === 'launch' && record.adapter.version !== CREW_ADAPTER_VERSION) reject('adapter_unqualified', 422);
    if (request.kind === 'promotion') {
      if (record.approvalId !== request.id) reject('evidence_unverified', 422);
      const validated = await validateRolloutApproval(client, orgId, record);
      await store.audit(client, orgId, { action: 'rollout-approved', atMs: clock(), actor: actor.pubkey,
        approvalId: request.id, approvalHash: canonicalHash(record), ...validated });
    }
    const revision = previousRevision + 1;
    await client.query(`INSERT INTO dispatcher_evidence
      (org_id,kind,id,revision,source,source_ref,observed_at_ms,expires_at_ms,registered_by,registered_at_ms,hash,row,grant_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
      [orgId, request.kind, request.id, revision, request.source, request.sourceRef, request.observedAtMs,
        request.expiresAtMs, approvedBy, nowMs, canonicalHash(record), record, grantId]);
    if (request.kind === 'ledger') await client.query(`INSERT INTO dispatcher_window_balances VALUES($1,$2,$3,$4,$5)
      ON CONFLICT(org_id,account_id,window_id) DO UPDATE SET revision=EXCLUDED.revision,row=EXCLUDED.row`,
    [orgId, record.accountId, record.windowId, revision, record]);
    await client.query(`INSERT INTO dispatcher_authority_state(org_id,revision) VALUES($1,1)
      ON CONFLICT(org_id) DO UPDATE SET revision=dispatcher_authority_state.revision+1`, [orgId]);
    await store.audit(client, orgId, { action: 'evidence-registered', actor: approvedBy, approvedBy, grantId, atMs: nowMs,
      kind: request.kind, id: request.id, revision, source: request.source, sourceRef: request.sourceRef, hash: canonicalHash(record) });
    return grantId ? { id: request.id, revision, replayed: false } : { id: request.id, revision };
  }
  const configuredGrant = text.nullable().parse(dispatcherBridgeGrant);
  const bridgeBinding = async (client, orgId, nowMs) => {
    const active = (await client.query(`SELECT grant_id FROM dispatcher_bridge_grants
      WHERE org_id=$1 AND revoked_at_ms IS NULL AND (expires_at_ms IS NULL OR expires_at_ms>$2)
      AND ($3::text IS NULL OR grant_id=$3) ORDER BY grant_id`,
    [orgId, nowMs, configuredGrant])).rows;
    if (active.length === 1) return { grant: active[0].grant_id, degraded: [] };
    return { grant: null, degraded: [active.length ? 'bridge_grant_ambiguous' : 'bridge_grant_missing'] };
  };
  const snapshot = async (client, orgId, nowMs) => {
    const binding = await bridgeBinding(client, orgId, nowMs);
    return buildStoredSnapshot(client, orgId, nowMs, binding.degraded, diagnostics);
  };
  const evidence = async (client, orgId, kind, id) => {
    const record = (await currentEvidence(client, orgId, clock())).find(e => e.kind === kind && e.id === id);
    if (!record) reject(`${kind}_unknown`, 503);
    return EvidenceSchemas[kind].parse(record.row);
  };
  const readAdvice = async (client, { orgId, request }) => {
    if (request.snapshotId) {
      const snapshotRow = (await client.query('SELECT row FROM dispatcher_snapshots WHERE org_id=$1 AND id=$2', [orgId, request.snapshotId])).rows[0];
      if (!snapshotRow) reject('snapshot_gone', 410);
      const snapshot = verifySnapshot(snapshotRow.row);
      const policy = verifyPolicy((await client.query('SELECT row FROM dispatcher_policies WHERE org_id=$1 AND version=$2',
        [orgId, snapshot.policyVersion])).rows[0]?.row);
      return { snapshot, policy };
    }
    return snapshot(client, orgId, clock());
  };
  const readAuthority = async (client, { orgId, request }) => {
    const authority = await snapshot(client, orgId, clock());
    const card = authority.snapshot.readyQueue.find(c => c.project === request.project && c.card === request.card);
    if (!card) reject('card_stale');
    const records = await currentEvidence(client, orgId, clock());
    const decision = request.decisionId ? (await client.query('SELECT row FROM dispatcher_decisions WHERE org_id=$1 AND id=$2 AND project=$3',
      [orgId, request.decisionId, request.project])).rows[0]?.row : null;
    const active = (await client.query(`SELECT row FROM dispatcher_attempts WHERE org_id=$1 AND project=$2 AND card=$3
      AND state NOT IN ('accepted','failed','cancelled','expired')`, [orgId, request.project, request.card])).rows[0]?.row;
    const candidate = decision?.assignments.find(a => a.project === card.project && a.card === card.card)?.candidate || active?.candidate;
    if (!candidate) reject('decision_stale');
    if (!adapters.has(candidate.machine)) reject('adapter_unavailable', 503);
    const launchRecord = records.filter(e => e.kind === 'launch').map(e => LaunchAuthoritySchema.parse(e.row))
      .find(e => e.project === card.project && e.card === card.card && e.cardRevision === card.revision && e.candidateId === candidate.id);
    if (!launchRecord || launchRecord.adapter.version !== CREW_ADAPTER_VERSION) reject('launch_unknown', 503);
    const binding = (await client.query('SELECT account_id,frozen,row FROM dispatcher_account_bindings WHERE org_id=$1 AND seat_id=$2',
      [orgId, candidate.seatId])).rows[0];
    if (!binding) reject('account_binding_changed');
    return AdmissionAuthoritySchema.parse({ ...authority, card,
      binding: { accountId: binding.account_id, revision: binding.row.bindingRevision, frozen: binding.frozen },
      windowLedgers: records.filter(e => e.kind === 'ledger').map(e => WindowLedgerSchema.parse(e.row)),
      adapter: launchRecord.adapter, launch: launchRecord.launch,
      producerIdentityIds: launchRecord.producerIdentityIds, orchestrator: launchRecord.orchestrator });
  };
  const readRepairAuthority = async (client, { orgId, seatId, request }) => {
    const record = await evidence(client, orgId, 'repair', request.identityEvidenceId);
    if (record.seat.seatId !== seatId) reject('evidence_unverified', 422);
    const collector = (await client.query(`SELECT machine FROM dispatcher_collectors
      WHERE org_id=$1 AND pubkey=$2 AND revoked_at_ms IS NULL`, [orgId, record.evidence.collectorPubkey])).rows[0];
    const current = (await client.query('SELECT policy_version FROM dispatcher_authority_state WHERE org_id=$1', [orgId])).rows[0];
    return RepairAuthoritySchema.parse({ ...record, policyVersion: current?.policy_version,
      collectorAuthorized: collector?.machine === record.seat.machine });
  };
  const readSettlement = async (client, { orgId, settlementId }) => {
    const settlement = await evidence(client, orgId, 'settlement', settlementId);
    const lease = (await client.query('SELECT attempt_id FROM dispatcher_leases WHERE org_id=$1 AND id=$2', [orgId, settlement.leaseId])).rows[0];
    if (!lease) reject('evidence_unverified', 422);
    const rows = await executionRows(client, orgId, lease.attempt_id);
    if (!rows.generation.stopReceipt?.stopProof || !rows.generation.usageSettled) reject('evidence_unverified', 422);
    for (const event of settlement.events) {
      const stored = (await client.query('SELECT row FROM dispatcher_usage WHERE org_id=$1 AND event_id=$2', [orgId, event.id])).rows[0]?.row;
      if (!stored || canonicalJson(stored) !== canonicalJson(event)) reject('evidence_unverified', 422);
    }
    return { verified: true, settlement };
  };
  const readReplacement = async (client, { orgId, previousAttemptId, candidate }) => {
    const record = await evidence(client, orgId, 'replacement', previousAttemptId);
    const rows = await executionRows(client, orgId, previousAttemptId);
    if (!rows.generation.stopProof || !rows.generation.usageSettled || !rows.generation.stopReceipt?.recovery
      || rows.generation.checkpointRef !== record.checkpointRef || record.targetMachine !== candidate.machine) reject('handoff_unresolved');
    return record;
  };
  const admission = createAdmission({ store, readAuthority, readReplacement, clock });
  const executor = createExecutor({ store, readAuthority, clock, adapterFor: candidate => {
    const adapter = adapters.get(candidate.machine);
    if (!adapter) reject('adapter_unavailable', 503);
    return adapter;
  } });
  const finance = createFinancialOperations({ store, readAuthority, readRepairAuthority, readSettlement, clock });
  const verifier = createVerifier({ store, evidence, clock });
  let projectedBoard = null;
  let discardedBoardTicks = 0;
  const service = {
    store, admission, executor, finance, verifier, readAuthority, readAdvice, readRepairAuthority, readSettlement, readReplacement, evidence,
    orgId(auth) { return auth?.identity?.orgId && auth.identity.orgId !== configuredOrg ? null : configuredOrg; },
    projectDecision(decision, auth) {
      const identity = auth.identity;
      const assignments = decision.assignments.filter(a => storedScopeAllows(identity, a.project, ['read', 'write', 'approver', 'owner']));
      const waiting = decision.waiting.filter(a => storedScopeAllows(identity, a.project, ['read', 'write', 'approver', 'owner']));
      const visible = { ...decision, assignments, waiting, explanation: [], expectedWallMs: null,
        expectedSpend: assignments.flatMap(a => a.estimates), snapshotHash: canonicalHash({ snapshotId: decision.snapshotId, assignments, waiting }) };
      return visible;
    },
    async registerCard(orgId, input, actor) {
      const request = z.strictObject({ card: WorkCardSchema, expectedRevision: integer.nullable() }).parse(input);
      if (request.card.depsBasis === 'board') reject('board_projection_only');
      return store.locked(orgId, async client => {
        await requireIdentity(client, orgId, actor, request.card.project);
        const task = (await client.query('SELECT * FROM tasks WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, request.card.card])).rows[0];
        if (!task || task.project !== request.card.project) reject('card_missing', 404);
        const previous = (await client.query('SELECT revision FROM dispatcher_cards WHERE org_id=$1 AND project=$2 AND card=$3',
          [orgId, task.project, request.card.card])).rows[0];
        if ((previous ? Number(previous.revision) : null) !== request.expectedRevision) reject('card_stale');
        if (previous) reject('card_already_managed');
        if (request.card.revision !== 0 || request.card.readySinceMs !== null
          || request.card.difficulty !== task.difficulty || request.card.drill !== task.extra?.drill
          || canonicalJson(request.card.deps) !== canonicalJson((task.deps || []).map(card => ({ project: task.project, card })))) reject('card_stale');
        await client.query('INSERT INTO dispatcher_cards VALUES($1,$2,$3,0,$4,NULL,$5)',
          [orgId, task.project, request.card.card, task.status, request.card]);
        await client.query("SELECT set_config('trantor.dispatcher_card_write','on',true)");
        await client.query("UPDATE tasks SET extra=extra || '{\"dispatcherRevision\":0}'::jsonb WHERE org_id=$1 AND id=$2", [orgId, request.card.card]);
        await client.query('UPDATE dispatcher_authority_state SET revision=revision+1 WHERE org_id=$1', [orgId]);
        await store.audit(client, orgId, { action: 'card-registered', actor: actor.pubkey, atMs: clock(), card: request.card.card });
        return { card: request.card.card, revision: 0 };
      });
    },
    async mutateCard(orgId, input, actor) {
      const request = z.object({ id: integer.min(1), expectedRevision: integer, status: z.enum(['todo','doing','testing','failed','done','blocked','stale']).optional(),
        title: text.optional(), note: text.optional(), by: text.optional(), assignee: text.optional(),
        drill: text.optional(), deps: z.array(integer.min(1)).optional(), difficulty: z.enum(['easy','medium','hard']).optional(),
        executionAttemptId: text.optional(), generation: integer.min(1).optional(), launchToken: text.optional(),
        live: z.object({ at: integer, where: text, sha: text }).optional(),
        acceptanceId: text.optional() }).strict().parse(input);
      return store.locked(orgId, async client => {
        const task = (await client.query('SELECT * FROM tasks WHERE org_id=$1 AND id=$2 FOR UPDATE', [orgId, request.id])).rows[0];
        if (!task) reject('card_missing', 404);
        await requireIdentity(client, orgId, actor, task.project);
        const managed = (await client.query('SELECT * FROM dispatcher_cards WHERE org_id=$1 AND project=$2 AND card=$3',
          [orgId, task.project, request.id])).rows[0];
        if (!managed || managed.row.depsBasis === 'board' || Number(managed.revision) !== request.expectedRevision) reject('card_stale');
        const active = (await client.query(`SELECT id FROM dispatcher_attempts WHERE org_id=$1 AND project=$2 AND card=$3
          AND state NOT IN ('accepted','failed','cancelled','expired')`, [orgId, task.project, request.id])).rows;
        for (const { id } of active) {
          const rows = await executionRows(client, orgId, id);
          if (rows.attempt.producerIdentityIds.includes(actor.pubkey)
            && (request.executionAttemptId !== id || request.generation !== rows.attempt.generation
              || request.launchToken !== rows.attempt.launchToken || rows.fenced)) reject('attempt_conflict');
        }
        if (request.executionAttemptId && !active.some(a => a.id === request.executionAttemptId)) reject('attempt_conflict');
        if (request.status === 'done') {
          const acceptance = (await client.query(`SELECT a.row FROM dispatcher_acceptances a JOIN dispatcher_attempts t
            ON t.org_id=a.org_id AND t.id=a.attempt_id JOIN dispatcher_verification_jobs j ON j.org_id=a.org_id AND j.id=a.job_id
            WHERE a.org_id=$1 AND a.id=$2 AND t.project=$3 AND t.card=$4 AND j.state='passed' AND t.state='accepted'`,
          [orgId, request.acceptanceId || '', task.project, request.id])).rows[0]?.row;
          if (!acceptance || acceptance.result !== 'pass' || acceptance.cardRevision !== request.expectedRevision) reject('acceptance_required');
        }
        const card = WorkCardSchema.parse(managed.row);
        if (request.drill !== undefined) card.drill = request.drill;
        if (request.difficulty !== undefined) card.difficulty = request.difficulty;
        if (request.deps !== undefined) card.deps = [...new Set(request.deps)].map(card => ({ project: task.project, card }));
        const relevant = canonicalJson({ ...card, revision: 0, readySinceMs: null }) !== canonicalJson({ ...managed.row, revision: 0, readySinceMs: null })
          || request.assignee !== undefined && request.assignee !== task.assignee;
        if (relevant) {
          card.revision++;
          for (const { id } of active) await fenceExecution(client, orgId, await executionRows(client, orgId, id), 'card-changed', clock());
        }
        const status = request.status || task.status;
        const readySinceMs = relevant || !['todo','doing','testing'].includes(status) ? null : managed.ready_since_ms == null ? null : Number(managed.ready_since_ms);
        card.readySinceMs = readySinceMs;
        const extra = { ...task.extra, dispatcherRevision: card.revision, drill: card.drill };
        if (status !== task.status) {
          delete extra.live;
          if (status === 'done') extra.doneAt = clock();
          else delete extra.doneAt;
        }
        if (request.live) {
          if (task.status !== 'done' || status !== 'done') reject('card_stale');
          extra.live = request.live;
        }
        if (request.note) extra.log = [...extra.log || [], { by: actor.pubkey, ts: clock(), text: request.note }].slice(-40);
        if (request.acceptanceId) extra.acceptanceId = request.acceptanceId;
        actor.checkOrchestrator?.();
        await client.query(`UPDATE dispatcher_cards SET revision=$4,status=$5,ready_since_ms=$6,row=$7 WHERE org_id=$1 AND project=$2 AND card=$3`,
          [orgId, task.project, request.id, card.revision, status, readySinceMs, card]);
        await client.query("SELECT set_config('trantor.dispatcher_card_write','on',true)");
        const changed = (await client.query(`UPDATE tasks SET title=$3,status=$4,assignee=$5,difficulty=$6,deps=$7,extra=$8,updated=$9
          WHERE org_id=$1 AND id=$2 RETURNING *`, [orgId, request.id, request.title || task.title, status,
          request.assignee ?? task.assignee, card.difficulty, JSON.stringify(card.deps.map(d => d.card)), extra, clock()])).rows[0];
        await client.query('UPDATE dispatcher_authority_state SET revision=revision+1 WHERE org_id=$1', [orgId]);
        await store.audit(client, orgId, { action: 'card-mutated', actor: actor.pubkey, atMs: clock(), card: request.id, revision: card.revision, status });
        await client.query(`INSERT INTO events(org_id,ts,type,project,by_session,task_id,payload) VALUES($1,$2,$3,$4,$5,$6,$7)`,
          [orgId, clock(), status === task.status ? 'updated' : 'moved', task.project, actor.pubkey, request.id,
            { from: task.status, to: status, revision: card.revision }]);
        await client.query("SELECT pg_notify('trantor_changes',$1)", [JSON.stringify({ src: source })]);
        return taskFromRow(changed);
      });
    },
    async capacity(orgId, request, actor) {
      return store.locked(orgId, async client => {
        const identity = await requireRole(client, orgId, actor, request.project, ['read', 'write', 'approver', 'owner']);
        const { snapshot } = await readAdvice(client, { orgId, request });
        const projects = [...new Set(snapshot.projectScheduling.map(p => p.project).concat(snapshot.readyQueue.map(c => c.project),
          snapshot.seats.map(seat => seat.project).filter(Boolean)))];
        return projectSnapshot(snapshot, projects.filter(p => storedScopeAllows(identity, p, ['read', 'write', 'approver', 'owner'])));
      });
    },
    async pacing(orgId, request, actor) {
      return store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, request.project, ['read', 'write', 'approver', 'owner']);
        const nowMs = clock();
        const minute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
        const records = await currentEvidence(client, orgId, nowMs);
        let authority = null;
        try { authority = await readAdvice(client, { orgId, request: {} }); }
        catch (error) {
          if (!['policy_missing', 'scheduling_missing'].includes(error.code)) throw error;
        }
        const decision = authority ? plan({ ...authority, cards: authority.snapshot.readyQueue }) : null;
        const events = (await client.query('SELECT row FROM dispatcher_usage WHERE org_id=$1', [orgId])).rows.map(r => r.row);
        const leases = (await client.query('SELECT row FROM dispatcher_leases WHERE org_id=$1', [orgId])).rows.map(r => r.row);
        const accounts = [];
        for (const record of records.filter(e => e.kind === 'account')) {
          const account = AccountSchema.parse(record.row);
          const previous = (await client.query(PACING_PREVIOUS_SQL, [orgId, account.id])).rows[0]?.row;
          const result = pacingAccount({ orgId, account, nowMs, minute, events, leases, authority, decision, previous });
          const sample = { action: 'pacing-sample', accountId: account.id, atMs: minute, result };
          await client.query(`INSERT INTO dispatcher_audit(org_id,id,at_ms,row) VALUES($1,$2,$3,$4)
            ON CONFLICT(org_id,id) DO UPDATE SET row=EXCLUDED.row`,
          [orgId, `pacing:${canonicalHash([account.id, minute])}`, minute, sample]);
          accounts.push(result);
        }
        return { asOfMs: nowMs, accounts };
      });
    },
    async registerEvidence(orgId, input, actor) {
      const prepared = prepareEvidence(input);
      return store.locked(orgId, client => registerEvidenceWithClient(client, orgId, prepared, actor));
    },
    async registerEvidenceBatch(orgId, entries, actor) {
      if (!entries.length) return [];
      return store.locked(orgId, async client => {
        const outcomes = [];
        for (const { envelope, retryObservedAtMs } of entries) {
          let input = envelope;
          await client.query('SAVEPOINT bridge_envelope');
          try {
            let result;
            try {
              result = await registerEvidenceWithClient(client, orgId, prepareEvidence(input), actor);
            } catch (error) {
              if (retryObservedAtMs === undefined || !['evidence_conflict', 'evidence_stale'].includes(error.code)) throw error;
              await client.query('ROLLBACK TO SAVEPOINT bridge_envelope');
              input = { ...envelope, observedAtMs: retryObservedAtMs };
              result = await registerEvidenceWithClient(client, orgId, prepareEvidence(input), actor);
            }
            outcomes.push({ result, observedAtMs: input.observedAtMs });
          } catch (error) {
            // Transient database failures retry/abort the whole transaction, never individual evidence.
            if (!error.status && !(error instanceof z.ZodError) || error.status >= 500) throw error;
            await client.query('ROLLBACK TO SAVEPOINT bridge_envelope');
            outcomes.push({ error });
          }
          await client.query('RELEASE SAVEPOINT bridge_envelope');
        }
        return outcomes;
      });
    },
    async registerBridgeGrant(orgId, input, actor) {
      const request = BridgeGrantSchema.parse(input);
      return store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, '*', ['owner'], true);
        const nowMs = clock();
        if (!request.revoked && request.expiresAtMs != null && request.expiresAtMs <= nowMs) reject('grant_expired', 422);
        const row = { ...request, expiresAtMs: request.expiresAtMs ?? null, approvedBy: actor.pubkey };
        await client.query(`INSERT INTO dispatcher_bridge_grants VALUES($1,$2,$3,$4,$5,$6)
          ON CONFLICT(org_id,grant_id) DO UPDATE SET approved_by=EXCLUDED.approved_by,expires_at_ms=EXCLUDED.expires_at_ms,
            revoked_at_ms=EXCLUDED.revoked_at_ms,row=EXCLUDED.row`,
        [orgId, row.grantId, row.approvedBy, row.expiresAtMs, row.revoked ? nowMs : null, row]);
        await store.audit(client, orgId, { action: 'bridge-grant-registered', actor: actor.pubkey, atMs: nowMs, ...row });
        return row;
      });
    },
    async registerCollector(orgId, input, actor) {
      const request = z.strictObject({ pubkey: text, machine: text, revoked: z.boolean() }).parse(input);
      return store.locked(orgId, async client => {
        await requireRole(client, orgId, actor, '*', ['owner'], true);
        const identity = (await client.query('SELECT kind,revoked_at FROM identities WHERE org_id=$1 AND pubkey=$2', [orgId, request.pubkey])).rows[0];
        if (!identity || identity.revoked_at != null || identity.kind !== 'tool') reject('permission_denied', 403);
        await client.query(`INSERT INTO dispatcher_collectors VALUES($1,$2,$3,$4,$5)
          ON CONFLICT(org_id,pubkey) DO UPDATE SET machine=EXCLUDED.machine,registered_by=EXCLUDED.registered_by,revoked_at_ms=EXCLUDED.revoked_at_ms`,
        [orgId, request.pubkey, request.machine, actor.pubkey, request.revoked ? clock() : null]);
        await store.audit(client, orgId, { action: 'collector-registered', actor: actor.pubkey, atMs: clock(), ...request });
        return request;
      });
    },
    async activatePolicy(orgId, input, actor) {
      const request = z.strictObject({ expectedVersion: text.nullable(), policy: PolicySchema, reason: text, approvalId: text }).parse(input);
      const policy = verifyPolicy(request.policy);
      return store.locked(orgId, async client => {
        await requireIdentity(client, orgId, actor, '', true);
        const current = (await client.query('SELECT policy_version FROM dispatcher_authority_state WHERE org_id=$1', [orgId])).rows[0];
        if ((current?.policy_version || null) !== request.expectedVersion) reject('policy_stale');
        if (Object.values(policy.modeByProject).includes('admit')) {
          const approval = await evidence(client, orgId, 'promotion', request.approvalId);
          const validated = await service.checkApproval(client, orgId, approval, request.approvalId);
          const cohort = (await client.query("SELECT row FROM dispatcher_audit WHERE org_id=$1 AND row->>'action'='rollout-frozen' AND row->>'id'=$2",
            [orgId, validated.cohortId])).rows[0]?.row;
          if (cohort?.summary.policyFingerprint !== rolloutPolicyHash(policy)) reject('shadow_policy_mismatch', 403);
          if (policy.roster.some(r => r.enabled && r.harness !== 'crew')) reject('promotion_scope_invalid', 403);
          if (Object.entries(policy.modeByProject).some(([project, mode]) => mode === 'admit' && project !== cohort?.project)) reject('promotion_scope_invalid', 403);
          const required = ['D1','D2','D3','D4','D5','D6','D7','D8','D9','D10','D11','D13','D14','D15','D16','D17','D18','D19','D20','D21','D22','D23','D24','D25'];
          if (approval.policyHash !== policy.hash || required.some(id => !approval.drills.some(d => d.id === id))) reject('promotion_unapproved', 403);
        }
        const previous = (await client.query('SELECT hash FROM dispatcher_policies WHERE org_id=$1 AND version=$2', [orgId, policy.version])).rows[0];
        if (previous && previous.hash !== policy.hash) reject('policy_stale');
        await client.query('INSERT INTO dispatcher_policies VALUES($1,$2,$3,$4) ON CONFLICT(org_id,version) DO NOTHING', [orgId, policy.version, policy.hash, policy]);
        await client.query(`INSERT INTO dispatcher_authority_state VALUES($1,1,$2) ON CONFLICT(org_id)
          DO UPDATE SET revision=dispatcher_authority_state.revision+1,policy_version=EXCLUDED.policy_version`, [orgId, policy.version]);
        await client.query(`INSERT INTO dispatcher_scheduling VALUES($1,0,0,$2) ON CONFLICT(org_id) DO NOTHING`,
          [orgId, { schedulingRevision: 0, admissions: 0, accounts: [] }]);
        await store.audit(client, orgId, { action: 'policy-activated', actor: actor.pubkey, atMs: clock(),
          expectedVersion: request.expectedVersion, version: policy.version, reason: request.reason, approvalId: request.approvalId });
        return { version: policy.version };
      });
    },
    async recover(orgId) {
      const complete = (await store.pool.query(`SELECT completed_at_ms FROM dispatcher_migrations WHERE id='dispatcher-v1'`)).rows[0];
      if (!complete?.completed_at_ms) reject('migration_incomplete', 503);
      const authority = await store.locked(orgId, client => snapshot(client, orgId, clock()));
      return executor.recover(orgId, { snapshotId: authority.snapshot.id, policyVersion: authority.policy.version });
    },
    async tick() {
      const policyRow = (await store.pool.query(`SELECT p.row FROM dispatcher_authority_state a
        JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id=$1`, [configuredOrg])).rows[0]?.row;
      const version = await boardChangeVersion(store.pool, configuredOrg);
      const featureRegistryHash = currentRegistryHash();
      const policyHash = policyRow ? verifyPolicy(policyRow).hash : undefined;
      const unchanged = projectedBoard?.version === version && projectedBoard.policyHash === policyHash
        && projectedBoard.featureRegistryHash === featureRegistryHash;
      const forceLocked = discardedBoardTicks >= 2;
      const prepared = policyRow && !unchanged && !forceLocked
        ? await prepareBoardProjection(store.pool, configuredOrg, policyRow, { diagnostics, featureRegistryHash }) : null;
      const boardResult = await store.locked(configuredOrg, async client => {
        const binding = await bridgeBinding(client, configuredOrg, clock());
        if (!binding.grant) return;
        const grant = (await client.query('SELECT row FROM dispatcher_bridge_grants WHERE org_id=$1 AND grant_id=$2',
          [configuredOrg, binding.grant])).rows[0]?.row;
        if (!grant?.kinds.includes('card') || !grant.sources.includes('board')) return;
        const actor = await evidenceActor(client, configuredOrg, { grant: binding.grant }, { kind: 'card', source: 'board' }, clock());
        const policy = (await client.query(`SELECT p.row FROM dispatcher_authority_state a
          JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id=$1`, [configuredOrg])).rows[0]?.row;
        if (!policy) reject('policy_missing', 503);
        // Reads above can race writers. The transaction's version and policy must
        // still match before any prepared projection is allowed to become visible.
        const currentPolicy = verifyPolicy(policy);
        const currentVersion = await boardChangeVersion(client, configuredOrg, true);
        if (!forceLocked && (currentPolicy.hash !== policyHash || currentVersion !== version)) return { discarded: true };
        // Two stale preparations buy one locked refresh, so a busy writer cannot
        // starve ready cards indefinitely. Keep the same narrow reads and batching.
        const projection = forceLocked
          ? await prepareBoardProjection(client, configuredOrg, currentPolicy, { diagnostics, featureRegistryHash }) : prepared;
        const changed = projection ? await applyBoardProjection(client, configuredOrg, projection, diagnostics) : 0;
        if (changed) await store.audit(client, configuredOrg, { action: 'board-projected', actor: actor.approvedBy,
          grantId: binding.grant, atMs: clock(), changed });
        return { fallback: forceLocked, projection: {
          version: await boardChangeVersion(client, configuredOrg), policyHash: currentPolicy.hash, featureRegistryHash,
        } };
      });
      // Count only committed outcomes, not attempts replayed by transaction retries.
      if (boardResult?.discarded) {
        discardedBoardTicks++;
        projectedBoard = null;
        diagnostics?.increment?.('dispatcher.board.discarded');
      } else {
        discardedBoardTicks = 0;
        projectedBoard = boardResult?.projection;
        if (boardResult?.fallback) diagnostics?.increment?.('dispatcher.board.lockedFallback');
      }
      if (evidenceSources) {
        const binding = await store.locked(configuredOrg, async client => {
          const selected = await bridgeBinding(client, configuredOrg, clock());
          if (!selected.grant) return selected;
          const grant = (await client.query('SELECT row FROM dispatcher_bridge_grants WHERE org_id=$1 AND grant_id=$2',
            [configuredOrg, selected.grant])).rows[0]?.row;
          if (grant?.kinds.every(kind => kind === 'card')) return { ...selected, grant: null };
          const policy = (await client.query(`SELECT p.row FROM dispatcher_authority_state a
            JOIN dispatcher_policies p ON p.org_id=a.org_id AND p.version=a.policy_version WHERE a.org_id=$1`,
          [configuredOrg])).rows[0]?.row;
          if (!policy) reject('policy_missing', 503);
          return { ...selected, policy: verifyPolicy(policy) };
        });
        if (binding.grant) {
          const { createEvidenceBridge } = await import('./evidence-bridge.mjs');
          await createEvidenceBridge({ service, orgId: configuredOrg, grant: binding.grant,
            sources: evidenceSources, clock, policy: binding.policy, diagnostics }).tick();
        }
      }
      diagnostics?.recordStep("dispatcher.tick.verifier");
      await verifier.reconcile(configuredOrg);
      diagnostics?.recordStep("dispatcher.tick.finance");
      await finance.expireAsks(configuredOrg);
      diagnostics?.recordStep("dispatcher.tick.expire");
      await executor.expire(configuredOrg);
      if (adapters.size && store.isReady(configuredOrg)) await executor.runOnce(configuredOrg, `hub:${process.pid}`);
    },
  };
  Object.assign(service, createRolloutOperations({ service, requireRole, clock, advisorWorld }));
  service.tickShadow = createShadowScheduler({ service, orgId: configuredOrg, clock });
  service.executor = { ...executor, kill(orgId, input, actor) {
    const control = KillSchema.parse(input);
    return control.enabled ? executor.kill(orgId, control, actor) : service.clearControl(orgId, control, actor);
  } };
  service.admission = { ...admission, async dispatch(orgId, input, actor) {
    const replay = await store.locked(orgId, async client => {
      await requireIdentity(client, orgId, actor, input.project);
      return (await client.query('SELECT id FROM dispatcher_attempts WHERE org_id=$1 AND project=$2 AND idempotency_key=$3',
        [orgId, input.project, input.idempotencyKey])).rows.length > 0;
    });
    if (!replay && !store.isReady(orgId)) await service.recover(orgId);
    return admission.dispatch(orgId, input, actor);
  } };
  return service;
}

function pacingAccount({ orgId, account, nowMs, minute, events, leases, authority, decision, previous }) {
  const windows = account.windows.filter(w => w.unit === 'usdMicros');
  const daily = windows.filter(w => w.kind === 'daily' && w.startsAtMs != null && w.startsAtMs <= nowMs && w.resetsAtMs > nowMs)
    .sort((a, b) => a.resetsAtMs - b.resetsAtMs)[0];
  const cash = windows.find(w => w.kind === 'prepaid');
  const known = window => account.status === 'verified' && window?.remaining.status === 'ok'
    && window.remaining.observedAtMs != null && window.remaining.observedAtMs <= nowMs
    && authority && nowMs - window.remaining.observedAtMs <= authority.policy.balanceTtlMs
    ? window.remaining.value : null;
  const remainingMicros = known(daily);
  const cashMicros = known(cash);
  const register = events.filter(e => e.accountId === account.id)
    .reduce((acc, event) => ingestEvent(acc, event).register, newRegister());
  const resolved = resolveUsage(register);
  const receipts = Object.values(resolved.requests).map(entry => {
    const candidates = Object.entries(entry.windows).filter(([, w]) => w.unit === 'usdMicros');
    const selected = candidates.find(([id]) => id.startsWith('daily:UTC:'))
      || candidates.find(([id]) => id === daily?.id) || candidates.find(([id]) => id === cash?.id);
    const amount = selected?.[1];
    const event = register.events.filter(e => entry.eventIds.includes(e.id))
      .sort((a, b) => b.requestSequence - a.requestSequence)[0];
    return { ts: event?.occurredAtMs ?? null, usdMicros: amount?.resolved ?? null,
      confidence: !amount || amount.unbounded || amount.unknown > 0 ? 'unknown' : 'estimated' };
  });
  const unknownTime = receipts.some(r => r.ts == null);
  const rates = publishRates({ receipts: receipts.filter(r => r.ts != null), nowMs: minute });
  const planned = decision && decision.waiting.length === 0
    ? decision.expectedSpend.filter(c => c.accountId === account.id && c.windowId === daily?.id && c.unit === 'usdMicros')
      .reduce((sum, c) => sum + c.estimate, 0) : null;
  const projection = forecastToReset({ nowMs: minute, resetsAtMs: daily?.resetsAtMs ?? null,
    remainingMicros, burnPerHourMicros: unknownTime || rates.ewma15m.perMinuteMicros == null
      ? null : rates.ewma15m.perMinuteMicros * 60, plannedSpendMicros: planned });
  let state = previous?.result.pacing || initialPacingState();
  if (previous?.atMs !== minute && previous?.atMs !== minute - MINUTE_MS || !projection.valid) {
    state = { ...state, consecutiveRunsOut: 0, consecutiveSafe: 0 };
  }
  if (projection.valid && previous?.atMs !== minute) state = pacingHysteresis({ state, sample: { ...projection, atMs: minute } }).state;
  const lowBalance = lowBalanceWarning({ nowMs, dailyLimitMicros: daily?.capacity ?? null,
    spentTodayMicros: remainingMicros == null || daily?.capacity == null ? null : Math.max(0, daily.capacity - remainingMicros),
    cashMicros, previous: previous?.result.lowBalance.state });
  // Keep the episode payload readable by every polling client, not just the first reader.
  if (!lowBalance.warning && lowBalance.state.triggerActive) lowBalance.warning = previous?.result.lowBalance.warning ?? null;
  let runAtMs = weeklyRunMs(isoWeekOf(nowMs));
  if (runAtMs > nowMs) runAtMs -= 7 * 86400_000;
  const unresolvedStopLoss = unknownTime || resolved.stopNewCalls || leases.some(l => l.accountId === account.id
    && ['stop-loss', 'unknown-usage'].includes(l.stopReason) && l.state !== 'released');
  const proposal = cash ? weeklyProposal({ org: orgId, accountId: account.id, runAtMs,
    policyVersion: authority?.policy.version, currentLimitMicros: daily?.capacity ?? null, balanceMicros: cashMicros,
    dailyTotals: dailyTotalsFromReceipts(receipts.filter(r => r.ts != null), { dates: evidenceDates(runAtMs) }),
    unresolvedStopLoss, policy: authority?.policy }) : null;
  return { accountId: account.id, provider: account.provider, resetsAtMs: daily?.resetsAtMs ?? null,
    remainingMicros, balanceMicros: cashMicros, balanceReason: cashMicros == null ? 'cash_unknown' : null,
    pacing: state, forecast: projection.valid ? projection : null, forecastReason: projection.valid ? null : projection.reason,
    lowBalance: { warning: lowBalance.warning, state: lowBalance.state }, proposal };
}
