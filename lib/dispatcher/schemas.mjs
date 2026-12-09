import { z } from 'zod';

export const SCHEMA_VERSION = 1;
export const MAX_ADVISE_CARDS = 200;
export const MAX_ADVISE_BYTES = 1024 * 1024;
const text = z.string().min(1).max(8192);
const integer = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const positive = integer.min(1);
const ppm = integer.max(1_000_000);
const percent = z.number().min(0).max(100);
const nullable = schema => schema.nullable();
const list = schema => z.array(schema).max(100_000);
const strings = list(text);
const record = schema => z.record(text, schema);
const object = fields => z.strictObject(fields);
const unit = z.enum(['quotaMillionths', 'usdMicros']);
const difficulty = z.enum(['easy', 'medium', 'hard']);
const artifactKind = z.enum(['commit', 'report', 'review', 'no-change']);
const version = z.literal(SCHEMA_VERSION);

export const ObservationSchema = value => object({
  value: nullable(value), observedAtMs: nullable(integer), receivedAtMs: integer,
  source: text, status: z.enum(['ok', 'unknown', 'stale', 'error']),
  reason: nullable(text), sourceRevision: nullable(text),
});
export const MachineHealthSchema = object({
  cores: nullable(integer), cpuPct: nullable(percent), memUsed: nullable(integer),
  memTotal: nullable(integer), memPressurePct: nullable(percent), swapUsed: nullable(integer),
  swapTotal: nullable(integer), diskFree: nullable(integer), diskTotal: nullable(integer),
  seatsRunning: nullable(integer),
});
export const WindowSchema = object({
  id: text, accountId: text, kind: z.enum(['quota', 'prepaid', 'daily']), unit,
  startsAtMs: nullable(integer), resetsAtMs: nullable(integer), capacity: nullable(integer),
  remaining: ObservationSchema(integer), accountedThroughEvent: nullable(text),
  reserve: integer, heldLiability: integer, dailyTimeZone: nullable(text),
});
export const ModelEvidenceSchema = object({
  provider: text, model: nullable(text), accountId: nullable(text),
  catalog: ObservationSchema(z.boolean()), entitlement: ObservationSchema(z.boolean()),
  invocation: ObservationSchema(object({ model: text, seatId: text, harness: text })),
  liveUse: nullable(object({ seatId: text, harness: text, attemptId: text.optional() })),
  capabilities: strings, efforts: strings, breakerId: nullable(text),
});
export const BreakerScopeSchema = object({
  domain: z.enum(['provider', 'account', 'model', 'machine', 'runner']),
  provider: nullable(text), accountId: nullable(text), model: nullable(text), machine: nullable(text),
});
export const BreakerSchema = object({
  id: text, scope: BreakerScopeSchema, state: z.enum(['closed', 'open', 'half-open']),
  failureCount: integer, openedAtMs: nullable(integer), retryAtMs: nullable(integer),
  probeAttemptId: nullable(text), lastCause: nullable(text),
});
export const ResourceRequestSchema = object({
  repoId: nullable(text), kind: z.enum(['seat', 'file', 'tree', 'port', 'service', 'machine-slot']),
  key: text, mode: z.enum(['read', 'write']),
});
export const ResourceClaimSchema = ResourceRequestSchema.extend({
  id: text, attemptId: text, generation: positive, state: z.enum(['held', 'quarantined']),
});
export const ChargeSchema = object({
  accountId: text, windowId: text, unit, estimate: integer, maxLiability: integer, source: text,
}).refine(value => value.maxLiability >= value.estimate, { message: 'Liability must cover estimate' });
export const ActualChargeSchema = object({
  accountId: text, windowId: text, unit, amount: nullable(integer),
  confidence: z.enum(['billed', 'estimated', 'unknown']), eventIds: strings,
});
export const CandidateSchema = object({
  id: text, provider: text, model: nullable(text), effort: text, accountId: text,
  harness: text, machine: text, seatId: nullable(text),
});
export const CandidateScoreSchema = CandidateSchema.extend({
  expectedMs: nullable(integer), qualityProbabilityPpm: nullable(ppm), sampleCount: integer,
  poolLevel: z.enum(['exact', 'without-machine', 'without-kind', 'without-effort', 'prior']),
  normalizedCostPpm: nullable(integer), rank: positive, constraints: strings,
});
export const WorkCardSchema = object({
  project: text, card: positive, revision: integer, kind: text, difficulty, subsystem: text,
  size: z.enum(['s', 'm', 'l']), deps: list(object({ project: text, card: positive })),
  depsBasis: z.literal('board').optional(),
  resources: list(ResourceRequestSchema), needs: strings, features: strings,
  effectClass: z.enum(['read-only', 'workspace', 'external']), artifactKind,
  drillSpecId: text, featureRegistryHash: text, drill: text, readySinceMs: nullable(integer),
  pin: nullable(object({ candidateId: text, approvalId: text })),
});
export const ProjectScheduleSchema = object({
  project: text, priorityRevision: integer, sidebarIndex: integer, deadlineMs: nullable(integer),
  readySinceMs: nullable(integer), fairnessWaitSinceMs: nullable(integer),
});
export const FitnessCellSchema = object({
  provider: text, model: text, effort: nullable(text), harness: text, kind: nullable(text),
  difficulty, machine: nullable(text), judged: integer, passes: integer, failures: integer,
  pending: integer, infra: integer, windowStartMs: integer, windowEndMs: integer,
  medianDurationMs: nullable(integer), medianTokens: nullable(integer),
  probabilityPpm: nullable(ppm), sourceVersion: text,
});
export const AccountSchema = object({
  id: text, provider: text, bindingRevision: text, status: z.enum(['verified', 'unmapped']),
  orchestratorCount: integer, windows: list(WindowSchema),
});
export const MachineSchema = object({
  id: text, health: ObservationSchema(MachineHealthSchema), tools: strings,
  credentialBindings: strings, maxSeats: integer, activeSeats: integer, adapterVersions: strings,
});
export const SeatSchema = object({
  project: text.optional(), accountBindingReason: nullable(text).optional(),
  agent: text.optional(),
  id: text, machine: text, accountId: nullable(text), harness: text, model: nullable(text),
  busy: z.boolean(), lastBeatMs: nullable(integer), lastTurnMs: nullable(integer),
});
export const SnapshotSchema = object({
  schemaVersion: version, id: text, hash: text, asOfMs: integer, revision: integer,
  policyVersion: text, plannerVersion: text, models: list(ModelEvidenceSchema),
  accounts: list(AccountSchema), machines: list(MachineSchema), seats: list(SeatSchema),
  breakers: list(BreakerSchema), claims: list(ResourceClaimSchema), fitness: list(FitnessCellSchema),
  projectScheduling: list(ProjectScheduleSchema), readyQueue: z.array(WorkCardSchema).max(MAX_ADVISE_CARDS),
  schedulingCounters: object({ schedulingRevision: integer, admissions: integer,
    accounts: list(object({ accountId: text, lowRiskCards24h: integer,
      explorationAdmissions24h: integer, admittedCardRevisions: strings })) }),
  acceptedDependencies: list(object({ project: text, card: positive, revision: integer, acceptanceId: text })),
  degraded: strings,
});
export const AccountOverrideSchema = object({
  id: text, accountId: text, windowId: text, escrowPoolId: text, amount: integer, unit,
  expiresAtMs: integer, approvalId: text, reason: text,
});
export const QualityPriorSchema = object({
  provider: text, model: nullable(text), effort: text, kind: text, difficulty: text,
  harness: text.optional(), seatId: text.optional(), sampleCount: integer.optional(), tokenSampleCount: integer.optional(),
  durationSampleCount: integer.optional(), judged: integer.optional(), passes: integer.optional(),
  priceVersions: list(nullable(text)).optional(),
  durationMs: positive, tokenEstimate: integer, capabilityScorePpm: ppm,
  successPseudoCount: integer, failurePseudoCount: integer,
  priceVersion: nullable(text), source: text, sourceDateMs: integer,
  rates: object({ usdMicrosPerMTok: nullable(integer), quotaMillionthsPerMTok: nullable(integer) }),
  rateSource: text, rateAsOfMs: integer,
}).refine(prior => (prior.judged === undefined) === (prior.passes === undefined)
  && (prior.judged === undefined || prior.passes <= prior.judged), { message: 'Measured quality requires passes <= judged' });
export const PolicySchema = object({
  schemaVersion: version, version: text, parentVersion: nullable(text), hash: text,
  createdAtMs: integer, createdBy: text, plannerVersion: text,
  modeByProject: record(z.enum(['off', 'shadow', 'admit'])),
  shadowIntervalMs: positive.optional(), priorMinimumSamples: positive.optional(),
  quotaCalibrationMinimumIntervals: positive.optional(),
  roster: list(object({ seatId: text, harness: text, enabled: z.boolean(), host: text,
    model: nullable(text).optional(), adapterVersions: strings.optional(), agent: text.optional() })),
  placementByKind: record(text), discoveryTtlMs: positive, invocationTtlMs: positive,
  balanceTtlMs: positive, machineTtlMs: positive, heartbeatMs: positive, leaseSilenceMs: positive,
  reserveFractionPpm: ppm, prepaidReserveFloorMicros: integer,
  dailyLimits: record(object({ usdMicros: integer, timeZone: text })),
  accountOverrides: list(AccountOverrideSchema), qualityPriors: list(QualityPriorSchema),
  capabilityFloors: list(object({ difficulty: text, kind: text, minimumScorePpm: ppm })),
  exploration: object({ fractionPpm: ppm, minimumBatch: positive }),
  ranking: object({ tieRatioPpm: positive, priorityBasesPpm: z.array(ppm).min(1),
    deadlineHorizonMs: positive, agingPerHourPpm: ppm, agingCapPpm: positive }),
  retry: object({ maxSwaps: integer, backoffMs: list(integer) }),
  machineLimits: object({ cpuPct: percent, memPressurePct: percent,
    minDiskFreeBytes: integer, minFreeMemoryBytes: integer,
    maxSeatsByMachine: record(integer).optional(), maxSeatsSource: text.optional() }),
  kill: object({ fleet: z.boolean(), projects: strings }),
  exclusions: list(object({ scope: BreakerScopeSchema, approvalId: text, reason: text })),
});
export const DecisionSchema = object({
  schemaVersion: version, id: text, snapshotId: text, snapshotHash: text, policyVersion: text,
  plannerVersion: text, cardsHash: text, batchId: text, mode: z.enum(['shadow', 'admit']),
  createdAtMs: integer,
  assignments: list(object({ project: text, card: positive, cardRevision: integer,
    candidate: nullable(CandidateSchema), eligible: list(CandidateScoreSchema),
    excluded: list(object({ candidateId: text, reasons: strings })), expectedMs: nullable(integer),
    estimates: list(ChargeSchema), parallelGroup: nullable(integer), reason: text,
    expectedAdmissionCounter: integer, exploration: z.boolean(), claims: list(ResourceRequestSchema) })),
  waiting: list(object({ project: text, card: positive, reasons: strings })),
  expectedWallMs: nullable(integer), expectedSpend: list(ChargeSchema),
  feasible: z.boolean(), explanation: strings,
});
export const UsageEventSchema = object({
  id: text, attemptId: text, generation: positive, accountId: text, requestId: text,
  segmentId: nullable(text), replacesEventId: nullable(text), measurement: z.enum(['delta', 'cumulative']),
  requestSequence: integer, source: text, occurredAtMs: nullable(integer), receivedAtMs: integer,
  model: nullable(text), tokensByCategory: record(nullable(integer)), priceVersion: nullable(text),
  rawCurrency: nullable(text), rawAmountDecimal: nullable(z.string().regex(/^\d+(?:\.\d+)?$/).max(128)),
  conversionQuoteId: nullable(text), charges: list(ActualChargeSchema),
});
export const ArtifactSchema = object({
  kind: artifactKind, commitSha: nullable(text), reportRef: nullable(text), contentHash: text,
  noChangeReason: nullable(text), harvestRef: nullable(text),
});
export const AcceptanceSchema = object({
  id: text, verifier: text, cardRevision: integer, attemptId: text, artifactHash: text,
  testedSha: nullable(text), drill: text, result: z.enum(['pass', 'fail']), evidenceRef: text, atMs: integer,
});
export const FailureSchema = object({
  domain: z.enum(['provider', 'account', 'model', 'machine', 'runner', 'task']),
  code: text, infra: z.boolean(), redactedTail: nullable(z.string().max(8192)),
});
export const AttemptStateSchema = z.enum(['reserved', 'launching', 'running', 'awaiting_acceptance',
  'stopping', 'reconciling', 'paused', 'accepted', 'failed', 'cancelled', 'expired']);
export const AttemptSchema = object({
  schemaVersion: version, id: text, project: text, card: positive, cardRevision: integer,
  decisionId: text, leaseId: text, generation: positive, idempotencyKey: text, requestHash: text,
  launchToken: text, producerIdentityIds: strings, candidate: CandidateSchema,
  actualModel: nullable(text), actualEffort: nullable(text), state: AttemptStateSchema,
  createdAtMs: integer, startedAtMs: nullable(integer), endedAtMs: nullable(integer),
  failure: nullable(FailureSchema), turns: strings, usage: list(UsageEventSchema), baseSha: text,
  artifact: nullable(ArtifactSchema), acceptance: nullable(AcceptanceSchema), swapCount: integer,
  parentAttemptId: nullable(text),
});
export const LeaseSchema = object({
  schemaVersion: version, id: text, attemptId: text, generation: positive, accountBindingRevision: text,
  charges: list(ChargeSchema), claims: list(ResourceClaimSchema),
  state: z.enum(['held', 'quarantined', 'reconciled', 'released']), acquiredAtMs: integer,
  lastBeatMs: nullable(integer), expiresAtMs: integer, stopReason: nullable(text), stopProofId: nullable(text),
  actualCharges: list(ActualChargeSchema), unresolvedLiability: list(ChargeSchema),
});
export const ERROR_CODES = Object.freeze({
  idempotency_conflict: 409, attempt_conflict: 409, resource_conflict: 409,
  card_stale: 409, policy_stale: 409, decision_stale: 409, account_binding_changed: 409,
  dependencies_changed: 409, schedule_changed: 409, snapshot_invalid: 409, snapshot_stale: 409,
  snapshot_gone: 410, schema_invalid: 422, claims_invalid: 422, dag_invalid: 422,
  budget_deferred: 429, breaker_deferred: 429, permission_denied: 403,
  kill_switch: 503, dispatch_unavailable: 503,
});
export const DispatcherErrorSchema = object({
  schemaVersion: version, code: z.enum(Object.keys(ERROR_CODES)),
  reasons: list(object({ code: text, resource: nullable(text), retryAtMs: nullable(integer) })),
  retryable: z.boolean(),
});
export const AdviseRequestSchema = object({
  schemaVersion: version, project: text, snapshotId: text.optional(), policyVersion: text.optional(),
  cards: z.array(WorkCardSchema).max(MAX_ADVISE_CARDS),
});
