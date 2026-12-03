# TDD: Dispatcher

Card #14659. Design for review; no dispatcher rollout is authorized by this document.

Requirements: `docs/PRD-dispatcher.md` at
`d318bc4d5a5b74e74b3786c5e88d25a1e58f66bd` on `wave7`, accepted by the
operator on PRD card #14650 with the carried items recorded on #14659.
Implementation inventory checked at `2812c6e0`, then revision interfaces at
`fbb6feba` on `wave7`; discovery's accepted
legacy-view repair is `2d994552`. Author worktree contains the supplied base
`9a2e2bd766b3d8337d8db13a0daa796d120fa92a`.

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
| Existing Scrooge | Python one-shot executor, ledger and lessons | Adapter wrapper only. Python retirement stays deferred (slice 14). |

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
  schedulingCounters: { admissions: number; lowRiskCards24h: number;
    explorationAdmissions24h: number; exploredCardIds: string[] };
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
projection hash. Never expose another project's cards, claims, decisions or seat
identities through fleet budget visibility. Anonymous resource occupancy and account
aggregate usage are enough for planning. Same-plan parity means the same authorized
inputs, not different callers' redacted views.

### Policy

```ts
type Policy = {
  schemaVersion: 1; version: string; parentVersion: string | null;
  hash: string; createdAtMs: number; createdBy: string;
  plannerVersion: string; modeByProject: Record<string, 'off'|'shadow'|'admit'>;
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

Policy activation is a compare-and-swap on the active version with operator
capability, an audit reason and validation report. Unrecognized values reject the
entire update. Admission always checks the current version and kill switches, even
when a prior decision is pinned to an older version.

### Cards and decisions

```ts
type WorkCard = {
  project: string; card: number; revision: number; kind: string;
  difficulty: 'easy'|'medium'|'hard'; subsystem: string; size: 's'|'m'|'l';
  deps: { project: string; card: number }[];
  resources: ResourceRequest[]; needs: string[]; features: string[];
  effectClass: 'read-only'|'workspace'|'external';
  artifactKind: 'commit'|'report'|'review'|'no-change';
  drill: string; readySinceMs: number | null; pin: { candidateId: string; approvalId: string } | null;
};
type Decision = {
  schemaVersion: 1; id: string; snapshotId: string; snapshotHash: string;
  policyVersion: string; plannerVersion: string; cardsHash: string;
  mode: 'shadow'|'admit'; createdAtMs: number;
  assignments: { project: string; card: number; cardRevision: number;
    candidate: Candidate | null; eligible: CandidateScore[];
    excluded: { candidateId: string; reasons: string[] }[];
    expectedMs: number | null; estimates: Charge[];
    parallelGroup: number | null; reason: string;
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
  accountBindingRevision: string; charges: Charge[]; claims: ResourceClaim[];
  state: 'held'|'quarantined'|'reconciled'|'released';
  acquiredAtMs: number; lastBeatMs: number | null; expiresAtMs: number;
  stopReason: string | null; stopProofId: string | null;
  actualCharges: ActualCharge[]; unresolvedLiability: Charge[];
};
type Attempt = {
  schemaVersion: 1; id: string; project: string; card: number; cardRevision: number;
  decisionId: string; leaseId: string; generation: number;
  idempotencyKey: string; requestHash: string; launchToken: string;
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
model is not proof of the model that ran. Material model changes within an attempt
produce separately attributed segments; unassignable outcomes remain unscored.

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
    "drill": "capacity shows unknown values as unknown", "readySinceMs": 1796299900000,
    "pin": null
  }]
}
```

Response `200 {schemaVersion:1, decision: Decision}`. Omitted snapshot/policy IDs
mean “pin current now”; the response always names resolved versions. Persist the
redacted decision before returning its ID. Advice on proposed unsaved cards may use
client-local IDs through a separate `drafts` array and returns `dispatchable:false`;
it cannot be submitted to dispatch. Stored card revision, deps, claims and drill
must match before admission. A cyclic DAG or duplicate card ID is `422`; no feasible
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

Priority decides order, not preemption of active writers. Bounded aging cannot
promise starvation freedom under an indefinitely saturated top project. To preserve
lower-priority progress without changing R14's weight arithmetic, after 20 hours
ready a project enters a fairness queue. Every tenth successful admission grants
the oldest feasible fairness entry before ordinary ordering. Store the admission
counter in the snapshot/admission transaction; ties use project ID. It may not
invade reserves or dispatch infeasible work. Show a fairness reason in the decision.
This guarantees opportunities when capacity exists, not a false deadline guarantee.
Operator priority changes use a versioned compare-and-swap, effective next snapshot;
conflicting edits get `409` and must reload, not silently win by last write.

### Verified fitness and exploration

Use a trailing 30-day window. A cell is provider/model/effort/harness/kind/difficulty/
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

At most floor(0.10 × eligible low-risk cards) of a batch of at least 10 may explore;
zero for smaller batches. A persistent rolling-24h account counter over unique eligible card revisions
prevents callers splitting or replaying batches to inflate the allowance; admission
checks both batch and rolling-window caps. These counters are snapshot inputs. Eligible low-risk means easy/medium,
read-only or isolated workspace, no external effects, a drill, known budget and
cancellation support. Stable card/candidate hashes select under-sampled candidates;
the snapshot includes the exploration allocation. Operator pins do not bypass
budget, quality floors or side-effect constraints. Initial callability discovery
can also use a separately budgeted recovery/probe, described next; a new model is
not permanently locked out because it lacks a first production success.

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
acceptances, audit events, idempotency receipts and launch outbox. New tables are
organization-scoped; payloads can be JSONB with explicit unique/indexed keys.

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

The worker claims an outbox row, then calls `launch(launchToken, ...)`. The adapter
persists its token-to-process identity before acknowledging launch and supports
`observe(launchToken)` after a lost response. Restart recovery observes pending
launches before retrying. If the adapter cannot disprove a prior launch, mark
reconciling; never issue a second start. Restart of the hub rebuilds liabilities
before taking new admissions. Persistence failure turns off new admission immediately.
Idempotency makes requests repeatable; it does not claim exactly-once external effects.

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
and liability not already covered by that observation. When a provider cannot
provide a trustworthy watermark, retain a conservative upper bound for possibly
unreflected spend; never add a replenishment based solely on a higher stale balance.
Refresh/reconciliation may lower available capacity or clear proven-reflected usage.
Expose conservatism in the explanation; temporarily underusing quota is preferable
to crediting the same allowance twice.

### Stop-loss, daily reset and bounded liability

Let E be the predicted charge. Reserve H = ceil(1.5 × E) plus the adapter's maximum
additional in-flight call charge for every window. The displayed estimate remains E;
H is the admission liability. For an adapter without a meaningful usage bound, only
shadow/manual non-dispatch operation is supported until a bounded budget mechanism
is implemented. Token-based quota conversion requires an account-specific conservative
bound; a token count alone is not a measured percentage of a provider window.

At observed spend >1.5E, stop new tool/provider calls, cancel or stop the execution,
and enter stopping/reconciling. Post an ask with actual spend, held liability and
requested top-up. After stop proof, show paused. A signed approval atomically increases
the reservation after fresh budget checks and resumes through a new generation;
rejection finalizes it cancelled. Outstanding calls remain liabilities while paused.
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

### Adapter contract and placement

Every adapter implements `discover`, `capabilities`, `launch`, `observe`, `cancel`,
`handoff`. Capabilities explicitly name supported effect classes, bounded spend,
heartbeat, generation fencing, write boundary and artifact forms. Launch takes the
immutable contract, base SHA, manifest, launch token, generation, account binding
reference and limits; the response is a process/session receipt, not “success.”
Credentials stay on the registered machine. Signed commands bind project, repository,
host, base SHA, manifest and attempt; never accept an arbitrary shell string from an
unscoped caller. Cross-project actions retain existing link and permission checks.

Crew adapters wrap existing runner/watchdog/worktrees/harvest helpers. Change its
managed-attempt heartbeat to 30s (current default is 60s) independently of blocking
turn execution. Claude sub-agent, Codex sub-agent and Scrooge adapters lack a seat
runner, so their supervisor posts the same heartbeat while observing the actual
child. Completion-only renewal is insufficient for a long one-shot. A parent going
away without evidence of child termination quarantines the child attempt.

Native UI/app/Rust drills require the Mac's declared tools; plain coding may run on
netcup when memory/load/disk and adapter capabilities fit. Rank machines with the
same candidate fitness/expected-time machinery, with headroom as a feasibility
constraint. Never infer host speed just from core count. Handoff transfers Git
objects and recovery artifact digests, verifies hashes and base ancestry, and checks
credentials locally. No branch reset/rebase, account secret copy or credential
transfer is part of placement. Cross-machine execution is enabled only after D12.
Scrooge stays behind this adapter with its existing Python executor and ledger.

## 7. Operations, pacing and policy rollback

### Rollout gates

Stage A: merge the already-built slices and their accepted repairs. Keep their
existing CLI output; deploy the new schemas/read models additively. Existing attempt
rows without independent evidence remain legacy/pending, never backfilled as passes.
Account binding needs successful identity reconciliation before its first lease.

Stage B: shadow planner beside today's advisor, no outbox launches. Preserve policy
versions and each comparison. Collect at least one calendar week (R7), at least 20
cards spanning at least five active days (R13). Every difference has an operator
rating; at least 80% are “at least as good.” No differences means the agreement test
passes, not a divide-by-zero. Predicted crew usage must stay clear of the protected
reserve; “inside the reserve” is not permission to consume it.

Stage C: operator approves `modeByProject=admit` only after all safety drills D1-D13,
D15-D18 and D20 below pass on the built integration artifact, including prepaid
limits and Codex orchestration. Require a passing supported-adapter matrix, healthy
canaries, known account mappings and enabled spend reconciliation. Initially enable
one project/account and bounded workspace/read-only work; expand supported hosts and
harnesses only after their drills. An adapter lacking cancellation/bounds remains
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

`ProjectSchedule = {project, priorityRevision, sidebarIndex, deadlineMs, readySinceMs,
fairnessCounter}`. `FitnessCell` contains the seven dimensions, judged/pass/fail counts,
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
other seats export modules and send the required wiring diff as a request. Generated
contracts must name these exact paths, not competing number prefixes or new branches.
Existing files from slices 1-3/5 retain tests; no failing test is deleted to integrate.

| Seat / one file set | Exact files owned for this build |
|---|---|
| codex-8 / planning and executor core | `docs/TDD-dispatcher.md`; new `lib/dispatcher/{schemas,policy,snapshot,planner,admission,executor,resources,store,breakers}.mjs`; new `hub/routes/dispatcher.mjs`; new `configs/dispatcher-policy.json`; new `test/dispatcher/{test-schemas,test-planner,test-admission,test-executor,test-breakers,test-resources}.mjs` |
| glm-5 / accounting and verified read models | `lib/capacity.mjs`, `lib/capacity-machines.mjs`, `lib/balances.mjs`, `lib/fitness.mjs`, `hub/routes/capacity.mjs`, `hub/routes/insights.mjs`, `lib/telemetry-ship.mjs`; new `lib/dispatcher/{accounts,spend,acceptance,forecast}.mjs`; `test/hub/{test-capacity,test-attempt-telemetry}.mjs`, `test/cli/test-fitness.mjs`; new `test/dispatcher/{test-accounts,test-spend,test-acceptance,test-forecast}.mjs` |
| kimi-9 / execution adapters and runner | `bin/crew-runner.mjs`, `bin/turn-watchdog.mjs`, `bin/crew/{swap,worktrees,processes}.mjs`; new `lib/dispatcher/harness/{contract,crew,claude-subagent,codex-subagent,scrooge,remote}.mjs`; `test/runner/{test-presence-heartbeat,test-turn-model,test-turn-usage}.mjs`; new `test/dispatcher/{test-harness,test-remote,test-stop-proof}.mjs` |
| claude-3 / operator surface and canaries | `docs/FEATURES.md`, `lib/canary/{registry,probes,canary}.mjs`, `bin/canary.mjs`, `test/canary/test-canary.mjs`; `desktop/src/v2/screens/Dashboard/ProjectSidebar.tsx`, `desktop/src/v2/shell/openProjects.ts`, `desktop/src/v2/shell/useNotifications.ts`; new `desktop/src/v2/dispatcher/{CapacityPanel,DecisionPanel,DispatchControls}.tsx`, new `desktop/src/v2/dispatcher/{priority,alerts}.ts`, new `desktop/src/v2/dispatcher/{priority,alerts,DispatchControls}.test.tsx`; new `docs/RUNBOOK-dispatcher.md` |
| MacBook-Pro-M1 / integration and clients | `hub.mjs`, `hub/auth.mjs`, `hub/store.mjs`, `hub/routes/cards.mjs`, `lib/store-pg.mjs`, `lib/store-contract.mjs`, `bin/cli.mjs`, `bin/advise.mjs`, `bin/capacity.mjs`, `bin/connect.mjs`, `mcp.mjs`, `hooks/sessionstart.mjs`; new `bin/dispatch.mjs`, `lib/dispatcher/preflight.mjs`, `test/dispatcher/{test-routes,test-parity,test-rollout}.mjs`; `test/cli/test-capacity.mjs` |

Brace lists above expand to exact files, not directory ownership. All other files,
including discovery and Python engine code, are out of scope unless the orchestrator
amends the relevant owner's contract. A discovered missing entrypoint is coordinated
with that owner before edit; it does not justify another seat modifying it. The core
seat owns dispatcher DDL in its store module; integration supplies the existing PG
pool and transaction hook, avoiding duplicate store implementations.

| Package | Difficulty | Owner | Deliverable | Dependencies / acceptance |
|---|---|---|---|---|
| B0 contracts and policy | medium | codex-8 | Zod schemas, canonical hashing, immutable defaults, error codes | Source reuse inventory; D1 schema/replay fixture; freeze exports before consumers |
| B1 accounts and crew spend | hard | glm-5 | Account binding, per-window observations, crew USD receipts, Scrooge dedupe, reset/unknown handling | B0; D3-D5, D10, D17; correct slice 2's missing spend |
| B2 accepted fitness | medium | glm-5 | Verified acceptance projection, attribution, pooling and card-cycle metrics | B0, existing slice 3; D9; preserves operational telemetry |
| B3 shadow planner | hard | codex-8 | Pure scheduler, precedence, claims simulation, deterministic ties/exploration/fairness | B0, B1/B2 read shapes, existing discovery; D1,D6,D7,D19 |
| B4 adapter foundation | hard | kimi-9 | Durable launch tokens, observe/cancel/handoff, write boundaries and spend bounds; crew first | B0; D2,D8,D11-D12 using fake then real supervisors; can build against frozen interfaces before B5 |
| B5 admission/executor | hard | codex-8 | PG transaction store/outbox, leases, scoped breakers, generation state machine, kill/reconcile | B1,B3,B4; D2-D8,D10-D12,D15,D17-D18 |
| B6 integration and auth | hard | MacBook-Pro-M1 | Hub/PG wiring, card revision serialization, mutation fencing, scoped routes/client compatibility | B0-B5; D2-D5,D13,D15-D16; no launch before atomic store integration |
| B7 surfaces/preflight | medium | MacBook-Pro-M1 | CLI/MCP dispatch, shared brief and Codex path, cached advice-only fallback | B3 can ship advice; dispatch requires B5/B6 and B4; D13,D16 |
| B8 priorities and operator controls | medium | claude-3 | Drag order/deadlines with CAS, decision/capacity UI, kill/ask controls | B0 read shapes; functional controls require B6; D14-D15 |
| B9 silent failures and canaries | medium | kimi-9 + claude-3, separate owned files | Runner classifications/liveness (kimi); feature registry/probes/alerts (claude) | Existing slice 5; D18,D20; split into two cards, never shared files |
| B10 pacing and limits | hard | glm-5 + claude-3, separate owned files | Spend/forecast enforcement read model (glm); alerts/runbooks UI (claude) | B1,B3,B5,B8; D10,D14,D17; split into two cards |
| B11 harness/placement expansion | hard | kimi-9 | Real Mac/netcup handoff, Claude/Codex sub-agent and Scrooge conformance | B4-B7; D11-D13 per adapter; unsupported stays advice-only |
| B12 rollout/evidence | medium | MacBook-Pro-M1 | Shadow comparison report, policy promotion/rollback, integrated drill receipts | All preceding relevant packages; D15-D20 and cohort metrics |
| B13 help/fixture documentation | easy | claude-3 | Runbook/feature entries tied to implemented controls and drill evidence | B9-B12; review links and repeat recovery drill |
| Deferred slice 14 | hard | unassigned | Python Scrooge retirement | No build card until slices 1-3/6 and compatibility parity justify it |

B4's interface work precedes B5 rather than forming a cycle with the PRD's final
harness slice. B11 delivers the full slice 13 integration after the executor exists.
Slice 8 depends on 2/6 for advice and additionally 7 for dispatch. Placement slice 9
needs 2/3/6 plus B4/B5 for actual relocation. Slice 11 cannot enforce prepaid limits
until B1 really records crew spend. Slice 12 needs priority plus forecast/plan data.
This is a dependency graph, not permission to parallel-edit one seat's files.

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
| D1 / B0,B3 | Pin one snapshot/policy and a 20-card DAG; call advise twice and through CLI/MCP; repeat with reordered unordered inputs and invalid schema/null balance | Same canonical decisions/hash and exclusions; testing deps wait; invalid schema rejected; null remains unknown; no observation/launch side effects. Cached capacity <1s and 20-card plan <3s p95 over 100 warm requests on each registered host. |
| D2 / B4-B6 | Submit the same dispatch key concurrently, lose launch ACK, restart hub and adapter supervisor, resend | One durable attempt/process/lease/outbox identity; observe recovers it; altered payload gets 409. No second launch if its existence is uncertain. |
| D3 / B1,B5,B6 | Two authorized projects concurrently take the last free shared account allowance | Exactly one feasible reservation commits; loser defers; every window and claim is all-or-nothing; no negative available allowance. Repeat with two hub workers. |
| D4 / B1,B5 | Exhaust 5h but leave 7d free; repeat with stale/null balance, unmapped login and unknown price | No new lease on the account; reasons distinguish the failing window/source. Two machine logins sharing one account cannot double the allowance. Bounded approved escrow debits exactly one pool. |
| D5 / B1,B6 | Run Codex, then Kimi/GLM, then prepaid orchestrators; register two on one account | Shared 15% reserve, not doubled; prepaid floor $0.25; crew cannot invade it; authorized orchestrator usage remains billed. No provider-name exemption. |
| D6 / B3,B5 | Inject 429/403, a discovery timeout after a good call, and a runner-only crash | Correctly scoped breaker; stale catalog cannot erase recent callability; runner crash does not exclude provider; errors carry redacted cause. |
| D7 / B3,B5 | Advance beyond retry boundary with ten simultaneous recovery requests; run successful then failed probes | Exactly one bounded half-open probe; ordinary work remains blocked; success closes, failure backs off; unknown budget cannot launch probe; no probe quality credit. |
| D8 / B4-B6 | Race a heartbeat with 10m silence expiry; keep the old process writing/spending during a network partition | Exactly one ordering wins. If expired, late writes rejected, claims/liabilities retained, no replacement. Only proved stop/effect reconciliation unlocks release; process absence by stale PID alone is insufficient. |
| D9 / B2 | Producer reports testing/exit 0; verifier accepts a no-diff research report; fail a code drill; then rescue on another model | Pending is not success; accepted report succeeds; failed attempt remains failed; rescuer gets only its outcome; full card cost/time includes all attempts. Known pin fallback preserved; unknown actual model is not guessed. |
| D10 / B1,B5,B10 | Stream spend past 150% E, attempt another lease at the daily limit, then approve/reject top-up | Execution stops/fences; bounded in-flight liability retained; ask appears once; no new lease at limit; resume only after fresh atomic top-up approval. Unauthorized approval rejected. |
| D11 / B4,B5,B11 | Crash midway through swap, with committed and dirty work and a long-running child | No overlapping writers; harvest ref and hashed dirty recovery artifact survive; replacement starts from verified base only after stop. Two swaps max; unavailable candidate produces explained stop. |
| D12 / B4,B5,B11 | Partition netcup during a Mac handoff; let a remote effect finish late; restore host | Mac cannot replace unresolved writer; late effect is reconciled once, never replayed; artifact hashes match after transfer; only then replacement starts. Repeat Mac -> netcup. |
| D13 / B6,B7,B11 | Codex orchestrates a batch via signed CLI/MCP; compare equivalent Claude request; attempt unrelated-project dispatch | Same plan for pinned identical inputs, Codex runs without Claude-only dependency; unrelated mutation rejected and hidden project contents never returned by capacity/explanations. |
| D14 / B8,B10 | Drag priority with two simultaneous editors, set a near deadline, drive forecast across warning/clear thresholds | One version wins, loser reloads; R14 weight exact; active writers not preempted; pacing alert follows 3/5-sample hysteresis; 80%/$5 warnings dedupe with correct reset/action. |
| D15 / B6,B8,B12 | Promote without evidence, then with approved evidence; inject unsafe policy and roll back while an attempt runs | First promotion refused; approved version audit persists; kill blocks admissions; rollback keeps running liabilities and fenced records. No cached/legacy launch path appears. Reapproval required after failed safety drill. |
| D16 / B6,B7 | Disconnect hub; throw planner error; use old advise/Scrooge wrappers and capacity rendering | Output identifies cached/local advice and age; no new launch/swap/lease extension from fallback; old model summary/detail still renders; no reset to invented defaults. |
| D17 / B1,B5,B10 | Cross UTC midnight/provider reset with a live request; replay/delay usage receipts and import the same Scrooge event | Charges appear once in correct period; unknown timestamps retain both holds; old liabilities survive reset; new day's allowance cannot double-pay unresolved work. Reconcile watermark avoids double credit. |
| D18 / B5,B6,B9 | Dispatch two different cards to same seat/file/tree/port; use symlink/case alias and out-of-manifest shell write | One conflicting writer admitted, other explained/deferred; aliases/tree overlaps conflict; boundary prevents unauthorized write and diff gate refuses publication; disjoint files can run concurrently. |
| D19 / B3 | Saturate top priority; age a feasible low-priority project 20h; construct equal-time/cost and exploration fixtures | Every tenth admission offers oldest feasible fairness entry; deterministic ties; exploration <= floor(10%) with no split-batch loophole; hard/external tasks never explore. |
| D20 / B9,B12 | Break wake, working pills or duty turn in a controlled drill; inject unknown stderr containing a token; leave blocked work idle | Feature canary names regression same day; unclassified error keeps useful redacted cause, no secret; real runnable turnless seat alerts after 5m, blocked seat does not; failed alert delivery remains visible. |

Run real adapter conformance for crew Codex and Claude, available Kimi/OpenCode,
Claude/Codex sub-agent and Scrooge before enabling each. Run D8 during a turn longer
than 10 minutes with valid 30s heartbeats: it must stay leased. Run it again with
heartbeats suppressed: it must quarantine, not silently release. Deliberately test
unsupported write/spend bounds: the planner must refuse autonomous work. Machine
capability checks include actual UI/Rust drill placement on the Mac.

## 10. Risks, limits and requirement coverage

| Risk | Mitigation / remaining limit |
|---|---|
| Provider usage lags or has no bounded per-call quota | Conservative holds plus adapter bounds; unknown means defer. Some providers may remain advice-only. This is a rollout limitation to measure, not a hidden unlimited allowance. |
| A disconnected runner keeps writing/spending | Quarantine until authenticated stop/effect reconciliation. Local write rejection alone cannot solve it; D8/D12 are promotion gates. |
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
| §4 placement, §8 any orchestrator | sections 3/6; B4/B7/B11 | D11-D13 |
| §5 failure visibility, §6 features | sections 7/9; B9/B13 | D6,D20 |
| §7 Scrooge, R7 migration | sections 1/7/8; B4/B7/B12; Python cut retained | D15-D17 |
| R1/R10 lifecycle, fallback, leases, swaps | sections 3/5/6; B4-B6 | D2,D3,D8,D10-D12,D16,D18 |
| R3 security/retention | sections 2/3/7; B6 | D13,D20 |
| R6 degraded modes/performance | sections 3/7; B3/B6/B7 | D1,D16 |
| R8/R13 acceptance/baselines/promotion | sections 7/9; B12 | D1-D20 plus measured cohorts |
| R11/account reserve/prepaid decisions | section 5; B1/B5/B10 | D3-D5,D10,D17 |
| Global pacing, priority and notifications | sections 4/7; B8/B10 | D14,D19 |
| Carried fence-before-release and exclusive claims | section 6; B4-B6 | D8,D11,D12,D18 |
| Carried unknown-budget and legitimate no-diff | sections 2/4/5; B1/B2 | D4,D9 |
| Carried breaker recovery/runbooks/policy rollback | sections 4/7; B5/B12/B13 | D7,D15,D20 |
| glm-5 residues: crew spend, reserve wording, heartbeat source/cadence, slice 8 dependency, extra drills | sections 1/5/6/8; B1/B4/B7 | D5,D8,D10-D13,D17 |

The one scope cut remains Python Scrooge retirement. The compatibility adapter,
ledger reuse and parity fixtures stay in scope. No design text above certifies an
implementation drill as already passed. The TDD reviewer roster and operator, not
its author, decide readiness for build and eventual promotion.
