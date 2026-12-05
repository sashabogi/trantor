# TDD: Dispatcher

Card #14659. Design for review; no dispatcher rollout is authorized by this document.

Requirements: `docs/PRD-dispatcher.md` at
`d318bc4d5a5b74e74b3786c5e88d25a1e58f66bd` on `wave7`, accepted by the
operator on PRD card #14650 with the carried items recorded on #14659.
Implementation inventory checked at `2812c6e0`, then revision interfaces at
`fbb6feba` on `wave7`; discovery's accepted
legacy-view repair is `2d994552`. Author worktree contains the supplied base
`9a2e2bd766b3d8337d8db13a0daa796d120fa92a`. Revision base is
`4fe5fed6e640b523ea06cd9b99fc90939e867aba`, reached by the explicitly authorized
fast-forward to `fbb6febadc7266125d6c652c35f7f77a28ae3785`.

## Revision 2 changelog (#14659)

Revision of the document at `bf88a43f` (identical to the author file at `189e2981`).
The operator's final request is closed in these sections:

- §5.5: stop-loss ask/decision routes, payloads, financial authority, atomic E/H
  replacement, resume/stop, expiry, replay and audit.
- §5.6: account-binding repair API, evidence/revision checks, seat fencing and
  explicit settlement of old leases before new-account admission.
- §2: exact projection-hash payload and canonicalization rule.
- §5 store tables: verifier grants/jobs and constraints, with DDL/route owners.
- D10 and its numbered checks: observable authorization, races, holds and repairs.

B11 remains deferred. No further scope cut or full reviewer round is implied.

## Revision 1 changelog (#14659)

Revision of the reviewed `fbb6feba` document, following the operator's merged
request. The following sections are the homes for the eight changes:

1. Independent verifier interface, authority and auth: §3.1.
2. Fairness, exploration, usage segments and stop-loss sources: §4.1, §4.2, §5.4.
3. Outbox retries, backoff and poison handling: §5.1.
4. Legacy attempt/telemetry migration and ownership: §5.2 and §8.
5. Admission latency and contention budget: §5.3 and D23.
6. Enforced write boundaries and `lib/redact.mjs` ownership: §6.1 and §8.
7. Weekly prepaid proposals and feature/canary wiring: §7.1 and D25.
8. Reusable capability harness and snapshot recovery: §6.2, §5.3 and D23/D24.

B11 is deferred to **Follow-up wave** in §8; first-wave promotion uses qualified
crew adapters on a pinned host. D12 and extra-harness conformance are follow-up
gates, not first-wave prerequisites. Codex-as-orchestrator remains in the first wave.

## Source inventory

The implementation will retain collectors, a pure versioned planner, and a durable
executor as separate parts. Existing discovery, capacity, telemetry, fitness and
canary code remain the starting point, not disposable prototypes.

Source inspection established two incomplete requirements behind the PRD's
“built” labels. `lib/capacity.mjs` currently merges budgets by provider and reports
turn/token burn, not crew-seat dollar spend. `lib/fitness.mjs` currently counts
`completed`, `asked` and `blocked` as successes without independent acceptance.
Account-level admission and verified-outcome fitness therefore require explicit
build packages. The presence watchdog exists but uses a 60-second default; lease
renewal requires an attempt-bound adapter heartbeat at 30 seconds.

Revision source checks: hub auth exposes read/write/approver/owner roles, not a
verifier role; telemetry v1 validates the nested turn-attempt shape; the canary
registry already maps feature IDs to probe IDs but has no card-file binding. The
revision extends these interfaces rather than assuming the missing pieces exist.

The design below specifies persistent multi-window reservations, unknown-budget
refusal, exclusive resources, confirmed execution stop before release, accepted
no-diff work, recovery probes, and policy promotion/rollback drills.

## 1. Architecture and boundaries

The rules below resolve the carried items on #14659. Where an older PRD sentence
conflicts, these are the proposed implementation semantics for TDD approval.
Constants introduced here are design defaults, not claims about provider limits.

```text
provider/CLI evidence + balances + machine beats + attempt events
                 | timestamped, attributed, redacted observations
                 v
        snapshot builder -----> immutable Snapshot v1
                                      |
 cards + accepted deps + Policy v1 ---> plan() ---> Decision v1
                                                   |
                                         shadow comparison (no launch)
                                                   OR
 signed dispatch -> authorize -> atomic admission -> durable launch outbox
                                      |                    |
                            budget/resource leases    harness adapter
                                      ^                    |
                                      +-- reconcile <-- heartbeat/events/artifact
                                                          |
                                              independent drill acceptance
                                                          |
                                                verified fitness snapshot
```

Collectors never launch or infer unlimited capacity. The planner has no clock,
network, randomness or filesystem access: its clock is `snapshot.asOfMs`. The
executor rechecks mutable facts at admission; a plan is never a reservation.
CLI, MCP and desktop consume the same service and serialized decision. They do
not calculate ranks or choose fallback models themselves.

Reuse and gaps, based on the source inventory above:

| Existing slice | Reuse | Required delta |
|---|---|---|
| 1 / #14652 | `lib/discovery/*.mjs`, `SOURCES.md`, model catalog, legacy CLI rendering and source tests | Preserve independent catalog, entitlement and invocation evidence; add scoped breakers in dispatcher state. Do not undo the accepted summary/detail regression repair. |
| 2 / #14653 | `lib/balances.mjs`, `lib/capacity.mjs`, `lib/capacity-machines.mjs`, `hub/routes/capacity.mjs`, `bin/capacity.mjs` | Account identifiers, source watermarks, spend receipts and admission freshness; preserve the existing provider summary. Current provider merge is a display projection, not an admission ledger. |
| 3 / #14654 | runner attempt payloads, `lib/telemetry-ship.mjs`, `hub/routes/insights.mjs`, `/telemetry/attempts`, `lib/fitness.mjs`, `bin/fitness.mjs` | Separate turn IDs from executor attempt IDs; add acceptance evidence, pooling, spend, confidence and cumulative card metrics. Existing “completed” statistics remain operational outcomes, never verified quality. |
| 5 / #14655 | `docs/FEATURES.md`, `lib/canary/{registry,probes,canary}.mjs`, `bin/canary.mjs` | Add dispatcher and affected-feature probes; keep the reachable-commit check already repaired in slice 5. |
| Existing supervisor/store | runner/watchdog, worktree/harvest/sync helpers, signed hub, PostgreSQL connection and telemetry dedupe | Add transactional admission and durable launch identities. Existing asynchronous state persistence and informational `/claim` hooks are not atomic dispatcher locks. |
| Existing Scrooge | Python one-shot executor, ledger and lessons | Keep existing wrappers/ledger; new adapter conformance is B11 follow-up. Python retirement stays deferred (slice 14). |

Autonomous dispatch v1 requires the PostgreSQL store and enforced hub signatures.
JSON-store and auth-off installations retain capacity and shadow advice; `/dispatch`
returns `503 dispatch_unavailable` there. This avoids pretending a delayed JSON
snapshot is a durable reservation. No new queue service or workflow platform is
required. A PostgreSQL outbox worker reconciles commands using existing supervisors.

## 2. Versioned data contracts

All wire objects use `schemaVersion: 1`; unknown major versions fail validation.
Objects below list required fields; nullable fields must be present as `null` when
unknown. Timestamps are integer UTC milliseconds, durations integer milliseconds,
USD integer microdollars and quota integer millionths of a full window. Internal
math uses integers/rationals; display rounding never feeds admission. IDs are opaque
strings except existing numeric card IDs. Bound strings/arrays at the route boundary;
maximum advise request is 200 cards and 1 MiB. All nullable numbers reject NaN,
infinity, negative usage and numeric strings. In particular `Number(null)` must not
turn unknown balance into zero.

### Snapshot

```ts
type Observation<T> = {
  value: T | null; observedAtMs: number | null; receivedAtMs: number;
  source: string; status: 'ok' | 'unknown' | 'stale' | 'error';
  reason: string | null; sourceRevision: string | null;
};
type Window = {
  id: string; accountId: string; kind: 'quota' | 'prepaid' | 'daily';
  unit: 'quotaMillionths' | 'usdMicros';
  startsAtMs: number | null; resetsAtMs: number | null;
  capacity: number | null; remaining: Observation<number>;
  accountedThroughEvent: string | null; reserve: number;
  heldLiability: number; dailyTimeZone: string | null;
};
type ModelEvidence = {
  provider: string; model: string | null; accountId: string | null;
  catalog: Observation<boolean>; entitlement: Observation<boolean>;
  invocation: Observation<{ model: string; seatId: string; harness: string }>;
  liveUse: { seatId: string; harness: string; attemptId: string } | null;
  capabilities: string[]; efforts: string[];
  breakerId: string | null;
};
type Snapshot = {
  schemaVersion: 1; id: string; hash: string; asOfMs: number;
  revision: number; policyVersion: string; plannerVersion: string;
  models: ModelEvidence[];
  accounts: { id: string; provider: string; bindingRevision: string;
    status: 'verified' | 'unmapped'; orchestratorCount: number;
    windows: Window[] }[];
  machines: { id: string; health: Observation<MachineHealth>;
    tools: string[]; credentialBindings: string[]; maxSeats: number;
    activeSeats: number; adapterVersions: string[] }[];
  seats: { id: string; machine: string; accountId: string | null;
    harness: string; model: string | null; busy: boolean;
    lastBeatMs: number | null; lastTurnMs: number | null }[];
  breakers: Breaker[]; claims: ResourceClaim[];
  fitness: FitnessCell[]; projectScheduling: ProjectSchedule[];
  readyQueue: WorkCard[];
  schedulingCounters: { schedulingRevision: number; admissions: number;
    accounts: { accountId: string; lowRiskCards24h: number;
      explorationAdmissions24h: number; admittedCardRevisions: string[] }[] };
  acceptedDependencies: { project: string; card: number; revision: number;
    acceptanceId: string }[];
  degraded: string[];
};
```

`health.value` contains cores, cpu percentage, used/total memory, memory pressure,
swap used/total, disk free/total and running seats; each unsupported field is null.
Tools and credential bindings are observed host capabilities, not secrets. An
account ID is a hub-scoped opaque ID mapped from a stable provider subject, never an
API key, token, email or token hash exposed to clients. Ambiguous bindings remain
unmapped. Different provider accounts must not be merged just because they use the
same provider; a single shared login must not become one allowance per machine.

A snapshot pins source revisions, active liabilities, accepted dependency revisions,
fitness version and ordered project priority. Hash canonical JSON after sorting
unordered collections by bytewise ID; preserve intentional card/project order.
Hash excludes its own `hash` and `id`. Snapshot retrieval is authorized on every
read. Store one internal snapshot; return caller-scoped projections with a separate
projection hash. Use the same canonicalization for both hashes: recursively sort
object keys by UTF-8 byte order, sort unordered entity arrays by their stable
bytewise ID (tuple-key arrays by the canonical tuple), preserve declared ordered
arrays, serialize null explicitly and integers in base 10 without whitespace, and
hash the UTF-8 bytes with SHA-256 (`sha256:` plus lowercase hex). Reject duplicate
keys/IDs and non-finite numbers; do not normalize string contents or omit nulls.

For a projection, hash exactly `{schemaVersion,projectionVersion:1,snapshotId,
asOfMs,policyVersion,plannerVersion,visibility,payload}` after authorization,
redaction and exclusion of internal-only fields by the versioned projection allowlist. `payload` is the actual returned snapshot projection; `visibility` is the
sorted set of readable project IDs plus the permitted aggregate categories and
redaction-policy version. Include IDs that remain visible in payload; only the
projection's own hash and opaque response ID are excluded, not entity IDs. Exclude
request signatures, identity/session names, fetch time, transport metadata and the
projectionHash field itself. Thus two authorized callers with identical visibility
and payload get the same projectionHash; changes to visible content, visibility or
redaction version change it. Hidden-only fields do not enter payload. The internal
snapshot hash stays server-side for restricted callers; the envelope's snapshotHash
is that projectionHash and carries `hashKind:'projection'`. It is never an admission
authorization token. Canonical internal IDs may change when hidden state changes;
that can change a projection hash through snapshotId without exposing hidden values.
Never expose another project's cards, claims, decisions or seat
identities through fleet budget visibility. Anonymous resource occupancy and account
aggregate usage are enough for planning. Same-plan parity means the same authorized
inputs, not different callers' redacted views.

### Policy

```ts
type Policy = {
  schemaVersion: 1; version: string; parentVersion: string | null;
  hash: string; createdAtMs: number; createdBy: string;
  plannerVersion: string; modeByProject: Record<string, 'off'|'shadow'|'admit'>;
  shadowIntervalMs?: number; // omitted means 30 minutes
  priorMinimumSamples?: number; // positive integer; drafts default to 5
  roster: { seatId: string; harness: string; enabled: boolean; host: string;
    model?: string | null; adapterVersions?: string[]; agent?: string }[];
  placementByKind: Record<string, string>;
  discoveryTtlMs: number; invocationTtlMs: number; balanceTtlMs: number;
  machineTtlMs: number; heartbeatMs: number; leaseSilenceMs: number;
  reserveFractionPpm: number; prepaidReserveFloorMicros: number;
  dailyLimits: Record<string, { usdMicros: number; timeZone: string }>;
  accountOverrides: AccountOverride[]; qualityPriors: QualityPrior[];
  capabilityFloors: { difficulty: string; kind: string; minimumScorePpm: number }[];
  exploration: { fractionPpm: number; minimumBatch: number };
  ranking: { tieRatioPpm: number; priorityBasesPpm: number[];
    deadlineHorizonMs: number; agingPerHourPpm: number; agingCapPpm: number };
  retry: { maxSwaps: number; backoffMs: number[] };
  machineLimits: { cpuPct: number; memPressurePct: number;
    minDiskFreeBytes: number; minFreeMemoryBytes: number };
  kill: { fleet: boolean; projects: string[] };
  exclusions: { scope: BreakerScope; approvalId: string; reason: string }[];
};
```

`accountOverrides` carries account/window scope, amount, expiry, reason and operator
approval ID; it is never a bare `force: true`. Priors record model, effort, kind,
difficulty, duration, token estimate, capability, success pseudo-counts, price and
source date. Move the existing advisor/catalog values into the initial policy; do
not represent the old snapshot as current measurements. New discovered models with
no usable prior or estimate are advice/probe-only until a bounded estimate exists.

Policy drafts (#14777) add optional `harness`, `sampleCount`, `tokenSampleCount`,
`durationSampleCount`, `judged`, `passes`, and `priceVersions: (string|null)[]` to
`QualityPrior`; its model may also be null. Omitted fields remain omitted in old
policies, preserving their hashes. Measured quality requires both judged and passes,
with passes <= judged; it uses beta(1,1), including judged=passes=0. A completed
turn is not a verified acceptance. Judgments come from persisted acceptances joined
to completed verification jobs, never from producer-embedded telemetry claims.
Duration and token medians use completed work turns only: infrastructure failures,
nonzero exits, failed/errored outcomes, empty output/turns and no-delivery turns are
excluded with named reasons. Groups pool by provider/harness/model/difficulty/effort
across kind; CLI-default models also retain seat identity. Even medians round upward
to the integer wire format. `priorMinimumSamples` defaults to 5 and independently
requires that many positive `duration_ms` samples and trustworthy structured token
samples before emitting a prior. Tokens use non-cache input plus output; cache reads
are summarized separately. Missing token usage does not discard duration evidence:
per-seat summaries retain qualifying counts, duration medians, named exclusions and
the resulting prior or sample shortfall. A shortfall leaves the candidate at
`no_estimate`. Independent acceptance judgments remain separate from measurement
qualification. Unknown rates remain null. `priceVersions`
records the measurements' versions (including null); `priceVersion` and
`rateSource` identify the retained active-policy rate or the explicitly dated
legacy seed. A null-model prior matches only a live CLI-default seat of its harness.
Runner-registered presence emits `Seat.harness='crew'` and the optional
`Seat.agent` records its driven CLI (`row.llm`); model invocation evidence also
uses the crew harness. Historical native-harness telemetry is attributed to that
crew harness only through the recorded seat ID and matching driven CLI. Provider
aliases resolve through that same seat's verified account binding; the summary
retains original provider and harness names. A named model observed on a live
default seat remains a named-model prior, never a fabricated null-model sample.

`trantor dispatch policy draft --project <project> [--version <new-version>]`
calls the owner-only `POST /dispatcher/policy/draft`, prints a complete policy JSON,
and reports derivation counts on stderr (`--json` emits `{policy,summary}`). It
sets parentVersion to the active version without activating the draft. The owner
may register `POST /dispatcher/shadow-grants` with `{grantId,projects,expiresAtMs?,
revoked}`. The hub checks that separate grant and its approving owner's current
role on each scheduled tick, records approvedBy/grantId, and skips revoked,
expired or out-of-project authority. The interval defaults to 30 minutes; bounded
contention backoff and one log per failure episode do not alter admission state.
The companion's version-2 legacy mapping binds a unique matching CLI seat, or
records all matching seats and `matchBy:'cli'` when several are live. Any of those
seats agrees with that executor type; unmatched executors remain not comparable.

Defaults: discovery 48h, invocation 24h, admission balance 5m, machine beat 90s,
heartbeat 30s, silence expiry 10m, reserve 15%, prepaid reserve floor $0.25,
exploration 10% with minimum batch 10, tie ratio 1.10, two swaps with 30s/120s
backoff. Daily limits initially DeepSeek $2 and OpenRouter $3 per verified account,
UTC calendar days; changing time zone takes effect at the next boundary and cannot
create a second allowance for the current day. Provider resets use the returned
reset timestamp, never a hard-coded weekday. Machine defaults: cpu below 85%,
memory pressure below 90%, at least 2 GiB disk and 1 GiB free memory, plus the card's
larger declared needs. These conservative limits are versioned and operator-tunable.
Missing essential placement facts defer placement rather than guessing headroom.

An unlisted project defaults to `off`. The initial roster, seat preferences, effort
choices and token/capability priors are migrated from the current advisor/catalog
into policy with provenance; a policy roster entry enables consideration, not proof
of host/model eligibility. First-wave `placementByKind` pins UI/Rust to the Mac and
plain coding to netcup, using registered host IDs configured at deployment. Missing
bindings defer; runtime does not invent a host name. Unknown task kinds use the
configured default host and difficulty-only fitness.

Policy activation is a compare-and-swap on the active version with operator
capability, an audit reason and validation report. Unrecognized values reject the
entire update. Admission always checks the current version and kill switches, even
when a prior decision is pinned to an older version.

### Cards and decisions

```ts
type WorkCard = {
  project: string; card: number; revision: number; kind: string;
  difficulty: 'easy'|'medium'|'hard'; subsystem: string; size: 's'|'m'|'l';
  deps: { project: string; card: number }[]; depsBasis?: 'board';
  resources: ResourceRequest[]; needs: string[]; features: string[];
  effectClass: 'read-only'|'workspace'|'external';
  artifactKind: 'commit'|'report'|'review'|'no-change';
  drillSpecId: string; featureRegistryHash: string;
  drill: string; readySinceMs: number | null; pin: { candidateId: string; approvalId: string } | null;
};
type Decision = {
  schemaVersion: 1; id: string; snapshotId: string; snapshotHash: string;
  policyVersion: string; plannerVersion: string; cardsHash: string; batchId: string;
  mode: 'shadow'|'admit'; createdAtMs: number;
  assignments: { project: string; card: number; cardRevision: number;
    candidate: Candidate | null; eligible: CandidateScore[];
    excluded: { candidateId: string; reasons: string[] }[];
    expectedMs: number | null; estimates: Charge[];
    parallelGroup: number | null; reason: string; expectedAdmissionCounter: number;
    exploration: boolean; claims: ResourceRequest[] }[];
  waiting: { project: string; card: number; reasons: string[] }[];
  expectedWallMs: number | null; expectedSpend: Charge[];
  feasible: boolean; explanation: string[];
};
```

A `Candidate` is `{id, provider, model, effort, accountId, harness, machine, seatId}`;
`seatId` can be null only for an adapter that durably allocates a new isolated seat.
`CandidateScore` adds expected time, quality probability, sample count/pool level,
normalized cost, rank and constraints. A `Charge` is `{accountId, windowId, unit,
estimate, maxLiability, source}`. A decision's expected spend remains a vector by
unit/account/window: do not add dollars to percentages. Output includes exclusions
and uncertainty, even when no assignment is feasible. Decision `createdAtMs` is the
pinned snapshot time, and its ID is derived from the canonical inputs and planner
version; transport receipt times are separate audit metadata.

### Lease, resource claim and attempt

```ts
type ResourceRequest = {
  repoId: string | null; kind: 'seat'|'file'|'tree'|'port'|'service'|'machine-slot';
  key: string; mode: 'read'|'write';
};
type ResourceClaim = ResourceRequest & {
  id: string; attemptId: string; generation: number; state: 'held'|'quarantined';
};
type Lease = {
  schemaVersion: 1; id: string; attemptId: string; generation: number;
  revision: number; accountBindingRevision: string; charges: Charge[]; claims: ResourceClaim[];
  state: 'held'|'quarantined'|'reconciled'|'released';
  acquiredAtMs: number; lastBeatMs: number | null; expiresAtMs: number;
  stopReason: string | null; stopProofId: string | null;
  actualCharges: ActualCharge[]; unresolvedLiability: Charge[];
};
type Attempt = {
  schemaVersion: 1; id: string; project: string; card: number; cardRevision: number;
  decisionId: string; leaseId: string; generation: number;
  idempotencyKey: string; requestHash: string; launchToken: string;
  producerIdentityIds: string[];
  candidate: Candidate; actualModel: string | null; actualEffort: string | null;
  state: 'reserved'|'launching'|'running'|'awaiting_acceptance'|'stopping'|
    'reconciling'|'paused'|'accepted'|'failed'|'cancelled'|'expired';
  createdAtMs: number; startedAtMs: number | null; endedAtMs: number | null;
  failure: { domain: 'provider'|'account'|'model'|'machine'|'runner'|'task';
    code: string; infra: boolean; redactedTail: string | null } | null;
  turns: string[]; usage: UsageEvent[]; baseSha: string; artifact: Artifact | null;
  acceptance: Acceptance | null; swapCount: number; parentAttemptId: string | null;
};
```

`Artifact = {kind, commitSha: string|null, reportRef: string|null, contentHash,
noChangeReason: string|null, harvestRef: string|null}`. `Acceptance = {id, verifier,
cardRevision, attemptId, artifactHash, testedSha: string|null, drill, result:
'pass'|'fail', evidenceRef, atMs}`. Acceptance comes from an independently authorized
verifier, not the producing seat. A signed card-done note references this record.
Report/review/no-change artifacts can pass without a diff; they need their declared
report or explanation and independent drill evidence. For code, empty delivery with
no approved no-change artifact fails. An empty diff alone never defines failure.

Supporting scalar records complete the schemas above:

```ts
type MachineHealth = {
  cores: number | null; cpuPct: number | null;
  memUsed: number | null; memTotal: number | null; memPressurePct: number | null;
  swapUsed: number | null; swapTotal: number | null;
  diskFree: number | null; diskTotal: number | null; seatsRunning: number | null;
};
type BreakerScope = {
  domain: 'provider'|'account'|'model'|'machine'|'runner'; provider: string | null;
  accountId: string | null; model: string | null; machine: string | null;
};
type AccountOverride = {
  id: string; accountId: string; windowId: string; escrowPoolId: string;
  amount: number; unit: 'usdMicros'|'quotaMillionths';
  expiresAtMs: number; approvalId: string; reason: string;
};
type QualityPrior = {
  provider: string; model: string; effort: string; kind: string; difficulty: string;
  durationMs: number; tokenEstimate: number; capabilityScorePpm: number;
  successPseudoCount: number; failurePseudoCount: number;
  priceVersion: string | null; source: string; sourceDateMs: number;
};
type ActualCharge = {
  accountId: string; windowId: string; unit: 'usdMicros'|'quotaMillionths';
  amount: number | null; confidence: 'billed'|'estimated'|'unknown';
  eventIds: string[];
};
type UsageEvent = {
  id: string; attemptId: string; generation: number; accountId: string;
  requestId: string; segmentId: string | null; replacesEventId: string | null;
  measurement: 'delta'|'cumulative'; requestSequence: number;
  source: string; occurredAtMs: number | null; receivedAtMs: number;
  model: string | null; tokensByCategory: Record<string, number | null>;
  priceVersion: string | null; rawCurrency: string | null;
  rawAmountDecimal: string | null; conversionQuoteId: string | null;
  charges: ActualCharge[];
};
```

One executor attempt may contain multiple runner turns. Existing turn telemetry
keeps its IDs and dedupe. Add `executionAttemptId` and `generation`; do not pretend
each resumed turn is a new leased attempt. Actual model resolution preserves slice
3's order: observed model, explicit seat pin, then unknown CLI default. A requested
model is not proof of the model that ran. Segment attribution and unknown splits follow §5.4; requested models and
proportional token splits are never substituted for observation.

### B0 exported implementation contract (#14668)

`lib/dispatcher/schemas.mjs` exports the records above as PascalCase names ending
in `Schema`; `ObservationSchema(valueSchema)` constructs a typed observation.
Supporting exports include `AccountSchema`, `MachineSchema`, `SeatSchema`,
`FailureSchema`, `AttemptStateSchema`, `AdviseRequestSchema`, `DispatcherErrorSchema`,
`ERROR_CODES`, `SCHEMA_VERSION`, `MAX_ADVISE_CARDS`, and `MAX_ADVISE_BYTES`.
Records reject unknown keys and coercion; nullable fields remain required. HTTP
integration enforces the byte limit before parsing; these schemas enforce field
and collection bounds. Wire schemas validate data, not verifier authorization,
resource enforcement, DAG readiness, or transactional admission.

B3 gate ruling (#14674): `Candidate.model` is nullable only for the existing live
CLI-default seat/harness. `QualityPrior` additionally requires `rates:
{usdMicrosPerMTok: integer|null, quotaMillionthsPerMTok: integer|null}`,
`rateSource: string`, and `rateAsOfMs: integer`. Rates cover one million total
tokens. The planner computes each window's E as ceil(tokenEstimate × rate / 1e6);
any missing rate excludes the candidate as `no_estimate`. `Charge.maxLiability`
equals E in shadow output; it is not a reservation. B5 adds its in-flight bound B
and computes H at admission. Legacy rate seeds use the larger input/output price
from `engine/registry.template.json`, with timestamp zero and explicit provenance;
quota rates stay null until calibrated or supplied by an operator. Missing duration
and success priors are never fabricated to make those seeds launchable.
Unknown CLI defaults retain `model:null`. The #14777 follow-up permits measured
null-model priors for live defaults; missing measurements or rates still defer
with `no_estimate`. Nullable-model fitness cells remain deferred.

`lib/dispatcher/planner.mjs` exports pure `plan({snapshot, policy, cards})` and
candidate/evidence/fitness/priority helpers. It derives canonical candidate IDs,
uses `crew-v1` qualification, and returns shadow `Decision` data. It evaluates the
complete internal ready queue, including competing projects; the hub must authorize
inputs and filter outputs before exposing them. Batch IDs hash the sorted unique
project/card/revision set within the owning hub; B5 owns organization scoping,
immutable batch membership, durable counters, admission CAS and recovery probes.
The planner never advances a breaker or persists a fairness/exploration counter.
Resource keys must already have symlink aliases resolved by collection/admission;
the pure overlap check folds case conservatively and rejects traversal.

`CandidateScore` extends `Candidate` with `expectedMs`, `qualityProbabilityPpm`,
`sampleCount`, `poolLevel`, `normalizedCostPpm`, `rank`, and `constraints`.
Pool levels are `exact`, `without-machine`, `without-kind`, `without-effort`, `prior`.
Unknown estimates/probabilities/costs are null. `FitnessCell` names counts `judged`,
`passes`, `failures`, `pending`, `infra`; its bounds are `windowStartMs`/`windowEndMs`,
medians `medianDurationMs`/`medianTokens`, probability `probabilityPpm`, and provenance
`sourceVersion`. Dropped dimensions are null. `Breaker` uses nullable timestamps,
probe ID and last cause. These names freeze the previously prose-only fields.

`lib/dispatcher/snapshot.mjs` exports `canonicalJson`, `canonicalHash`, `deepFreeze`,
`createSnapshot`, `hashSnapshot`, `verifySnapshot`, `hashDecision`, and `hashCards`.
Canonical JSON sorts keys and unordered collections bytewise (by ID when present),
while retaining ready-card/project order and policy ranking/backoff order. Snapshot
hashes omit their own ID/hash; policy hashes omit their own hash; decision hashes
omit their own ID. Hashes use `sha256:<hex>`. Snapshot creation accepts all snapshot
fields except ID/hash and returns a deeply frozen content-derived identity.

`lib/dispatcher/policy.mjs` exports `createPolicy`, `hashPolicy`, `verifyPolicy`,
`projectMode`, `DEFAULT_POLICY`, and `LEGACY_POLICY_INPUTS`. The checked-in immutable
`configs/dispatcher-policy.json` is an off-by-default seed: timestamp zero denotes
built-in configuration, not a measured observation or activation event. Daily-limit
keys in this seed are provider templates; deployment must expand them to verified
account IDs. Deployment supplies real registered host bindings and policy creation
metadata. Empty roster/placement and quality priors cannot authorize placement.
Legacy inputs preserve the advisor roster, preferences, token forecasts, and catalog
with source provenance. Neither advisor nor catalog supplies bounded duration and
success pseudo-counts, so no complete quality prior is fabricated from those inputs.

`lib/dispatcher/store.mjs` exports `DISPATCHER_MIGRATION_ID`,
`DISPATCHER_SCHEMA_VERSION`, `DISPATCHER_MIGRATION_LOCK_SQL`, and
`DISPATCHER_SCHEMA_SQL`. The B6 runner owns the transaction, takes the advisory lock,
runs additive DDL, and records checkpoints only after successful commit. B5 supplies
the resumable historical projection; DDL itself does not claim backfill completion.
The DDL preserves legacy raw rows/IDs and enforces organization-scoped links and
admission identities. Claim overlap and release safety still require B5 transactions.

## 3. Hub interfaces and authorization

Use existing signed-request verification, replay protection, project scopes and
project-link rules. Reads require project read access; admission and cancellation
require project write/dispatch authority; policy, kill-switch override and account
binding changes require operator authority. A link alone never grants mutation.
Every attempt mutation validates caller identity, attempt ID and generation; an
adapter credential is bound to its registered machine and attempt. Never trust a
client-supplied account or cost to establish capacity.

### `GET /capacity`

Without a version parameter retain slice 2's response (`ts`, `budgets`, `burn`,
`machines`, `staleAfterMs`, `seats`) and rendering. Add `?version=1&project=trantor`
for the planning envelope; optional `snapshotId` requests a pinned retained view.

```json
{
  "schemaVersion": 1,
  "snapshotId": "s-104",
  "snapshotHash": "sha256:…",
  "projectionHash": "sha256:…",
  "hashKind": "projection",
  "projectionVersion": 1,
  "visibility": {"projects":["trantor"],"aggregates":["budgets","machine-headroom"],"redactionVersion":1},
  "asOfMs": 1796300000000,
  "policyVersion": "p-1",
  "localOnly": false,
  "snapshot": { "accounts": [], "models": [], "machines": [], "seats": [] },
  "degraded": []
}
```

The abbreviated snapshot above uses the complete schema in section 2 in production.
Serve from cached observations, never synchronously call providers. Refresh workers
update observations independently. Admission uses a shorter balance TTL than the
old display view's six-hour stale marker. On hub outage CLI/MCP return cached or
local capacity with `localOnly: true`, source age and no dispatch token.

### `POST /advise`

```json
{
  "schemaVersion": 1,
  "project": "trantor",
  "snapshotId": "s-104",
  "policyVersion": "p-1",
  "cards": [{
    "project": "trantor", "card": 15001, "revision": 3,
    "kind": "cli", "difficulty": "medium", "subsystem": "dispatcher",
    "size": "s", "deps": [], "needs": ["node"], "features": ["capacity"],
    "resources": [{"repoId":"trantor","kind":"file","key":"bin/capacity.mjs","mode":"write"}],
    "effectClass": "workspace", "artifactKind": "commit",
    "drillSpecId": "capacity-v1", "featureRegistryHash": "sha256:registry-v1",
    "drill": "capacity shows unknown values as unknown", "readySinceMs": 1796299900000,
    "pin": null
  }]
}
```

Response `200 {schemaVersion:1, decision: Decision}`. Omitted snapshot/policy IDs
mean “pin current now”; the response always names resolved versions. Persist the
redacted decision before returning its ID. Advice on proposed unsaved cards may use
client-local IDs through a separate `drafts` array and returns `dispatchable:false`;
it cannot be submitted to dispatch. Stored card revision, deps, claims, features, registry hash, drill specification and
hub-derived readySinceMs must match before admission. For stored cards the hub
computes readySinceMs when their dependencies first become accepted; it clears it
when readiness is lost. A client cannot age a card by supplying an earlier time. A cyclic DAG or duplicate card ID is `422`; no feasible
candidate is a successful `200` decision with reasons, not a server error.

### `POST /dispatch`

```json
{
  "schemaVersion": 1,
  "project": "trantor",
  "decisionId": "d-104",
  "card": 15001,
  "cardRevision": 3,
  "idempotencyKey": "batch-22-card-15001",
  "expectedPolicyVersion": "p-1"
}
```

Response on first admission is `202 {schemaVersion:1, attemptId, leaseId,
state:"reserved", generation:1, replayed:false}`. Exact repeat returns the same
attempt with its current state and `replayed:true`, including after completion.
Scope the key by organization/project and retain its request hash for 180 days;
reuse with another payload is `409 idempotency_conflict`. Clients must not rotate
keys on a transport timeout. One request admits one card; parallel groups submit
one request per ready card and tolerate partial admission. Replan rejected cards.

Return `409` for active attempt/resource conflict, stale card/policy/decision, lost
account binding or changed dependencies; `422` for incompatible schemas or invalid
claims; `429` for budget/breaker deferral with `retryAtMs` when known; `403` for
permissions; `503` for kill switch, missing durable store or unavailable admission.
Fleet/project kill immediately blocks new admission and enqueues stop commands for
its live attempts; it does not release their leases. Turning kill off does not
restart them automatically. Errors have `{schemaVersion:1, code, reasons:[{code, resource, retryAtMs}], retryable}`
with scoped/redacted resources. Never silently select a different candidate from a
submitted decision. A replan creates a new decision before admission.

Supporting signed routes: `GET /dispatch/:attemptId` for reconciliation;
`POST /dispatch/:attemptId/heartbeat` with `{generation, sequence, launchToken,
processIdentity, usageThroughEvent}`; `POST .../events` for ordered usage/artifact
receipts; `POST .../stop` for cancel/kill; `POST .../acceptance` for verifier evidence.
A repeated event ID is a no-op; lower generations are fenced. Policy routes are
`GET /dispatcher/policy` and `POST /dispatcher/policy/activate` with expected version,
new immutable version, reason and approval ID. `POST /dispatcher/control` changes
kill flags or records a bounded override; it cannot discard unresolved liabilities.

CLI adds `capacity --json`, `advise --json --snapshot <id>` and `dispatch --json`.
MCP adds `relay_capacity` and a thin dispatch wrapper; existing `relay_advise` keeps
its old request shape through a compatibility translator. Existing advisor and
Scrooge commands stay usable in shadow mode. `dispatch` launches only with slice
7's admission gate; the preflight slice cannot bypass its dependency on slice 7.
The desktop reads the same decisions, errors and controls.

### 3.1 Independent verification service and authority

B6 adds `lib/dispatcher/verifier.mjs` and `bin/verify-dispatch.mjs`. The hub queues
verification jobs; the separate verifier worker runs on a registered machine under
its own signing identity and OS process, with an immutable artifact checkout. It
has no producer session credentials. Read-only reports use their hashed stored
artifact; executable drills use a clean checkout at the declared SHA, a separate
writable test-output directory, bounded resources and the feature probes below.
Existing crew dispatch launches production work; it cannot claim verifier identity.

An operator with project `owner` scope registers/revokes a `VerifierGrant` using
`POST /dispatcher/verifiers`. Record `{id, identityId, project, machine,
allowedDrillSpecIds, expiresAtMs, grantedBy, revokedAtMs}`. A verifier needs both
existing project `approver` scope (or owner) AND this active explicit grant. No new
role rank is invented. Registration uses existing authenticated owner checks;
project write/dispatch authority alone is insufficient. Snapshot/executor schemas
add `producerIdentityIds` to each attempt, recording signing identity, delegated
runner identity and producing session lineage, including replacements; an orchestrator that only requested dispatch is not a
producer unless it also executed artifact-producing work. An identity
in that set cannot register itself for the job or submit its acceptance even if it
also holds owner/approver scope. Aliases and delegated keys resolve to the same
registered principal; unrelated credential strings are not proof of independence.

`POST /dispatch/:id/verify` takes `{schemaVersion:1, artifactHash, cardRevision,
drillSpecId, featureRegistryHash, idempotencyKey}` from the project orchestrator
(write scope). It validates an immutable published artifact and enqueues one job:
`{id, attemptId, artifactHash, testedSha, cardRevision, drillSpecId, probeIds,
registryHash, state:'queued', verifierGrantId:null, nonce, expiresAtMs}`. Return 202
with the job ID; repeat returns that job. A worker claims only jobs within its grant
and host capabilities via `POST /dispatcher/verification-jobs/claim` with
`{grantId,machine,capabilityReportHash}`; the hub selects the oldest matching job
atomically. `POST /dispatcher/verification-jobs/:id/heartbeat` takes
`{jobNonce,sequence,processIdentity}` from that leased verifier, not a producer
adapter. These operations routes use the same signature/replay checks. B6 starts
`bin/verify-dispatch.mjs` through the existing stable-node supervisor on each
registered verifier host, configured with its grant and dedicated credential. No
worker is started implicitly inside an untrusted producing session. The hub assigns a 30-minute job lease with 30s worker beats;
expiry revokes the job nonce, cancels its worker and requeues only after stop proof.
It never reruns production work. Verification resources and any model spend use
the same admission/claim rules with purpose=verification, excluded only from the
production fairness/exploration counters. A budget is not bypassed by verifier role.
If no independent verifier is registered, acceptance remains pending and alerts;
never promote the producer's test report into a pass.

Drill specifications are owner-approved, versioned records mapping `drillSpecId` to
argv/environment allowlists, timeout and evidence requirements. Card prose is not
an executable command. Manual UI/report review is an explicit spec with a signed
human verdict and evidence, not an assumed shell exit code. A human verifier uses
an independently registered owner identity and the same API/job binding.

`POST /dispatch/:id/acceptance` takes `{schemaVersion:1, jobId, jobNonce,
cardRevision, artifactHash, testedSha, drillSpecId, probeResults, result,
evidenceRef}` signed by the job's currently leased verifier. The hub checks project
scope, active grant, job ownership/nonce, independence, immutable artifact hash,
registry/spec versions, host, and current card revision before committing. Reject
producer/adapter credentials or revoked grants with 403; expired/replayed-conflicting
jobs, stale artifacts or revisions with 409. Exact duplicate result is idempotent.
Evidence is redacted and content-addressed; required feature probes must pass (a
skip is pending). The hub fills verifier and timestamp from authenticated state.
Only after this transaction may the orchestrator's done move reference the resulting
Acceptance ID; a text done note alone cannot create fitness success. Conflicting
results are preserved as audit events and require a fresh verification job, never
last-write-wins. Failed drills retain the prior attempt's failure on a later rescue.
D21 tests this trust chain, including forged producer acceptance and revoked keys.

## 4. Deterministic planning, fitness and recovery

### Eligibility and scheduling

1. Validate cards and reject cycles. Ready means every dependency is independently
   accepted and done at the pinned revision. Testing, blocked or failed dependencies
   wait. Only ready cards enter actual parallel groups. Future DAG work may appear as
   a separate forecast with no launchable assignment.
2. Apply signatures/scopes, kill flags, required tools/credentials, adapter features,
   quality floors, account freshness/reserves, machine headroom and resource conflicts.
   Validate all windows, including both 5h and 7d. Missing estimates are not zero.
3. Apply R9 precedence from independent facts: scoped open breaker blocks ordinary
   work; invocation within 24h permits it; unknown live CLI-default use permits only
   that existing seat/harness once it is free; fresh entitled/listed allows a pinned
   or bounded exploration candidate; stale/unknown with no live evidence defers.
   A discovery timeout cannot erase a newer successful invocation. Discovery may
   lower confidence without rewriting observed model identity.
4. Sort ready cards by priority, then estimated downstream critical path, ready time,
   project ID and card ID. Priority is R14's base (1,.7,.5,.35,.25 thereafter) ×
   deadline (2 in last 48h, else 1) × aging (1+.05/hour, capped 2), capped 4.
   Overdue deadlines retain the multiplier; aging starts at dependency acceptance.
   Enforce capacity using a working copy of snapshot liabilities/claims as each
   assignment is selected, so a single plan cannot double-book its own proposals.
5. For each card, expected time is median attempt duration / estimated acceptance
   probability. Use only candidates meeting the capability floor, then form the
   set with expected time <= 1.10 × the minimum. Choose its lowest normalized cost;
   ties use expected time then bytewise candidate ID. No locale-dependent sort.
   Store all component scores and pool levels in the explanation.

For prepaid cost, normalize estimated microdollars by the free daily allowance
(minimum of daily and cash availability); for subscriptions use estimate / free
window allowance and take the maximum across its windows. This puts cost in units
of fractional available capacity. Retain raw dollars and quota shares alongside it.
A zero/negative denominator is ineligible. Quality and expected time precede cost;
expiring quota cannot justify useless work. The PRD's expected-time formula is a
heuristic, not a claim that retries/review take zero time; measure complete accepted
card cycle time separately and recalibrate priors against it.

### 4.1 Fairness counter and admission arbitration

Priority decides order, not preemption. The authoritative counter `admissions` is a
monotonic integer per organization across all projects/accounts. Initialize it to
zero once in the migration, persist it in PostgreSQL, and never reset it at midnight,
policy change or hub restart. Count only a first successful production admission:
replays, rejected requests, probes, verification and resumed generations do not
increment it. Snapshot includes this counter and `schedulingRevision`.

When `(admissions + 1) % 10 == 0`, reserve the next scheduling opportunity for the
oldest feasible ready project whose fairnessWaitSinceMs is >=20h old, ordered by
that timestamp, then oldest hub readySinceMs,
project ID, then card ID. Choose its oldest feasible card; otherwise use R14 order.
Initialize fairnessWaitSinceMs when a project first has ready work; clear it when
that queue empties. After granting a fairness card, its wait anchor resets to the
commit time for its remaining queue (individual card ages used in R14 do not reset).
A project with no feasible card does not consume the opportunity; ordinary work may
use it. This guarantees opportunities under available capacity, not a deadline.

The planner simulates this counter increment in assignment order and includes
`expectedAdmissionCounter` per assignment. At commit, admission locks the organization,
recomputes the feasible fairness winner from current authorized internal queue data,
and compares it with the requested card and counter. A mismatch returns 409
`schedule_changed` and requires replan; no silent reorder. Concurrent requests for
a parallel group may be partially admitted and retried after replan. This serial
commit order is deliberate: callers cannot bypass fairness by dispatching only the
high-priority cards from a plan. No counter increment occurs without the lease commit.
The internal snapshot pins the complete readyQueue needed for feasibility and
arbitration. The hub runs the pure planner over that queue and the requested batch,
then filters the response to the caller; the API cannot suppress a competing project
by omitting its cards. It returns a scoped waiting reason when another project owns
the next opportunity. Global arbitration stays inside the hub; other projects'
card contents and resource names stay hidden.
Priority edits use compare-and-swap, effective next snapshot; conflicts return 409.

### Verified fitness and exploration

Task kinds are `ui`, `frontend-logic`, `backend`, `hub`, `cli`, `rust-native`,
`test-fix`, `research`, `review`, `docs`. Unknown strings are retained for display
but skip kind-specific cells and use difficulty-only fitness with the other
available dimensions. Use a trailing 30-day window. A cell is provider/model/effort/harness/kind/difficulty/
machine; five independently judged non-infrastructure attempts permit that cell.
Otherwise drop machine, then kind, then effort; fall back to a versioned capability
prior if no parent has five. Record pool level and sample count. At a measured cell,
use a beta(1,1) prior for probability: `(passes+1)/(judged+2)`; duration and tokens
use medians of judged attempts with known observations. Unknown costs and pending
acceptance do not enter a denominator as zeros. No available duration/usage estimate
means no autonomous assignment for that candidate.

Task failures, failed drills and bounces are negative outcomes; `asked`, `blocked`,
`testing` and process exit 0 stay pending until judged. An accepted report, review or
no-change artifact is a success. A rescuing attempt never inherits its predecessor's
failure. Record all attempt costs in cumulative card cost and elapsed time from
ready to independent acceptance, including waits, retries and review. Runner/machine
crashes affect host reliability, not provider quality; auth/quota failures affect the
relevant account's availability, not a model's ability. A quality exclusion needs an
operator approval record. The planner may propose one with evidence, never silently
bench a model as unavailable because its quality estimate fell.

### 4.2 Deterministic exploration selection and counters

A candidate is under-sampled if its exact seven-dimensional cell has fewer than
five judged non-infrastructure attempts in the trailing 30 days, even if a pooled
estimate is usable. All hard eligibility filters and a bounded cost estimate still
apply. Low-risk means easy/medium, read-only or isolated workspace, no external
effects, a drill, known budget and qualified cancellation/write capabilities.

The hub creates immutable batches of unique `(project,card,revision)` IDs, with
batchId derived from the organization and canonical sorted revision set (not a
caller-supplied random string), ordered
by the planner's scheduling order; a revision cannot join a second active batch.
Advice previews allocate nothing. An eligible batch of N low-risk cards offers at
most floor(N/10) exploration slots, zero when N<10. Slots are assigned by ascending
SHA256 of `(policyVersion,batchId,cardId,revision)` bytes among low-risk cards with
an eligible under-sampled candidate. For each slot choose the eligible candidate
with the fewest exact-cell samples, then lowest SHA256 of
`(snapshotHash,batchId,cardId,candidateId)`, then bytewise candidate ID. Store these
allocations in the decision. There is no RNG or client-selected “explore” flag.

An additional rolling-24h per-account cap uses successful production admissions,
not proposed cards: let N be distinct low-risk card revisions already admitted on
that account in `[now-24h,now)` and X those admitted as exploration. A proposed
exploration is allowed only if `X+1 <= floor((N+1)/10)`. Normal admissions increase
N; exploration increases both N and X in the same lease transaction; replay never
increases either. Expiry of the 24h window is event-time based on hub admission time,
not a periodic counter reset. Do not revoke running work when older rows age out;
block further exploration until the inequality holds. Also debit the immutable
batch slot on success. This means the tenth low-risk admission can be the first
exploration; splitting/replaying batches cannot create quota. If its account slot
is unavailable, replan that card as normal or wait; never transfer a slot implicitly.
Pins still require hard filters. Recovery probes have their own counter, never
quality credit or an exploration slot. D19 covers these boundary cases.

### Circuit-breaker recovery

`Breaker = {id, scope:{domain,provider,accountId,model,machine}, state:'closed'|'open'|
'half-open', failureCount, openedAtMs, retryAtMs, probeAttemptId, lastCause}`.
401/403 scopes to account/model entitlement as supported by the error; 429 scopes to
the affected account/window; upstream outage may scope to provider. Machine/node
failures scope to their machine/runner only. Redact tails before storage.

On a qualifying failure open immediately. Backoff starts at 60s, doubles to a 30m
cap, and never precedes provider Retry-After or known quota reset. 401/403 also needs
changed credential/entitlement evidence or operator-requested recheck. After the
boundary, atomically admit exactly one half-open probe per scope. Ordinary dispatch
remains blocked. A probe is a minimal bounded, effect-free invocation with a real
budget lease, max output/cost, separate attempt purpose and no fitness credit.
Only the adapter may request it; a user cannot mark an arbitrary task “probe” to
bypass eligibility. Success closes that scope; failure reopens with the next backoff.
An unknown budget defers the probe and alerts for account repair or an authorized
bounded allowance. Recovery probes and cold-start exploration are separate counters.

## 5. Durable admission and spend accounting

### Store transactions

Add dispatcher tables alongside the existing PostgreSQL store: snapshots, policies,
decisions, attempts, leases, window balances, usage events, claims, breakers,
acceptances, verifier_grants, verification_jobs, budget_asks,
account_bindings, account_binding_repairs, attempt_generations, audit events,
idempotency receipts and launch outbox. New tables are
organization-scoped; payloads can be JSONB with explicit unique/indexed keys.

The following storage records complete §3.1; codex-8 owns their additive DDL in
`lib/dispatcher/store.mjs` under migration `dispatcher-v1`, while B6 owns the verifier
and operations routes. No verifier worker gets direct table write credentials.

| Table | Required persisted columns and constraints | Lifecycle |
|---|---|---|
| `verifier_grants` | `org_id`, `id` PK within org; `identity_id`, `project`, `machine`, `allowed_drill_spec_ids`, `expires_at_ms`, `granted_by`, `revoked_at_ms`, monotonic `revision`; FK to registered identity within org; index `(org_id,identity_id,project)`; all authorization reads check revocation/expiry | Owner-only registration/revocation; append audit event in the same transaction. Revocation immediately invalidates job claim/acceptance, cancels an active worker and requeues only after stop proof. Keep referenced records at least 180 days. |
| `verification_jobs` | `org_id`, `id` PK; `project`, `attempt_id`, `artifact_hash`, `tested_sha` nullable for reports, `card_revision`, `drill_spec_id`, `registry_hash`, ordered `probe_ids`, `state`, `verifier_grant_id` nullable until claim, `grant_revision`, `nonce_hash`, `claim_sequence`, `lease_expires_at_ms`, `last_beat_ms`, `process_identity`, `stop_proof_id`, `result_hash`, `acceptance_id`, `created_at_ms`, `updated_at_ms`; composite org-scoped FKs to attempt/grant/acceptance | States queued, running, stopping, reconciling, passed, failed, cancelled. One nonterminal job for `(org,attempt,artifact_hash,card_revision,drill_spec_id,registry_hash)`; claim/renew/result CAS on state, claim sequence and current grant revision. Nonce plaintext appears only in the signed claim response. Result hash is write-once; retain job/result with attempt evidence for 180 days and longer while unresolved. |

Queued jobs have null grant/nonce/claim timing/process/result fields. Running jobs
require a live grant revision, nonce hash, positive claim sequence and lease deadline.
Passed/failed jobs require a result hash and acceptance ID; verifier infrastructure
failure cancels/requeues the job after stop proof instead of manufacturing a failed
production drill. CHECK constraints enforce these shapes; all foreign keys include
org_id and route checks require the job project to match its attempt and grant.

The job-create idempotency key is unique by `(org,project,route,key)` and binds its
request hash. Reissue after a failed/cancelled job uses a new key and job ID without
erasing the prior result. `acceptances` has a unique `(org,job_id)` constraint; a job
result and its acceptance commit together. §5.5/§5.6 control records use the same
route-scoped idempotency store. `attempt_generations` has PK `(org,attempt_id,
generation)` and unique launch token; replacing an attempt's current generation
never deletes old token, usage or stop-proof history. All these tables participate
in the §5.2 migration and §5.3 restart recovery before admission opens.

Admission takes one PostgreSQL transaction and an organization advisory transaction
lock (small fleet, no need for distributed fine-grained locks initially). Read active
policy, authoritative card revisions/dependency status, account windows and all
active claims inside it. Serialize card-status/policy/account mutations affecting
admission through the same lock. The existing in-memory card view is insufficient:
route integration must persist those changes before acknowledging them, and must not
later overwrite transactional revisions from a stale projection.

Unique constraints: `(org,project,idempotency_key)`, one nonterminal attempt per
`(org,project,card)`, `(org,event_id)` for usage, and `(org,launch_token)` for commands.
The guarded claims table enforces prefix overlap in application code under the same
lock; exact keys alone cannot detect tree/file overlaps. Reserve every required
window and resource or roll back all of them. Commit attempt, lease, audit and outbox
before any launch. If the commit acknowledgement is lost, lookup by key resolves it.
No provider/network call occurs while holding the transaction lock.

The worker claims an outbox row, then calls `launch(launchToken, ...)`; a resume
uses the same protocol with the new generation token and approved checkpoint. The adapter
persists its token-to-process identity before acknowledging launch and supports
`observe(launchToken)` after a lost response. Restart recovery observes pending
launches before retrying. If the adapter cannot disprove a prior launch, mark
reconciling; never issue a second start. Restart of the hub rebuilds liabilities
before taking new admissions. Persistence failure turns off new admission immediately.
Idempotency makes requests repeatable; it does not claim exactly-once external effects.

### 5.1 Outbox retry, visibility and poison protocol

Outbox row: `{id, attemptId, generation, command:'launch'|'resume'|'observe'|'stop',
launchToken, state:'ready'|'claimed'|'complete'|'poison', deliveryCount, nextAtMs,
claimedBy, claimExpiresAtMs, lastError, payloadHash}`. Claim with `FOR UPDATE SKIP
LOCKED`, commit before I/O. Visibility is 60s; worker extends its claim every 10s
while alive. Each adapter RPC has a 15s deadline. A timed-out RPC is uncertain,
not evidence that the process failed to start. Worker claim expiry authorizes only
another observe/reconcile pass on the same token; it never authorizes a blind spawn.

For retryable *proved-not-started* launch responses, make at most five deliveries
with delays 1s, 5s, 30s and 120s after the first four failures, raised to Retry-After
when present. Before each delivery recheck lease, generation, policy and kill state.
Retry never extends the production lease by itself. The adapter's `not_started`
receipt must prove a durable rejection before spawn with no child/provider request;
absence of a process in an untrusted/stale lookup is not that proof.

Successful observe/launch records the process and moves launching -> running.
Unknown outcome moves it to reconciling, retains all liabilities and schedules
observe with the same bounded backoff. At the fifth unresolved observation poison
the outbox row and alert; keep the attempt reconciling, claims quarantined and
budget held. No replacement is permitted. An owner may request reconciliation
again after repair, appending a fresh outbox row for the same token/generation; it
cannot discard the poisoned history or mint a new launch identity.

A permanent rejection (invalid manifest, unsupported capability, bad signature) or
exhausted retries with a *proved-not-started* receipt moves reserved/launching ->
failed in one transaction, records infrastructure cause, cancels the command and
releases proven-unused holds/claims. The active-card constraint then clears. Any
incurred usage is settled first; uncertainty follows reconciling instead. Stop
commands also retry up to five deliveries; poison leaves stopping/reconciling and
never releases resources. Operator repair of a definitive failed launch requires
a new reviewed decision/idempotency key and consumes the automatic swap budget if
initiated automatically. Lease expiry cancels undispatched launch rows; a claimed
row must recheck its generation before spawn. D22 injects each crash boundary.

### 5.2 Legacy telemetry migration and owners

B0/B5 owner codex-8 defines migration `dispatcher-v1` in
`lib/dispatcher/store.mjs` and resumable backfill in new
`lib/dispatcher/migrate-attempts.mjs`. B6 integration owner runs it through new
`bin/migrate-dispatcher.mjs`, owns the existing PG-store wiring, and keeps admission
off until the recorded migration/checkpoint completes. glm-5 owns ingestion and
read projections; kimi-9 owns new runner fields. These are separate explicit file
sets in §8, not permission for one seat to edit another's migration glue.

Under a database migration advisory lock, one transaction creates dispatcher tables
and adds nullable `execution_attempt_id TEXT`, `execution_generation BIGINT` and
`execution_segment_id TEXT` columns to `turns`, plus an index on
`(org_id, execution_attempt_id, ts)`. Check constraints require either all links null
or a non-null attempt ID with positive generation (segment may remain null when
unknown). Add a composite organization/attempt foreign key. Keep the existing
`(org_id,id)` primary key and raw JSONB `row`, so dedupe and rollback readers remain
unchanged. Persist schema revision/checkpoint in `dispatcher_migrations` only after
DDL commit; rerun uses catalog checks and is idempotent.

Historical rows get null links and `provenance:'legacy'` in the new projection,
without rewriting raw JSON or inventing a leased attempt from a card/final assignee.
Backfill scans stable `(org_id,id)` order in 1000-row transactions, records the last
key and counts, and resumes after crashes. An optional link is permitted only from
an existing authenticated execution launch manifest/turn binding, with generation,
project, producer identity and time checked. No such evidence means null forever.
Backfill never fabricates acceptance or splits mixed usage. Late v1 rows follow the
same null projection, so rows inserted behind the cursor need no inferred repair.
Verify before/after row counts, original IDs and raw-row hashes; mismatches stop the
migration. No migration deletes old telemetry, advances the shipper cursor or loses
rows it does not understand.

Ingress first deploys dual-version support: keep v1 and nested `attempt` intact;
v2 adds executionAttemptId/generation/segmentId at top level and preserves the same
turn-row dedupe ID. For a dispatcher-managed turn, verify the signing principal,
project, attempt generation and launch binding before populating indexed links.
Unbound/forged v2 links are rejected, never downgraded to v1 success. New runner
emission switches to v2 only after hub capability negotiation; otherwise managed
launch is refused and unmanaged legacy telemetry continues. Default
`/telemetry/attempts` remains the legacy projection; `?version=2` exposes executor
attempts with explicit pending/legacy status. Duplicate v1/v2 payloads for one turn
cannot replace known usage silently: an authenticated link-only reconciliation
updates null link columns with an audit event, leaving raw evidence unchanged.

Deploy order: DDL/backfill -> dual readers/ingress -> v2 runners -> acceptance
service -> read-model comparison -> admission. Rollback turns admission off and
keeps additive columns/tables, v1 readers and dedupe intact. D23 verifies mixed
versions, replay and interrupted backfill before promotion.

### 5.3 Admission latency and snapshot recovery

Measured on the deployment's registered hosts and PostgreSQL instance, admission
from authenticated request arrival to durable reserved response must have p95 <=1s
and p99 <=2s over 1000 requests with 20 concurrent clients across two projects.
Measure successful and denied calls separately; exclude client network RTT and
provider launch time, include lock wait and durable commit. Budget 250ms lock wait,
500ms transaction work; set lock_timeout=250ms and statement_timeout=750ms. A timeout
rolls back with `503 admission_busy`, Retry-After 1s, and the same idempotency key
must be reused. No timeout becomes implicit admission. Alert if p95 breaches for
three consecutive one-minute windows; defer promotion until D23 passes. New provider
I/O must not enter the transaction to satisfy the target.

Snapshot building target is p95 <=500ms for 200 ready cards, 100 models, 100 active
leases and 10k retained fitness rows, after aggregation; refresh at most every 30s
or coalesce dirty-source changes for 1s. Build from one repeatable-read transaction
at a specific ledger/queue revision, never independent queries across revisions.
If the build fails, preserve the previous immutable snapshot with its original age;
do not retimestamp it to look fresh. Advise may display it as stale; dispatch still
requires fresh evidence/revision checks and never rebuilds synchronously under its
admission lock. Cached reads retain D1's <1s target.

On hub restart keep admission closed, then: (1) migrate/validate store version;
(2) load active policy, grants, account bindings, persisted usage and counters;
(3) reconstruct all held/quarantined leases and claims from nonterminal attempts,
checking unique keys and conservation totals; (4) recover outbox claims through
observe/stop, not launch replay; (5) refresh source observations, rebuild fitness
and accepted-dependency projection; (6) commit and hash a fresh immutable snapshot,
then enable admission only for scopes with reconciled liabilities. Uncertain
attempts keep holds and block their resources; corruption/conservation mismatch
keeps the whole affected account/project closed and alerts.

Retained snapshot IDs remain usable for historical pinned advice if their hash,
schema, referenced policy and authorization projection validate. Restart alone
neither changes an ID nor invalidates history. Missing/purged payload returns
410 `snapshot_gone`; hash/version corruption returns 409 `snapshot_invalid` and
an alert. An old but valid snapshot does not authorize dispatch: policy version,
scheduling revision, grants, card readiness, live holds and freshness are rechecked;
changed facts yield 409 `snapshot_stale` with a replan instruction. Unsupported old
planner versions allow historical display only, not claimed deterministic replay.
D23 covers restart during build, corrupted snapshots and stale decisions.

### Accounts, reserve and unknown data

Each account/window is a single fleet pool. Several orchestrators on the same account
share one 15% reserve, not 15% each. The operator may raise it explicitly for their
aggregate demand. A Kimi, GLM or Qwen account hosting an orchestrator gets the reserve
too; the earlier “crew providers have no reserve” clause applies only when none of
that account's live orchestrators uses it. Keep the reserve until the orchestrator
registration is explicitly ended or its uncertain execution is reconciled, not just
until presence is briefly stale.

For subscriptions, reserve is 15% of full window capacity. For prepaid, reserve is
max(15% of daily limit, $0.25), protected against both the daily allowance and cash
balance. Orchestrator work may draw the protected portion; ordinary crew attempts
may not. Orchestrator usage still enters the shared ledger and daily total. Reserve access
is tied to an operator-registered orchestrator identity; clients cannot self-label
a crew request as orchestration to bypass it. Before an account enters admit mode,
all automated launch paths using it (including legacy wrappers) must pass admission
or be disabled. Untracked/manual account use must be bounded in the shared ledger;
if it cannot be bounded, autonomous admission on that account is deferred.

Admission for each window requires:

```text
fresh remaining - protected reserve - unreflected liability >= new max liability
```

Unmapped account, stale/unknown balance, missing reset information for a limited
window, unknown price or unbounded required spend => defer with a specific reason.
A synthetic seat account is display-only, never a fresh allowance. Operator repair
can bind the account, or grant a signed, expiring, amount-limited allowance charged
to a specified real/shared escrow pool. It cannot create unrelated per-seat pools.
No manual pin, cached plan or legacy advisor output bypasses this rule.

All receipts have source ID, account, model, tokens by billing category, price
version, currency, occurrence time, received time and confidence (`billed`, `estimated`,
`unknown`). Store raw currency; USD conversion must name its fixed conversion quote,
and absent conversion means unknown. Reuse Scrooge ledger event IDs so importing its
receipts does not double-count one-shots. Crew provider usage and costs are new work
in the accounting package; slice 2's current “built” status covers observation only.

A balance observation carries an accounting watermark when available. Deduct usage
and liability not already covered by that observation. For a watermark-less window,
create a conservative epoch with anchor R0 from a fresh observation taken while no
unresolved request exists. Let U be the sum over requests since that anchor of the
larger of known usage and its still-unresolved upper bound (settled requests keep
their accounted charge; unknown retains its bound). Available before reserve is
`min(R0 - U, latestFreshRemaining - unresolvedUpperBounds)`, clamped at zero. Every
usage/request appears once in U; replacement billing events supersede estimates,
not add to them. No higher observation replenishes R0 during the epoch. A new anchor
requires all requests reconciled and a fresh observation known to include their
billing, or a proved provider reset with old liabilities separately carried. If
neither proof is available, defer further admission after the conservative budget
runs out. Unknown original anchor is unknown capacity. This may underuse quota;
it never double-credits an unwatermarked replenishment.

### 5.4 Usage segments and the stop-loss spend source

Each provider request has a durable requestId assigned before sending. The adapter
records the execution attempt/generation, turn ID, actual model/effort and a
monotonic sequence; usage receipts identify that request. A segment is a contiguous
run of requests with the same observed provider/model/effort/account within one
attempt. Start a new segment at the first request with a changed tuple (including
unknown -> known); persist its ID and start/end request sequences. If only a
turn-level model is known, assign its usage only when the whole turn is known to
use that model. Mixed/unknown totals stay in an unattributed segment, with full
attempt/account charges retained; do not split by duration or estimated token share.
Independent acceptance credits an attempt's known segments only when the verifier's
evidence attributes that segment's artifact contribution; otherwise model-quality
credit stays unscored while cumulative card cost/time remains complete.

Normalize receipts into a per-request, per-window usage register. Deltas accumulate
once by event ID; cumulative samples replace lower sequence numbers; billed receipt
`replacesEventId` supersedes that request's estimates. Never sum the same request's
estimated and billed totals. A later higher billed correction increases usage;
a lower correction can release liability only through reconciliation. Keep raw
receipts and provenance for audit. An unmappable event freezes the affected account
for reconciliation rather than disappearing from stop-loss accounting.

For each window w, `S_w` is the sum of its request registers, preferring billed
values and otherwise conservative estimated charges from token categories and a
pinned price/quota bound. Both billed and estimated confidence count toward
stop-loss; estimated is labelled as such in the ask. Unknown usage substitutes that
request's maximum liability, not zero, and also stops new provider calls until a
usable observation/bound is restored. A bound violation triggers stop immediately.
Evaluate independently for every window: stop if ANY `S_w > ceil(1.5 * E_w)`;
never sum dollars with quota or average a breach away. E_w is the estimate frozen
at the last approved reservation increase. E_w=0 with positive usage also stops.

The supervisor evaluates this register before each provider call and on every
receipt; a 30s heartbeat flush is the maximum reporting interval, not the only
check. Adapters unable to observe streaming usage must use a bounded max-call
allowance charged before launch and cannot start another call until reconciliation.
The hub repeats the check on ingestion; either side may initiate the same idempotent
stop. Laggy token telemetry alone cannot advertise enforceable prepaid limits.
D10 covers estimated, billed correction, unknown, multi-window and mixed-model data.

### Measured subscription quota rates

The policy draft calibrates each account/window from successive balance observations
in versioned dispatcher account evidence. Tokens are structured non-cache `input +
output` from turns recorded in `(previous observation, next observation]`, across
all projects on the account; cache reads and writes are reported separately and are
not added to this denominator. Historical seat bindings at the turn's end timestamp
attribute usage to an account. Current bindings never backfill old turns. Failed
turns still consume quota and therefore contribute when their usage is known.

A qualifying interval has known balances, unchanged known reset time beyond the
interval end, non-increasing remaining quota and positive known tokens. Conflicting
latest receipts, unknown usage, resets and balance increases exclude the
interval with a named reason. For each observation timestamp, select the row with
the latest `remaining.receivedAtMs`, across reporters, including same-machine
statusline corrections to a cached balance snapshot. A conflict at the same latest
receipt timestamp still excludes its neighboring intervals. Report this rule as
`latest_received_at_per_observed_at` and retain selected sources and latest receipt
details. Repeated observations and turn IDs count once. Each
window's rate is the median of consumed quota millionths per million tokens, rounded
up to an integer. `quotaCalibrationMinimumIntervals` defaults to 5; below that count
the rate remains null. These are estimates from completion-time telemetry, not
per-request billing measurements or enforceable spend bounds.

The planner currently applies one scalar `quotaMillionthsPerMTok` to every quota
window. An account receives that scalar only when **every active quota window** has
enough qualifying intervals; it is the **maximum of the per-window median rates**.
This deliberately overestimates charges in cheaper windows so admission defers
rather than understates their consumption. Any deficient window leaves the account
rate null with a reason naming the window. The summary retains each window's rate,
interval count, evidence period, exclusions and the selected maximum. Priors are
seat-scoped for subscription accounts so different accounts cannot share a measured
rate accidentally. `rateSource` is `measured:<n> intervals` for the selected window,
and `rateAsOfMs` is its last qualifying observation. Prepaid USD rates retain their
existing price-table source. Changing the planner to use a window-specific rate
vector must preserve these provenance and minimum-evidence requirements.

The attribution summary reports both matched turns and distinct exclusions for
`before_seat_history`, `no_seat_history` and `unbound_account`; historical unknowns
must not imply that current joins fail or justify inventing an old binding. Each
account reports its provider, type, attributed turns and turns with structured usage.
An always-null provider quota is `balance_not_reported`, retaining the provider's
detail (for example Qwen's console-only percentage or Kimi's expired OAuth login).
Prepaid USD accounts are explicitly `not_applicable:prepaid_usd` for calibration.
Normalize provider ISO reset strings and Unix seconds to milliseconds at the
evidence bridge. Calibration also repairs seconds in older evidence; a reset
already stored as null stays unknown and requires new observations.

### Stop-loss, daily reset and bounded liability

Let E be the predicted charge. Reserve H = ceil(1.5 × E) plus the adapter's maximum
additional in-flight call charge for every window. The displayed estimate remains E;
H is the admission liability. For an adapter without a meaningful usage bound, only
shadow/manual non-dispatch operation is supported until a bounded budget mechanism
is implemented. Token-based quota conversion requires an account-specific conservative
bound; a token count alone is not a measured percentage of a provider window.

At observed spend >1.5E, stop new tool/provider calls, cancel or stop the execution,
and enter stopping/reconciling. Post an ask with actual spend, held liability and
requested top-up. After stop proof, show paused. §5.5 defines the only approval
route and its atomic reservation/generation update; §5.6 defines binding repair.
Rejection cancels only after stop/effect proof and usage reconciliation. Outstanding calls remain liabilities while paused.
The request for more does not extend a lease or authorize spend by itself.

The daily limit is an admission limit with bounded in-flight liability; never market
it as an instantaneous provider billing cap. If an adapter cannot bound overshoot,
it cannot participate in autonomous prepaid enforcement. Reconcile actual overages,
freeze new admission and alert. Reaching the day's limit denies new leases. At UTC
midnight, create a new daily window; never clear old leases. Work that can cross a
boundary reserves its maximum unresolved charge against the next daily window too.
Delayed receipts debit the occurrence day's ledger; unknown occurrence retains a
hold in both possible days until reconciled. A provider quota reset similarly cannot
launder an unresolved request into free capacity.

### 5.5 Stop-loss top-up approval contract

B6 owns these routes in `hub/routes/dispatcher-operations.mjs`; B5 supplies the
transactional lease methods in `store.mjs`/`admission.mjs`. The financial approver is
an authenticated **human operator with an explicit organization-wide `*` scope at
role `owner`**, checked against the registered principal and project-link rules.
A project-only owner, project approver, ordinary write/dispatch principal, producer
principal or adapter credential cannot approve a top-up. `scopeAllows(...,"",owner)`
is not sufficient if it accepts project-scoped owners; require the explicit `*`
owner scope. Shared account spend affects other projects, which is why project
approval alone is insufficient. Request signatures/nonces and idempotency checks
remain mandatory. Neither an MCP tool argument nor an ask reply string grants this
authority; UI/CLI ask actions call this exact authenticated route.

When stop-loss triggers, the hub atomically fences the generation, retains the
lease, and creates one `budget_asks` row per `(org,attempt,generation,stopEpisode)`.
Fields are `{id,project,attemptId,leaseId,leaseRevision,generation,
accountBindingRevision,policyVersion,spendEvidenceHash,charges,stopProofId,
createdAtMs,expiresAtMs,state,decisionId}`. `charges` contains every implicated
account/window/unit, cumulative observed S, current E, gross H, current unreflected
hold, remaining allowance and requested total E. S/confidence are hub-derived from
§5.4, not supplied by the approver. State is `stopping` until stop/effect proof,
then `pending`; final states are `approved`, `stopped`, `expired` or `superseded`.
The ask expires 30 minutes after creation. This is a decision deadline, not a timer
that frees unresolved budget. Repeated telemetry updates the same episode and its
evidence hash/revision rather than posting duplicate asks.

`GET /dispatch/:attemptId/top-up` (project read scope) returns
`200 {schemaVersion:1, ask: BudgetAsk, replayed:false}` or 404 when no ask exists.
The producer may read the reason and proposed amount but cannot approve it. The
operator submits `POST /dispatch/:attemptId/top-ups/:askId/decision`:

```json
{
  "schemaVersion": 1,
  "idempotencyKey": "topup-a17-ask4-1",
  "action": "approve",
  "expectedLeaseRevision": 8,
  "expectedGeneration": 2,
  "expectedAccountBindingRevision": "binding-7",
  "expectedPolicyVersion": "p-3",
  "spendEvidenceHash": "sha256:evidence-4",
  "newEstimates": [
    {"accountId":"acct-1","windowId":"daily-2026-12-04","unit":"usdMicros","totalEstimate":400000}
  ],
  "reason": "Approve the remaining verification work within the daily limit"
}
```

The example shows one charge; production must send the complete canonical charge
vector, including cash, quota and rollover windows. `totalEstimate` is the absolute
new cumulative E for that account/window over this attempt, not a delta, and cannot
be lower than the existing E or observed S. At least one E must increase. Action
`stop` sends `newEstimates: []` and the same evidence/CAS fields. No payload field
can set H, a daily limit, an account identity or a generation directly.

Under the organization admission lock, authenticate again and resolve the
idempotency receipt before evaluating expiry. Exact retry returns the stored result;
changed payload with the same key returns 409. For `approve`, check ask pending/unexpired, attempt
paused, stop proof complete, no unresolved external effects/unknown usage, matching
lease/generation/binding/policy/evidence revisions, current claims, qualified adapter,
kill switches and fresh balances. A late receipt changes the evidence hash and forces
a new read; it cannot be ignored because a human approved an older number.

For each window w compute server-side `E'_w = totalEstimate` and
`H'_w = ceil(1.5 * E'_w) + B_w`, where B is the qualified adapter's current maximum
additional call charge. H' must not be smaller than the existing gross H; a lower
bound or a hold reduction belongs to separate reconciliation, not a top-up. This replaces E/H for the same attempt/window; it never
resets S or double-adds the existing hold. Let `F_w` be the part of this attempt's
spend proved already included in the balance observation and `U_w` its unresolved
request bound. The new unreflected hold is
`L'_w = max(0, max(H'_w, S_w + U_w) - F_w)`. F=0 without reflection proof. Compare
this replacement ledger (all other holds unchanged) with fresh remaining minus
reserve under §5's watermark/epoch rules. Both remaining allowance and daily limit
must cover it. The atomic reserve change is `L'_w - L_w`, not a second H reservation;
retain a larger existing uncertainty hold until its own reconciliation proves it
releasable. Approval itself never waives the daily limit or reserve. Those require
a separate authorized policy change, a new snapshot/ask and a fresh decision.

Only if ALL windows pass, commit new E/H/holds, lease revision+1, ask approved,
attempt generation+1, claims transferred to that generation, and one resume outbox
command plus its idempotency/audit receipt in the SAME transaction. Attempt becomes
`reserved` and lease `held`, with a fresh 10m heartbeat deadline. Retain old generation
stop/usage evidence and issue a distinct launch token for the new generation.
Resume uses the same attempt and card, existing artifact/checkpoint and idempotent
adapter launch protocol; it is not a replacement-model selection, new fairness
admission or automatic swap. Old-generation writes remain fenced. It may continue
only when adapter observe proves no predecessor is live and that continuation is
safe; otherwise remain reconciling and alert, with no replay of external effects.
A poisoned/failed resume uses §5.1 and does not undo billing or approval history.

Successful approval returns 202:

```json
{
  "schemaVersion": 1,
  "decisionId": "budget-decision-9",
  "askId": "ask4",
  "attemptId": "a17",
  "leaseId": "lease17",
  "leaseRevision": 9,
  "generation": 3,
  "state": "reserved",
  "unreflectedHolds": [{"accountId":"acct-1","windowId":"daily-2026-12-04","unit":"usdMicros","amount":650000}],
  "replayed": false,
  "charges": [{"accountId":"acct-1","windowId":"daily-2026-12-04","unit":"usdMicros","estimate":400000,"maxLiability":650000}]
}
```

Here B is 50000 and F=0 with no unresolved requests, so H=L=650000; the response also includes the actual unreflected
holds calculated from fresh evidence, not an assumed balance. An exact retry returns
200 with that decision receipt and `replayed:true`; `GET /dispatch/:id` supplies
current execution state. Approval is not a claim that the process already resumed.

For `stop`, mark the ask stopped, retain fencing and settle/release only proven-unused
liability; return 200 with `state:'cancelled'` if stop/effect proof is complete, or
202 `state:'reconciling'` while proof/charges remain unresolved. Stop is allowed
while the ask is stopping as well as pending; it requires no new balance capacity.
On the 30m deadline, the worker atomically marks the still-undecided ask expired
and applies this stop path. It never auto-approves, auto-extends or drops holds.
The decision and timeout race under the same lock; exactly one wins. HTTP timeout
uses the admission SLO and same-key retry, never a second approval. Expired asks
return 410; stale state/hash/revision or a competing decision returns 409; inadequate
budget returns 429; unauthorized returns 403; malformed/incomplete vectors return
422; kill/store unavailability returns 503. Failure commits no E/H or generation
change; the original pause/holds remain. A stopped/cancelled attempt needs a new
reviewed dispatch, not reopening its old ask.

Audit records include actor principal/scope, reason, ask/attempt, request hash,
evidence hash, old/new E/H/holds and revisions, policy/binding versions, stop proof,
new generation/token reference and terminal response. Denials and timeout stops are
also audited without secrets. Keep receipts with attempt history for 180 days and
longer while unresolved. D10 exercises each result; no generic `/control` override
or plain card-note acknowledgement may bypass this contract.

### 5.6 Account-binding repair contract

B6 owns `POST /dispatcher/account-bindings/:seatId/repairs` and
`GET /dispatcher/account-binding-repairs/:repairId` in the operations route;
glm-5's `accounts.mjs` validates collector evidence and canonical account identity;
codex-8's store owns the atomic binding/hold mutations. Mutations require the same
human, explicit organization-wide `*` owner authority as §5.5, with producer/adapter
credentials excluded. Project write/approver scope can inspect the seat's permitted
status and request help but cannot rebind a shared financial account. Read results
are redacted by existing project visibility; only the owner sees cross-project
lease IDs affected by a shared-account ambiguity.

Request fields are required; null means the seat was unmapped:

```json
{
  "schemaVersion": 1,
  "idempotencyKey": "repair-codex8-binding7",
  "expectedBindingRevision": "binding-7",
  "expectedFromAccountId": "acct-old",
  "toAccountId": "acct-canonical",
  "identityEvidenceId": "identity-observation-18",
  "expectedAffectedLeaseSetHash": "sha256:leases-18",
  "expectedPolicyVersion": "p-3",
  "outstandingLeaseAction": "stop-settle-reacquire",
  "reason": "Seat login now resolves to the verified canonical billing subject"
}
```

Account IDs must already identify registered canonical accounts; this route cannot
create a new allowance, accept raw tokens or copy a remaining balance. Evidence is
a signed collector observation of the seat/machine credential binding, provider,
stable billing subject and target canonical account, received within 5m and bound
to the seat's credential fingerprint/revision. The fingerprint is internal and not
returned. A human assertion without collector evidence cannot convert an unknown
identity into verified budget. If two account rows claim the same provider subject,
return 409 `account_subject_conflict`, freeze admission on both implicated account
pools as well as the seat, retain every hold and require reconciliation of those rows; do not choose one by name, move cash between them or
merge allowances. Fresh identity proof does not itself prove a fresh balance.

Under the same organization lock, check source/target subject uniqueness, evidence,
policy/binding revision and the hash of ALL active seat leases and their revisions,
including paused/reconciling ones. Persist `account_binding_repairs` with old and
requested binding, evidence/hash, actor, 30m expiry, state and the exact affected
lease IDs. Freeze the seat for new dispatch/resume, fence affected generations and
enqueue their stops atomically. Supersede any undecided top-up asks on those leases.
Return 202 `{schemaVersion:1,repairId,state:'reconciling',seatId,
bindingRevision:<old>,fromAccountId,toAccountId,affectedLeaseIds,replayed:false}`.
If no leases or unaccounted seat usage exist, the same transaction may complete the
binding update immediately and return 200 with `state:'applied'` and its new revision.
Exact retry returns the existing repair receipt, never a second stop or allowance.

**Outstanding leases are not reassigned by editing accountId.** Costs and uncertain
requests remain charged/held at their original billing account/window until evidence
settles them. The supported move is stop, settle, then reacquire: prove old processes
and effects stopped, preserve artifacts, cancel the old attempts and settle their
actual charges on the proven paying account; release only unused old reservations.
A genuinely changed login affects future calls, not old requests. Where the original
binding was wrong, retain conservative holds in both possibly paying accounts while
reconciling; append correcting usage entries on the proved paying account and reverse
the false attribution only with provider/request evidence. Never move a liability
merely to make the source account look available. Unprovable attribution blocks
repair/admission and alerts; a timeout is not proof. Historical receipts/lease
identities remain immutable, with explicit correction links rather than deletion.

The worker completes a repair under the lock only after all listed attempts are
terminal with stop/effect proof and fully accounted usage, no new seat lease appeared,
and fresh identity evidence still resolves the same target. Recheck expiry, policy,
source revision and target identity uniqueness. Then atomically set seat.accountId
to the target, increment bindingRevision, append the repair audit and mark applied;
retain old binding history and invalidate every cached decision for this seat.
The affected old leases are terminal, never silently transferred or revived. New
work requires a fresh plan and new leases from the destination's actual windows,
prices, reserves and limits. No 1:1 conversion of quota percentages or prepaid cash
is permitted across accounts. Same-account repairs also bump revision/invalidate
plans but do not fabricate movement of funds.

`GET .../:repairId` returns `{schemaVersion:1,repairId,state,seatId,
oldBindingRevision,newBindingRevision,fromAccountId,toAccountId,
leaseDisposition:[{leaseId,originalAccountId,state,retainedLiability}],
expiresAtMs,reasons}`; newBindingRevision is null before applied. State is
`reconciling`, `applied`, `expired` or `conflicted`. A target collision, changed
credential/policy or concurrently changed lease set yields conflicted and leaves
the seat frozen at its old binding. At 30m expiry mark expired and keep the seat
frozen with unresolved holds; a fresh owner request/evidence is required to finish.
Do not undo stops or resume old generations on expiry. On success, thaw only if
current policy/fresh balance and all other eligibility checks allow it.

Use 403 for wrong principal/scope; 409 for conflicting idempotency payload, binding,
lease-set, subject or policy; 422 for malformed/unverifiable evidence; 503 for store
unavailability. The transaction/HTTP timeout follows §5.3, and same-key replay
retrieves the repair after a lost response. Audit old/new binding, actor/reason,
evidence/source revisions, every hold disposition and compensating usage reference,
stop proofs, expiry and final outcome for 180 days (longer while unresolved).
Neither this API nor top-up approval grants cross-project mutation outside the
operator's authorized organization. D10 proves that repair cannot launder a held
liability or revive a stale-generation launch.

## 6. Fencing, exclusive claims and harnesses

### State transitions and fence-before-release

Normal path: reserved -> launching -> running -> awaiting_acceptance -> accepted or
failed. Execution may already be stopped while awaiting a verifier; settle spend
when known, but retain artifact/file claims until acceptance or explicit handoff.
Only the orchestrator/verifier closes the Kanban card after its drill. A seat's
report moves the card to testing, never done.

Cancellation, heartbeat silence, kill or swap: any live state -> stopping ->
reconciling -> cancelled/expired/failed, or paused for a spend decision. Expiry is a
stop reason first; a lease stays quarantined until reconciliation. An expiry
notification must not turn an unresolved attempt into a terminal row that frees the
unique active-card constraint. An independent paused attempt retains that constraint.

At 10 minutes without an authenticated attempt heartbeat, one transaction fences the
generation, sets stopping/quarantined, and enqueues a stop command. Heartbeat renewal
and expiry lock the same attempt: renewal commits first and extends the deadline,
or expiry commits first and rejects the late beat. A delayed duplicate heartbeat
cannot extend it. Hub receipt time governs deadlines; sequence counters prevent
replay. Existing global presence is not enough to renew a particular attempt.

Fencing requires more than rejecting card writes:

1. Revoke the old generation at hub writes, artifact publication and effect gateways.
   Every mutation route for dispatcher-managed cards requires its attempt capability;
   old clients without it are rejected for those cards.
2. Adapter stops the process group and tracked descendants, containers, watchers and
   inherited provider-call workers. Record host boot ID, process start identity and
   stop acknowledgement; PID reuse is not proof. Stop is idempotent by launch token.
3. Reconcile in-flight provider/effect requests. Either confirm they completed/cancelled
   and account for them, or retain their maximum liability. A hub write barrier alone
   cannot prevent filesystem writes or billing. A disconnected host with unrestricted
   credentials is unresolved; no replacement and no release on a timeout alone.
4. After quiescence, preserve commits to `harvest/<card>` using existing helpers.
   Preserve dirty/untracked allowed files as a hashed recovery artifact in the
   worktree's `.agent-bus-out/`; create a recovery commit/ref when safe. Never discard
   an uncommitted delta to realign a seat. Record base/artifact/harvest SHA and prove
   the target host has fetched the artifact before starting a replacement.
5. Reconcile usage and release only proved-unused liability, then claims. A new attempt
   gets a higher generation and may start only after the prior writer is stopped,
   external effects are resolved, and the preserved artifact is available.

An alternative effective barrier is permitted only if it demonstrably prevents all
relevant worktree writes, publishes, external effects and further provider spend;
prove this in the adapter drill. Merely refusing card writes does not qualify.
Remote machine unreachable: alert, retain liabilities/claims, ask for host recovery
or a proved credential/effect revocation. Do not swap onto the Mac to outrun an
unknown netcup writer. Irreversible/uncertain external effects stop for operator
reconciliation and are never automatically replayed.

Two non-infrastructure failed attempts on a card trigger the next-ranked eligible
candidate after safe handoff; infrastructure failures recover the relevant host or
account rather than poisoning quality. All automatic replacement attempts, including
infrastructure replacements, consume the two-swap budget. At the limit or without
an eligible candidate, stop and report reasons. User answers/clarifications resume
an existing paused contract and are not fabricated retries.

### Exclusive claims

Use logical repository identity plus canonical repository-relative paths; do not use
machine-specific absolute paths as the shared key. Resolve symlinks within the
checkout, reject traversal/out-of-root paths, and compare case-folded path aliases
when any participating filesystem is case-insensitive. A tree claim overlaps all
children, a rename needs both source and destination, and deletes need a write
claim. Read/read may share; write/read and write/write conflict. Repository identity
is shared across worktrees and linked projects touching the same repository.
Seats, service names and host ports are exclusive; machine slots are counted.
Unknown file scope claims the repository tree, reducing parallelism explicitly.

The contract declares the complete file set before dispatch. Admission takes claims
atomically with budget; adapters restrict writes to that manifest in the isolated
attempt worktree. Existing `hooks/file-claim.mjs` is informational and remains so
for unmanaged sessions: it cannot enforce this invariant. For managed work, use a
validated filesystem boundary plus a publication diff gate; arbitrary shell writes
must be covered, not only Edit/Write hooks. An adapter without a tested boundary
cannot advertise exclusive-write support and does not receive autonomous workspace
work. Scope expansion pauses, atomically obtains additional claims and then resumes;
conflict leaves it paused. No silent expansion after the diff is produced.

### 6.1 Concrete write boundaries and redaction ownership

B4 implements Linux and macOS backends behind one `prepareBoundary(manifest,
attemptId,generation)` contract. Each returns a boundary receipt with canonical
allowed paths, backend/version, process containment ID and capability-test digest.
No boundary receipt means no autonomous workspace launch. File claims and admission
locks remain required even when the host enforces a filesystem boundary.

Linux uses a bubblewrap mount/user/PID/network namespace with a read-only runtime
and repository, read-write bind mounts only for claimed files or claimed directory
trees, and private disposable HOME/tmp/build output. Start its supervisor/children
inside a delegated cgroup v2 subtree before executing untrusted commands; disable
privilege escalation and access to host cgroup controls, Docker socket, host IPC,
credential directories and arbitrary host executables. Children cannot leave the
subtree; cancellation kills the subtree and verifies it empty. Missing namespace or
cgroup delegation fails qualification, never falls back to unsandboxed execution.

macOS uses a dedicated unprivileged execution identity and `sandbox-exec` with an
explicit deny-default Seatbelt profile generated from canonical literal paths.
Permit runtime read/execute plus reads of the checkout, writes only to claimed
files/trees and private scratch. Deny other home/config/keychain paths, Apple Events,
launchd job creation, host-control IPC, privileged helpers and arbitrary network;
allow only the attempt proxy IPC. Descendants inherit the profile. Record process
start identities and group membership in the supervisor; escaped/orphan children or
unproved group termination fail stop qualification. This backend is conditional on
the installed macOS exposing the mechanism and passing D24: its availability is not
assumed from OS version. Do not enable native Mac workspace admission until it passes.
The fallback is explained deferral/manual operation, not a weaker filesystem promise.

For either backend, native atomic-save/rename/create needs a writable parent. The
adapter may not silently grant that parent: request a directory-tree claim before
launch, or restrict the operation to an already claimed file and accept that its
atomic rename fails. Mount/path aliases, symlink retargeting, hard links, case
aliases and descriptor inheritance are adversarial test cases. New files declare
their writable parent claim. Private scratch cannot publish to the repository.
`.git`, other worktrees and host-level config are read-only; an authenticated artifact
broker outside the child performs commit/ref publication after validating the diff
against the manifest and generation. It never executes a producer-supplied shell
command. Existing harvest helpers are called only by this trusted broker/supervisor.

Provider credentials stay in an attempt-scoped local proxy outside the sandbox;
no raw key is mounted into the child. The proxy checks generation, call/spend bounds
and requestId before every forwarded request, and stops forwarding after fencing.
A native CLI that cannot use the proxy or prove equivalent revocable request bounds
cannot advertise autonomous spend support. Cancellation still reconciles already
forwarded requests; killing a sandbox does not cancel provider billing by itself.
Read-only/UI verifier jobs have their own approved boundary/spec and cannot use
production credentials or mutate an application outside that drill's explicit grant.

kimi-9 owns both boundary backends, publication broker and shared harness fixtures.
glm-5 owns `lib/redact.mjs` and its dispatcher regression tests: structured event
allowlists first, then `redactKeys` before persistence and before 8 KiB tail truncation.
Runner, verifier and route owners call that shared implementation, never fork the
scrubber. Redaction checks include split streams, bearer headers and JSON fields;
keys must not reach decision/outbox/error logs. These exact files are listed in §8.

### 6.2 Reusable adapter capability harness

kimi-9 supplies `test/dispatcher/adapter-kit.mjs` exporting
`runAdapterContract({factory,clock,supervisor,provider,filesystem,store,faults})` and
`test/dispatcher/fake-supervisor.mjs`. The kit uses deterministic time, an isolated
in-memory durable-journal model and a fake provider with request IDs, charge updates,
late replies and cancellation. Fixtures cover lost launch ACK, timeout-before/after
spawn, orphan child, heartbeat race, stop/harvest crash, key rotation, generation
revocation, null spend, write escape and publication after fence. Expected event
sequences/assertions are shared with B5, not copied into executor tests.

A conformance report records adapter/backend version, OS/build, source SHA, enabled
capabilities, fixture hashes and each pass/fail. Capability advertisement is the
intersection of implemented flags and a signed passing report for that exact
adapter/backend version. Upgrades invalidate that qualification until rerun. The
fake tests establish protocol behavior; separate real local tests establish actual
filesystem/process/proxy enforcement on each enabled host. Both are mandatory.
Run real tests in an isolated temp repository with sentinel files outside allowed
paths, a fake provider and disposable child processes; never call real herdr or
up/down/swap, never borrow another seat's daemon. Cleanup must prove children gone.

D24 includes malicious shell writes, rename/link aliases, stale publication and a
child trying to outlive cancellation. A capability marked unsupported passes only
the negative test that admission refuses it; it does not count as supported for
promotion. B4's first-wave matrix covers the crew adapter on each admitted pinned
host. Sub-agent, Scrooge and cross-machine matrices are retained for B11 follow-up.

### Adapter contract and placement

Every adapter implements `discover`, `capabilities`, `launch`, `observe`, `cancel`,
`handoff`. Capabilities explicitly name supported effect classes, bounded spend,
heartbeat, generation fencing, write boundary and artifact forms. Launch takes the
immutable contract, base SHA, manifest, launch token, generation, account binding
reference and limits; the response is a process/session receipt, not “success.”
Credentials stay on the registered machine. Signed commands bind project, repository,
host, base SHA, manifest and attempt; never accept an arbitrary shell string from an
unscoped caller. Cross-project actions retain existing link and permission checks.

Crew adapters wrap existing runner/watchdog/worktrees/harvest helpers. Change their
managed-attempt heartbeat to 30s (current default is 60s) independently of blocking
turn execution. First-wave placement uses the policy's pinned host per card class;
UI/native Rust requirements still require Mac tool evidence, plain coding uses
netcup when eligible. If a pinned host is unavailable or unqualified, defer rather
than move the attempt. First-wave replacement stays on the same qualified host.
Fitness records machine evidence now but does not choose a different host yet.

The B11 follow-up implements remote handoff and additional harnesses. It retains
these contracts: sub-agent/one-shot supervisors post heartbeat during child work;
completion-only renewal is insufficient; unknown child termination quarantines.
Cross-machine handoff verifies Git objects and recovery artifact hashes, credentials
locally and base ancestry, never transfers secrets or resets a seat branch. Remote
replacement requires D12 stop/effect proof. Scrooge's existing executor/ledger stays
unchanged until its adapter qualifies; shared accounts with unmanaged calls must
still satisfy §5's admission accounting rule or remain shadow-only.

## 7. Operations, pacing and policy rollback

### Rollout gates

Stage A: merge the already-built slices and their accepted repairs. Keep their
existing CLI output; deploy the new schemas/read models additively. Existing attempt
rows without independent evidence remain legacy/pending, never backfilled as passes.
Account binding needs successful identity reconciliation before its first lease.

Stage B: shadow planner beside today's advisor, no outbox launches. Preserve policy
versions and each comparison. Collect at least one calendar week (R7), at least 20
cards spanning at least five active days (R13). Every difference has an operator
rating; the denominator is ALL differing per-card assignments (including a
no-assignment difference) in the frozen shadow cohort, not just rated differences.
The numerator is operator-rated “at least as good.” Any unrated difference blocks
promotion; after all are rated the fraction must be >=80%. Repeated plans for a
card use its first eligible shadow comparison so retries cannot improve the tally.
No differences means the agreement test
passes, not a divide-by-zero. Predicted crew usage must stay clear of the protected
reserve; “inside the reserve” is not permission to consume it.

Stage C: operator approves `modeByProject=admit` only after D1-D11 and D13-D25
below pass for the first-wave crew scope on the built integration artifact, including
prepaid limits and Codex orchestration. D12 is a B11 follow-up gate and is explicitly
recorded deferred, never reported green. Require a passing crew-adapter matrix, healthy
canaries, known account mappings and enabled spend reconciliation. Initially enable
one project/account and bounded workspace/read-only work on qualified pinned hosts.
Additional harnesses and cross-machine movement wait for the B11 follow-up decision. An adapter lacking cancellation/bounds
remains
advice-only. This is a capability gate, not a claim that all harnesses already work.

Stage D: compare accepted-card cohorts, then broaden routing. Stratify baseline and
trial by kind, difficulty, size, effect class and required machine. Include every
admitted card and its failed/cancelled attempts; report still-pending cards separately
to avoid survivor bias. Cycle time is first-ready to independent acceptance; batch
wall time ends at the last required acceptance. The historical turn ranges in the
PRD are context, not a cycle-time baseline. Freeze a one-week baseline cohort before
promotion and compare at least 20 matched trial cards per reported aggregate.
Target median cycle time <=60% of baseline, no increase in failure/bounce rate or
cost per accepted card, zero oversubscribed admissions/permission breaches. Unknown
cost or insufficient matching evidence means “not established,” not target achieved.
Track active seats versus feasible planned concurrency, named failure causes, canary
latency and >=60% window use when enough eligible work was queued. Never spend solely
to hit utilization. Publish each numerator, denominator and exclusions.

### Pacing and notifications

`ProjectSchedule = {project, priorityRevision, sidebarIndex, deadlineMs,
readySinceMs, fairnessWaitSinceMs}`. The organization admission counter lives only
in `schedulingCounters`, not one counter per project. `FitnessCell` contains the seven dimensions, judged/pass/fail counts,
pending/infra counts, window bounds, medians, pooled probability and source version.
Use these pinned inputs for reproducible forecasts; projections are not reservations.

Collect 1m usage buckets, publish 1h/24h rates and a 15m EWMA (alpha 2/16 per minute).
Missing buckets are unknown rather than zero unless the adapter confirms no usage.
Forecast current burn plus planned ready-card spend to each account reset. Alert
“runs out before reset” after three consecutive one-minute forecasts; clear after
five safe samples and >=10% headroom. Lower priority projects slow before higher
ones; ask the operator to confirm/reorder when pacing cannot preserve all work.
An alert never silently reprioritizes projects or preempts a writer.

At 80% of daily limit and cash below $5 emit one deduplicated warning per account/day
or threshold crossing, with top-up action. At exhausted limit, stale admission data,
unknown account, stop-loss, lease quarantine, failed stop proof, lost persistence,
canary failure or unexplained runner error emit an actionable alert immediately.
Include scoped attempt/card, cause, retained liability, last good observation,
next retry and recovery action. Repeated alerts update the same incident; delivery
failure remains visible in `/insights` and the next orchestrator brief. Per-project
planned spend is visible only to authorized viewers; others see fleet aggregates.

A seat is alive-but-turnless when a runnable assigned contract has a delivered wake,
no active turn, and no turn start for five minutes. Asked/blocked/paused work is not
this fault. Alert with wake/process evidence. Unknown errors retain a redacted tail
(up to 8 KiB), classifier code and infrastructure domain. Reuse stable-node checks
in `trantor doctor`; don't build another node launcher.

### 7.1 Weekly prepaid proposals and feature-probe wiring

B10 adds a durable Monday 09:00 UTC account job, unique by `(org,account,ISO-week)`.
It proposes, never activates, a daily-limit change from the preceding seven complete
UTC days. Require reconciled billed or bounded-estimate coverage for every day,
known current cash and no unresolved stop-loss; otherwise publish “insufficient
spend evidence” with missing days, not a numerical proposal. Let P90 be the
nearest-rank 90th percentile of those seven daily totals, L the present limit and
R the known balance. Propose `min(R/7, clamp(1.25*P90, .75*L, 1.25*L))`, rounded
down to whole cents, with a $0.25 minimum only when R/7 supports it. If R/7<$0.25,
propose pause/top-up instead. Include all crew/Scrooge/orchestrator spend, sample
coverage, current/proposed reserves and projected runway. No automated increase
arises from pending/unknown usage; a proposal cannot spend money.

Persist `{id,accountId,week,policyVersion,evidenceHash,currentLimit,proposedLimit,
reason,status:'pending'|'accepted'|'rejected'|'superseded'}`. Surface one scoped
notification with accept/reject and audit history. Operator acceptance creates a
new policy version through CAS, effective next UTC day after fresh account checks;
no response leaves limits unchanged. A policy/account update supersedes stale
proposals. glm-5 owns calculations in `forecast.mjs`; integration owns the durable
scheduler/activation route; claude-3 owns notification and runbook presentation.
D25 verifies exactly one proposal per week/restart and no unattended activation.

`docs/FEATURES.md` remains the source of truth consumed by `registry.mjs`. Extend
its registry rows with `Files` (exact repo paths or explicit directory prefixes),
`Probe` (existing probe ID), `Host` and `Required-for-acceptance`. The parser returns
`{id,feature,reads,origin,files,probeId,host,required}`; preserve old four-column rows
as unmapped until the registry owner explicitly supplies mappings. Do not interpret
human-readable `reads` prose as a file glob. Validate every required probe exists in
`PROBES`; malformed mappings fail the registry check.

At card creation/preflight, intersect normalized claimed files/trees with registry
paths and union those feature IDs with declared `card.features`. A whole-repository
claim attaches all relevant probes. An unmapped changed path requires an explicit
owner-approved `no-feature-impact` rationale at the card revision, never silent
omission. Persist required feature IDs, sorted probe IDs and registry hash with the
card/drill spec; admission rechecks them. Before acceptance, actual diff paths must
be a subset of claims and all matching required probes must have passed for this
artifact SHA. Registry change requires replan/reverification with the new hash.
A host-only probe queues a verifier job on that host; unavailable/skip stays pending.
This wires feature probes into the independent verifier rather than merely showing
a reminder in the brief.

Daily canary keeps slice 5's existing runner and episode dedupe; B9 adds dispatcher
probes and a signed ingestion route for `{registryHash,probeId,host,artifactSha,
result,observedAtMs,evidenceRef}` from registered canary identities. Their grant is
read/probe-report only, never acceptance. Hub stores open regression episodes and
last successful daily run. Before every batch, `preflight.mjs` and the shared
connect/sessionstart brief fetch and render **open regressions first**, sorted by
first failure and feature ID, then capacity/plan. Stale/missing daily runs (>36h)
are visible incidents. Delivery failure remains open until acknowledged; a repeated
canary fail updates the same episode, and pass resolves it. Scheduled probes cannot
use a stale prior pass as acceptance evidence for a newly changed artifact.

### Runbooks

| Trigger | Immediate action | Recovery and evidence |
|---|---|---|
| Hub/store unavailable | Stop new admission; adapters stop on renewal loss at the lease boundary; show local-only capacity/advice | Restore store, rebuild all nonterminal attempts and outbox, reconcile launch tokens and held windows before clearing degraded mode. Never rerun commands from cached advice. |
| Heartbeat expiry / partition | Fence generation; quarantine claims/budget; send cancel and alert | Obtain authenticated process/effect stop proof, preserve harvest and dirty artifact, reconcile charges; only then release/replace. Unreachable host remains blocked. |
| 401/403/429/outage | Open correctly scoped breaker; no repeated normal calls | Repair account if required, honor Retry-After, admit one bounded probe; its result closes/reopens the breaker. |
| Spend crosses 150% / daily limit | Stop/fence, retain liabilities, ask for bounded top-up or stop; deny new account work at limit | Approver sees reconciled spend and fresh remaining; an approved larger lease must commit before resume. Day rollover never discards old holds. |
| Wrong policy or poor decisions | Set project mode to shadow; severe budget/permission violation sets fleet kill immediately | Activate previous immutable policy via compare-and-swap with reason; revalidate every queued/unlaunched attempt. Cancel unsafe queued work; reconcile running work under its original liabilities. Re-run failed drills before readmission. |
| Failed safety drill/canary | Block promotion; if already enabled, disable affected admission scope and alert | Fix under normal crew review; rerun exact drill on new SHA, attach evidence, obtain operator reapproval. |
| Unknown/stale budget | Defer; identify missing binding/source/price/reset | Refresh or repair mapping, or use explicit expiring shared allowance with approval. Never set null to unlimited. |
| Priority edit conflict / pacing exhaustion | Show revision conflict or affected scoped spend; leave active attempts intact | Operator reloads and confirms order/deadline; generate new policy/snapshot and replan queued work. |

Rollback changes routing, not history. It never drops tables, audit records, usage,
leases or acceptance evidence, nor re-enables unsafe legacy launch. Keep compatibility
wrappers for advise/Scrooge; retire the JS ranking copy only after parity promotion.
Store decisions and redacted stderr for 30 days; attempts, acceptance, idempotency,
usage and policy audit for 180 days. Pin snapshots/policies referenced by an unresolved
attempt beyond these periods until reconciliation. Restrict and expire debug artifacts;
never store auth headers, environment dumps or raw provider credential files.

## 8. Build packages and exclusive seat ownership

These are proposed build contracts, not new assignments sent by this author. The
orchestrator assigns one active card per seat and provides a fresh integration base.
Only the named seat edits its file set, including during integration fixes. No two
rows below own the same file. Shared entrypoints belong to the integration owner;
other seats export modules and send the required wiring diff as a request.
`hub/routes/dispatcher.mjs` owns advice/admission/attempt execution routes;
`hub/routes/dispatcher-operations.mjs` owns verifier registration/jobs/acceptance,
policy/weekly-proposal activation, top-up decisions, account-binding repairs and
canary reports. The integration owner wires
both once and supplies the durable operations scheduler; no duplicate endpoints.
Generated
contracts must name these exact paths, not competing number prefixes or new branches.
Existing files from slices 1-3/5 retain tests; no failing test is deleted to integrate.

| Seat / one file set | Exact files owned for this build |
|---|---|
| codex-8 / planning and executor core | `docs/TDD-dispatcher.md`; new `lib/dispatcher/schemas.mjs`, `lib/dispatcher/policy.mjs`, `lib/dispatcher/snapshot.mjs`, `lib/dispatcher/planner.mjs`, `lib/dispatcher/admission.mjs`, `lib/dispatcher/executor.mjs`, `lib/dispatcher/resources.mjs`, `lib/dispatcher/store.mjs`, `lib/dispatcher/breakers.mjs`, `lib/dispatcher/migrate-attempts.mjs`; new `hub/routes/dispatcher.mjs`; new `configs/dispatcher-policy.json`; new `test/dispatcher/test-schemas.mjs`, `test/dispatcher/test-planner.mjs`, `test/dispatcher/test-admission.mjs`, `test/dispatcher/test-executor.mjs`, `test/dispatcher/test-breakers.mjs`, `test/dispatcher/test-resources.mjs`, `test/dispatcher/test-outbox.mjs`, `test/dispatcher/test-snapshot.mjs`, `test/dispatcher/test-migration.mjs`, `test/dispatcher/test-admission-performance.mjs` |
| glm-5 / accounting and verified read models | `lib/capacity.mjs`, `lib/capacity-machines.mjs`, `lib/balances.mjs`, `lib/fitness.mjs`, `hub/routes/capacity.mjs`, `hub/routes/insights.mjs`, `lib/telemetry-ship.mjs`, `lib/redact.mjs`; new `lib/dispatcher/accounts.mjs`, `lib/dispatcher/spend.mjs`, `lib/dispatcher/acceptance.mjs`, `lib/dispatcher/forecast.mjs`; `test/hub/test-capacity.mjs`, `test/hub/test-attempt-telemetry.mjs`, `test/cli/test-fitness.mjs`; new `test/dispatcher/test-accounts.mjs`, `test/dispatcher/test-spend.mjs`, `test/dispatcher/test-acceptance.mjs`, `test/dispatcher/test-forecast.mjs`, `test/dispatcher/test-redaction.mjs`, `test/dispatcher/test-limit-proposals.mjs` |
| kimi-9 / execution adapters and runner | `bin/crew-runner.mjs`, `bin/turn-watchdog.mjs`, `bin/crew/swap.mjs`, `bin/crew/worktrees.mjs`, `bin/crew/processes.mjs`; new `lib/dispatcher/harness/contract.mjs`, `lib/dispatcher/harness/crew.mjs`, `lib/dispatcher/harness/boundary-linux.mjs`, `lib/dispatcher/harness/boundary-macos.mjs`, `lib/dispatcher/harness/publication.mjs`; `test/runner/test-presence-heartbeat.mjs`, `test/runner/test-turn-model.mjs`, `test/runner/test-turn-usage.mjs`; new `test/dispatcher/test-harness.mjs`, `test/dispatcher/test-stop-proof.mjs`, `test/dispatcher/test-write-boundary.mjs`, `test/dispatcher/test-adapter-kit.mjs`; new `test/dispatcher/adapter-kit.mjs`, `test/dispatcher/fake-supervisor.mjs` |
| claude-3 / operator surface and canaries | `docs/FEATURES.md`, `lib/canary/registry.mjs`, `lib/canary/probes.mjs`, `lib/canary/canary.mjs`, `bin/canary.mjs`, `test/canary/test-canary.mjs`; `desktop/src/v2/screens/Dashboard/ProjectSidebar.tsx`, `desktop/src/v2/shell/openProjects.ts`, `desktop/src/v2/shell/useNotifications.ts`; new `desktop/src/v2/dispatcher/CapacityPanel.tsx`, `desktop/src/v2/dispatcher/DecisionPanel.tsx`, `desktop/src/v2/dispatcher/DispatchControls.tsx`, new `desktop/src/v2/dispatcher/priority.ts`, `desktop/src/v2/dispatcher/alerts.ts`, new `desktop/src/v2/dispatcher/priority.test.tsx`, `desktop/src/v2/dispatcher/alerts.test.tsx`, `desktop/src/v2/dispatcher/DispatchControls.test.tsx`; new `docs/RUNBOOK-dispatcher.md` |
| MacBook-Pro-M1 / integration and clients | `hub.mjs`, `hub/auth.mjs`, `hub/store.mjs`, `hub/routes/cards.mjs`, `lib/store-pg.mjs`, `lib/store-contract.mjs`, `bin/cli.mjs`, `bin/advise.mjs`, `bin/capacity.mjs`, `bin/connect.mjs`, `mcp.mjs`, `hooks/sessionstart.mjs`; new `bin/dispatch.mjs`, `bin/verify-dispatch.mjs`, `bin/migrate-dispatcher.mjs`, `lib/dispatcher/preflight.mjs`, `lib/dispatcher/verifier.mjs`, `lib/dispatcher/operations.mjs`, `hub/routes/dispatcher-operations.mjs`, `test/dispatcher/test-routes.mjs`, `test/dispatcher/test-parity.mjs`, `test/dispatcher/test-rollout.mjs`, `test/dispatcher/test-verifier.mjs`, `test/dispatcher/test-feature-wiring.mjs`; `test/cli/test-capacity.mjs` |

The table lists literal files, not directory ownership. All other files,
including discovery and Python engine code, are out of scope unless the orchestrator
amends the relevant owner's contract. A discovered missing entrypoint is coordinated
with that owner before edit; it does not justify another seat modifying it. The core
seat owns dispatcher DDL in its store module; integration supplies the existing PG
pool and transaction hook, avoiding duplicate store implementations.

| Package | Difficulty | Owner | Deliverable | Dependencies / acceptance |
|---|---|---|---|---|
| B0 contracts and policy | medium | codex-8 | Zod schemas, canonical hashing, immutable defaults, migration DDL, error codes | Source reuse inventory; D1 schema/replay fixture; freeze exports before consumers |
| B1 accounts and crew spend | hard | glm-5 | Account binding, per-window observations, crew USD receipts, Scrooge dedupe, reset/unknown handling | B0; D3-D5, D10, D17, D23; correct slice 2's missing spend |
| B2 accepted fitness | medium | glm-5 | Verified acceptance projection, attribution, pooling and card-cycle metrics | B0, existing slice 3; D9,D21,D23; preserves operational telemetry |
| B3 shadow planner | hard | codex-8 | Pure scheduler, precedence, claims simulation, deterministic ties/exploration/fairness | B0, B1/B2 read shapes, existing discovery; D1,D6,D7,D19 |
| B4 adapter foundation | hard | kimi-9 | Durable launch tokens, observe/cancel/handoff, write boundaries and spend bounds; crew first | B0; D2,D8,D11,D24 using shared fake then real local supervisors; can build against frozen interfaces before B5 |
| B5 admission/executor | hard | codex-8 | PG transaction store/outbox, leases, scoped breakers, generation state machine, kill/reconcile | B1,B3,B4; D2-D8,D10-D11,D15,D17-D18,D22-D24 |
| B6 integration and auth | hard | MacBook-Pro-M1 | Hub/PG wiring, verifier service, migration runner, card revision serialization, mutation fencing, scoped routes/client compatibility | B0-B5; D2-D5,D13,D15-D16,D21,D23; no launch before atomic store integration |
| B7 surfaces/preflight | medium | MacBook-Pro-M1 | CLI/MCP dispatch, shared brief and Codex path, cached advice-only fallback | B3 can ship advice; dispatch requires B5/B6 and B4; D13,D16,D25 |
| B8 priorities and operator controls | medium | claude-3 | Drag order/deadlines with CAS, decision/capacity UI, kill/ask controls | B0 read shapes; functional controls require B6; D14-D15 |
| B9 silent failures and canaries | medium | kimi-9 + claude-3, separate owned files | Runner classifications/liveness (kimi); feature registry/probes/alerts (claude) | Existing slice 5; D18,D20,D25; split into two cards, never shared files |
| B10 pacing and limits | hard | glm-5 + claude-3, separate owned files | Spend/forecast/weekly proposal calculation (glm); alerts/runbooks UI (claude) | B1,B3,B5,B8; D10,D14,D17,D25; split into two cards |
| B12 rollout/evidence | medium | MacBook-Pro-M1 | Shadow comparison report, policy promotion/rollback, integrated drill receipts | First-wave packages only; D15-D25 and cohort metrics, D12 deferred |
| B13 help/fixture documentation | easy | claude-3 | Runbook/feature entries tied to implemented controls and drill evidence | B9,B10,B12; review links and repeat recovery drill |
| Deferred slice 14 | hard | unassigned | Python Scrooge retirement | No build card until slices 1-3/6 and compatibility parity justify it |

B4's crew interface work precedes B5 rather than forming a cycle with a later
harness expansion. Slice 8 depends on 2/6 for advice and additionally 7 for dispatch.
Slice 11 cannot enforce prepaid limits until B1 records crew spend; slice 12 needs
priority plus forecast/plan data. B6's verifier depends on B2's evidence projection
and B4's qualified local execution, not on B11. First-wave tests do not grade
B4/B5/B6 on unbuilt remote handoff or sub-agent machinery.

### Follow-up wave

Operator decision on #14659 explicitly defers B11; this section retains its design
and gates for a later separately authorized wave, not an outstanding first-wave task.

| Package | Difficulty | Future owner | Scope and prerequisites |
|---|---|---|---|
| B11 harness/placement expansion | hard | kimi-9 | Claude/Codex sub-agents, Scrooge adapter conformance, remote handoff and fitness-ranked Mac/netcup placement. Requires first-wave crew qualification D11/D24 and B4-B7; then D12 on real hosts and D11/D13/D24 for each added adapter before enablement. |

Future B11 file set (not part of the active seat contracts):
`lib/dispatcher/harness/claude-subagent.mjs`,
`lib/dispatcher/harness/codex-subagent.mjs`,
`lib/dispatcher/harness/scrooge.mjs`,
`lib/dispatcher/harness/remote.mjs`, `test/dispatcher/test-remote.mjs`.
Reuse kimi-9's owned common contract/kit; changes to another seat's files still need
that owner's follow-up card. First wave pins host by kind and enables crew only.
Codex-as-orchestrator uses the shared CLI/MCP and crew, so D13 is not deferred.
Python engine retirement remains a separate, already-deferred slice 14; B11's
deferral does not retire wrappers or weaken shared-account accounting.

## 9. Verification: pass/fail drills on the built artifact

Each build card names its owned test file from section 8 and a behavioral drill
below. Seats run only those files from the repo root plus `node bin/slop-gate.mjs`;
never the full npm suite across concurrent seats. Fixtures resolve files from
`import.meta.url`, allocate isolated store/ports, inject clock/provider responses,
and clean up processes/containers before testing handoff. Core store tests run
against temporary PostgreSQL schema in the runner's allocated instance, not an
unowned fixed-port hub. The orchestrator runs the integrated suite and real adapter
matrix serially after harvest. Every testing/drill receipt names `verified at <sha>`.

A unit test is evidence for a mechanism, not a substitute for the listed built
artifact drill. Capture scoped API output, attempt/lease rows, usage counters and
artifact hashes without secrets. Failure of any required safety invariant blocks
promotion regardless of the number of other green tests.

| ID / package | Action on built artifact | PASS; otherwise FAIL |
|---|---|---|
| D1 / B0,B3 | Pin one snapshot/policy and a 20-card DAG; call advise twice and through CLI/MCP; repeat with reordered unordered inputs and invalid schema/null balance | Same canonical decisions/hash and exclusions; identical authorized projections hash equally, visible/redaction changes alter projectionHash, hidden fields never enter payload; testing deps wait; invalid schema rejected; null remains unknown; no observation/launch side effects. Cached capacity <1s and 20-card plan <3s p95 over 100 warm requests on each registered host. |
| D2 / B4-B6 | Submit the same dispatch key concurrently, lose launch ACK, restart hub and adapter supervisor, resend | One durable attempt/process/lease/outbox identity; observe recovers it; altered payload gets 409. No second launch if its existence is uncertain. |
| D3 / B1,B5,B6 | Two authorized projects concurrently take the last free shared account allowance | Exactly one feasible reservation commits; loser defers; every window and claim is all-or-nothing; no negative available allowance. Repeat with two hub workers. |
| D4 / B1,B5 | Exhaust 5h but leave 7d free; repeat with stale/null balance, unmapped login and unknown price | No new lease on the account; reasons distinguish the failing window/source. Two machine logins sharing one account cannot double the allowance. Bounded approved escrow debits exactly one pool. |
| D5 / B1,B6 | Run Codex, then Kimi/GLM, then prepaid orchestrators; register two on one account | Shared 15% reserve, not doubled; prepaid floor $0.25; crew cannot invade it; authorized orchestrator usage remains billed. No provider-name exemption. |
| D6 / B3,B5 | Inject 429/403, a discovery timeout after a good call, and a runner-only crash | Correctly scoped breaker; stale catalog cannot erase recent callability; runner crash does not exclude provider; errors carry redacted cause. |
| D7 / B3,B5 | Advance beyond retry boundary with ten simultaneous recovery requests; run successful then failed probes | Exactly one bounded half-open probe; ordinary work remains blocked; success closes, failure backs off; unknown budget cannot launch probe; no probe quality credit. |
| D8 / B4-B6 | Race a heartbeat with 10m silence expiry; keep the old process writing/spending during a network partition | Exactly one ordering wins. If expired, late writes rejected, claims/liabilities retained, no replacement. Only proved stop/effect reconciliation unlocks release; process absence by stale PID alone is insufficient. |
| D9 / B2 | Producer reports testing/exit 0; verifier accepts a no-diff research report; fail a code drill; then rescue on another model | Pending is not success; accepted report succeeds; failed attempt remains failed; rescuer gets only its outcome; full card cost/time includes all attempts. Known pin fallback preserved; unknown actual model is not guessed. |
| D10 / B1,B5,B6,B10 | Run the numbered D10 checks below for spend sources, top-up decisions and binding repairs | Every stated HTTP response, E/H/hold/generation delta, replay count and lease disposition must match; a missing or different assertion is FAIL. No role or transfer behavior is left to the tester to invent. |
| D11 / B4,B5 (B11 later) | Crash midway through swap, with committed and dirty work and a long-running child | No overlapping writers; harvest ref and hashed dirty recovery artifact survive; replacement starts from verified base only after stop. Two swaps max; unavailable candidate produces explained stop. |
| D12 / B11 follow-up only | Partition netcup during a Mac handoff; let a remote effect finish late; restore host | Mac cannot replace unresolved writer; late effect is reconciled once, never replayed; artifact hashes match after transfer; only then replacement starts. Repeat Mac -> netcup. |
| D13 / B6,B7 | Codex orchestrates a crew-only batch on pinned qualified hosts via signed CLI/MCP; compare equivalent Claude request; attempt unrelated-project dispatch | Same plan for pinned identical inputs, Codex runs without Claude-only dependency; unrelated mutation rejected and hidden project contents never returned by capacity/explanations. |
| D14 / B8,B10 | Drag priority with two simultaneous editors, set a near deadline, drive forecast across warning/clear thresholds | One version wins, loser reloads; R14 weight exact; active writers not preempted; pacing alert follows 3/5-sample hysteresis; 80%/$5 warnings dedupe with correct reset/action. |
| D15 / B6,B8,B12 | Promote without evidence, then with approved evidence; inject unsafe policy and roll back while an attempt runs | First promotion refused; approved version audit persists; kill blocks admissions; rollback keeps running liabilities and fenced records. No cached/legacy launch path appears. Reapproval required after failed safety drill. |
| D16 / B6,B7 | Disconnect hub; throw planner error; use old advise/Scrooge wrappers and capacity rendering | Output identifies cached/local advice and age; no new launch/swap/lease extension from fallback; old model summary/detail still renders; no reset to invented defaults. |
| D17 / B1,B5,B10 | Cross UTC midnight/provider reset with a live request; replay/delay usage receipts and import the same Scrooge event | Charges appear once in correct period; unknown timestamps retain both holds; old liabilities survive reset; new day's allowance cannot double-pay unresolved work. Reconcile watermark avoids double credit. |
| D18 / B5,B6,B9 | Dispatch two different cards to same seat/file/tree/port; use symlink/case alias and out-of-manifest shell write | One conflicting writer admitted, other explained/deferred; aliases/tree overlaps conflict; boundary prevents unauthorized write and diff gate refuses publication; disjoint files can run concurrently. |
| D19 / B3 | Saturate top priority; age a feasible low-priority project 20h; construct equal-time/cost and exploration fixtures | Fleet counter survives restart and replay; 10th/20th commits honor the oldest feasible fairness entry or return schedule_changed; no caller cherry-picks past it. Deterministic hash selection and batch/account exploration caps hold across the 24h boundary, empty pools and split batches; hard/external tasks never explore. |
| D20 / B9,B12 | Break wake, working pills or duty turn in a controlled drill; inject unknown stderr containing a token; leave blocked work idle | Feature canary names regression same day; unclassified error keeps useful redacted cause, no secret; real runnable turnless seat alerts after 5m, blocked seat does not; failed alert delivery remains visible. |
| D21 / B2,B6 | Submit acceptance from the producer, its delegated key, a revoked verifier, a wrong project and then a valid independent worker/human; rotate artifact/job nonce | Forged/self/stale acceptance is rejected; pending stays pending; valid bound job alone yields acceptance and enables done/fitness. Required skipped probe blocks it; exact result replay is idempotent. |
| D22 / B5,B6 | Kill the outbox worker before/after claim, spawn and ACK; inject five definite pre-spawn errors, ambiguous errors, poison stop and owner repair | Visibility never duplicates launch; exact 1/5/30/120s retry schedule subject to Retry-After; proved-not-started exhausts to failed/released; uncertain poison retains attempt/holds; repair observes same token. |
| D23 / B0,B5,B6 | Interrupt migration/backfill and snapshot build; ingest v1/v2 duplicates; restart with held leases; corrupt retained snapshot; run 1000 admissions with 20 clients | Raw rows/IDs preserved and backfill resumes; no invented acceptance; restart reconstructs holds/counters before admission; stale/corrupt snapshots cannot dispatch. Admission p95 <=1s/p99 <=2s and snapshot p95 <=500ms at §5.3 load; timeout rolls back with same-key retry. |
| D24 / B4,B5 | Run the shared adapter kit and real Linux/macOS boundary tests on each host proposed for crew admission; try shell/symlink/rename/IPC escapes and orphan writes | Versioned report supports only proven capabilities; denied writes leave sentinel hashes unchanged; proxy fences calls; process/scratch cleanup proven. Missing sandbox support refuses admission. Fake tests never invoke real herdr. |
| D25 / B7,B9,B10 | Advance weekly scheduler through restart and missing-usage cases; change a feature-mapped file, omit its feature, skip required host probe and break the daily canary | One auditable proposal per account/week, no activation without owner CAS; missing evidence yields no number. Required probes are attached by path/hash, skipped probe blocks acceptance, registry changes reverify; open regressions appear first in the common brief. |

### D10: concrete top-up and account-repair checks

Use a fresh fixture account/window with known USD microdollars, enough remaining
allowance and reserve headroom, E=200000, B=50000, H=L=350000 and F=0. Other applicable
windows must have the same independently checked coverage; do not omit prepaid cash
or a subscription's second window. Inspect durable rows and adapter launch counts,
not just UI text. B5's `test-admission.mjs`/`test-executor.mjs`, glm-5's
`test-spend.mjs`/`test-accounts.mjs` and B6's `test-routes.mjs` own their respective
checks; no new cross-seat file ownership is implied.

1. Report estimated S=310000 (then replay it and replace with a billed receipt).
   Exactly one stop episode/ask appears; state becomes stopping then paused after
   stop proof. Hold remains >=350000; no call starts while fenced. Unknown/mixed
   attribution substitutes its bound, freezes calls and cannot turn into zero or
   double-count the billed replacement. One breached window stops the attempt even
   if its other window has capacity.
2. Submit the same valid approve payload as project writer, project approver,
   project-only owner, producer and adapter: each returns 403 and changes no E/H,
   hold, generation or outbox row. An independent human `*` owner with the matching
   revisions/evidence approves total E'=400000: 202, H'=650000, L'=650000, reserved
   delta=300000, lease revision+1 and generation+1, exactly one resume command.
   S remains 310000. In a second fixture with F=100000 proven reflected, L changes
   from 250000 to 550000, still delta=300000; neither observed spend nor the old hold
   is reserved a second time. Resume acknowledges the new token only; old-generation
   writes/calls stay rejected.
3. Race two differently keyed approvals against the same ask: one commits, the
   other returns 409. Exact same-key retry after lost ACK returns 200 replayed with
   the original receipt and no second hold/resume; same key with changed E returns
   409. Change spend evidence or binding revision before approval: 409 and no
   mutation. Make any required window insufficient: 429, ALL E/H/holds unchanged,
   still paused. At a reached daily limit, approval cannot bypass policy even for
   the owner; restore coverage through the separate policy/refresh flow first.
4. Reject via action=stop: 200 cancelled only after stop/effect/usage proof, otherwise
   202 reconciling with retained liability. Advance past the 30m undecided deadline:
   ask expired, no resume, no premature release; a late approve returns 410. Race
   deadline against approval under the lock and assert exactly one final decision.
   Restart before/after commit: audit/idempotency and one-generation resume survive.
5. Repair an unmapped idle seat using fresh canonical collector evidence and the
   human `*` owner: 200 applied, binding revision advances once, no budget created.
   Writer/project-only owner/adapter repair returns 403. Stale revision or lease-set
   hash returns 409; fabricated evidence returns 422; two account rows for the same
   subject return 409 account_subject_conflict. Preserve the old binding/hold rows.
6. Repair a seat with a live old-account lease: 202 reconciling, seat frozen, old
   generation fenced and top-up ask superseded. Its outstanding charge/hold remains
   on the original account; destination gains no duplicate allowance or running
   attempt. Withhold stop/usage proof and advance 30m: repair expires and holds stay.
   Reattempt with fresh owner evidence after proof; only then applied, old attempts
   terminal/settled, unused old holds released, new binding revision recorded. A
   new plan/dispatch acquires destination windows from their own measured budget;
   old launch/approve payloads return 409 and cannot revive the source attempt.
7. Inject evidence that prior charges may have been attributed to the wrong account:
   hold both possible liabilities, do not refund either by rebinding. With definitive
   provider/request evidence, append linked debit/correction entries once; only then
   reconcile the false hold. Replay repair/usage events and verify conserved actual
   spend and no duplicated cash/quota. Unprovable attribution stays blocked.
8. Change target subject or policy while repair waits: conflicted, old binding stays,
   seat remains frozen, no silent retarget. Lost repair response plus same-key retry
   returns one repair; changed payload returns 409. Audit each actor/reason, prior/new
   revision, charge disposition, timeout and stop proof. Missing audit is FAIL.

Run first-wave conformance for the crew adapter with Codex orchestration and each
crew CLI/host actually enabled. Require both fake protocol and real local boundary
results; unsupported CLI/provider proxy combinations remain advice-only. B11's
sub-agent/Scrooge matrices and real cross-machine D12 are explicitly deferred.
Run D8 during a >10m turn with valid 30s heartbeats, then with heartbeats suppressed:
the first stays leased and the second quarantines without release. Native UI/Rust
work requires a qualified Mac boundary and actual tools; a missing qualification
must defer that card, never move it automatically to netcup.

## 10. Risks, limits and requirement coverage

| Risk | Mitigation / remaining limit |
|---|---|
| Provider usage lags or has no bounded per-call quota | Conservative holds plus adapter bounds; unknown means defer. Some providers may remain advice-only. This is a rollout limitation to measure, not a hidden unlimited allowance. |
| A disconnected runner keeps writing/spending | Quarantine until authenticated stop/effect reconciliation. Local write rejection alone cannot solve it; D8 is a crew promotion gate; D12 gates only the B11 follow-up. |
| PostgreSQL/in-memory card projections diverge | Integrator serializes admission-relevant mutations with transaction revision checks; D3/D15 restart tests. PG required for admission; JSON remains read-only/shadow. |
| Sparse or biased fitness | Independent outcomes, pooling and sample counts; bounded exploration and matched cohorts. Early rankings remain estimates. |
| Existing telemetry schema calls a turn an attempt | Preserve legacy fields and add executor identity; explicit migration/projection; never infer acceptance from historical completion. |
| File claims are advisory today | New admission locks plus validated write boundaries and publication gate. Unsupported adapter cannot advertise enforcement. |
| Whole-organization admission lock limits throughput | Small initial fleet and <3s planning target; measure lock latency separately. Finer locks are future work only after contention evidence. |
| Stale priority/deadline/credential evidence | Immutable revisions, CAS and revalidation; planned concurrency may fall below advice when live state changes. |
| Cost comparison across subscriptions/prepaid is a policy choice | Fraction of available allowance normalizes tie-break only; raw units shown; quality/time remain first and assumptions are versioned. |
| Operational feature regression during rollout | Reuse legacy rendering and canaries, additive routes/schema, per-project shadow rollback, independent operator acceptance. |

Coverage map (a requirement has a build owner and a falsifiable drill):

| PRD requirement | Design / build home | Drills |
|---|---|---|
| §1 live models, budgets, machines, seats; R4/R9 | sections 1-4; B1/B3/B5; existing discovery retained | D1,D4,D6,D7 |
| §2 learned fitness; R5/R12 | sections 2/4; B2 | D9,D19 |
| §3 routing and parallel groups; R0/R2/R14/R15 | sections 1-4; B0/B3 | D1,D4,D19 |
| §4 placement, §8 any orchestrator | sections 3/6; B4/B7 pinned crew now, B11 follow-up | D11,D13 now; D12 deferred |
| §5 failure visibility, §6 features | sections 7/9; B9/B13 | D6,D20 |
| §7 Scrooge, R7 migration | sections 1/7/8; B4/B7/B12; Python cut retained | D15-D17 |
| R1/R10 lifecycle, fallback, leases, swaps | sections 3/5/6; B4-B6 | D2,D3,D8,D10-D11,D16,D18 now; D12 follow-up |
| R3 security/retention | sections 2/3/7; B6 | D13,D20 |
| R6 degraded modes/performance | sections 3/7; B3/B6/B7 | D1,D16 |
| R8/R13 acceptance/baselines/promotion | sections 7/9; B12 | D1-D25 except deferred D12, plus measured cohorts |
| R11/account reserve/prepaid decisions | section 5; B1/B5/B10 | D3-D5,D10,D17 |
| Global pacing, priority and notifications | sections 4/7; B8/B10 | D14,D19 |
| Carried fence-before-release and exclusive claims | section 6; B4-B6 | D8,D11,D18 now; D12 follow-up |
| Carried unknown-budget and legitimate no-diff | sections 2/4/5; B1/B2 | D4,D9 |
| Carried breaker recovery/runbooks/policy rollback | sections 4/7; B5/B12/B13 | D7,D15,D20 |
| glm-5 residues: crew spend, reserve wording, heartbeat source/cadence, slice 8 dependency, extra drills | sections 1/5/6/8; B1/B4/B7 | D5,D8,D10-D13,D17 |
| Revision verifier trust chain | §3.1; B2/B6, integration verifier/operations files | D21 |
| Revision scheduling/spend precision | §4.1/4.2/5.4; B1/B3/B5 | D10,D19 |
| Revision outbox lifecycle | §5.1; B5 core, B4 adapter | D22 |
| Revision legacy migration | §5.2; B0/B5 DDL/backfill, B6 runner, B1/B2 projections | D23 |
| Revision admission/recovery SLO | §5.3; B5/B6 | D23 |
| Revision write boundaries/redaction ownership | §6.1/8; B4, glm-5 scrubber | D20,D24 |
| Revision weekly limits/feature wiring | §7.1; B6/B7/B9/B10 | D25 |
| Revision shared adapter kit | §6.2; B4 | D24 |
| Revision 2 financial mutations | §5.5/5.6; B1/B5/B6/B10 | D10 numbered checks |
| Revision 2 hashes and verifier storage | §2, §5 store tables; B0/B5/B6 | D1 projection equivalence/redaction; D21/D23 grant/job restart and uniqueness |

The original Python retirement cut remains. The operator additionally deferred B11
expansion to the Follow-up wave: its adapter/handoff conformance is not a first-wave
deliverable. Existing wrappers and ledger remain intact; crew dispatch cannot bypass
shared-account accounting because a wrapper remains available. No design text above certifies an
implementation drill as already passed. The TDD reviewer roster and operator, not
its author, decide readiness for build and eventual promotion.
