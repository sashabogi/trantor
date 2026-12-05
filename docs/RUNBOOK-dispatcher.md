# Dispatcher runbook

How to operate the Dispatcher: the commands and hub routes that exist, what failing closed looks
like, how to roll a project out and back, and what each pacing or limit alert means. The design
lives in `docs/TDD-dispatcher.md` (§4 to §9); this page is the operating view of it. Every command
and route named here is checked by the `dispatcher-runbook` canary probe (`docs/FEATURES.md`), so a
renamed route or a dropped subcommand fails `trantor canary` instead of leaving a dead step here.

## Commands and routes

Every route below lives in `hub/routes/dispatcher-operations.mjs` (or `hub/routes/dispatcher.mjs`
for advice and admission). They are signed: an unsigned or unscoped caller gets
`permission_denied`, and a hub running with auth off or without a PostgreSQL store answers every one
with `dispatch_unavailable`.

| What | Command or route | Who | Check it answers |
|---|---|---|---|
| Planning view (snapshot, policy, degraded inputs) | `trantor capacity --version 1` (`--json` for the envelope, `--snapshot <id>` to pin one) | any reader | prints `planning snapshot s-… · policy …`, or a named local-only or refused line (see below) |
| Display ledger (budgets, burn, machines) | `trantor capacity` | any reader | prints `TRANTOR CAPACITY` |
| Advice from the hub planner | `trantor advise --card <n>` (repeatable) or `{"cards":[<n>,...]}` on stdin (`--snapshot <id>`, `--policy <v>`); the CLI fetches each card's current WorkCard from the hub's snapshot and pins the advice to it. A card outside the ready queue is refused as `card_not_ready` | any reader | `trantor advise --demo` prints the local Advisor; with cards it prints the hub decision or `ADVICE REFUSED: <code>` |
| Preflight (planning view, feature probes, regressions) | `trantor dispatch preflight` | crew seat | prints `CAPACITY …` and any `INCIDENT` lines first |
| Admit planned cards | `trantor dispatch --decision <id> [--card <n>]` | crew seat | `trantor dispatch --help` prints the usage; a refusal names its code |
| Attempt status | `trantor dispatch status <attemptId>` | crew seat | prints the attempt state |
| Pacing and limit state | `GET /dispatcher/pacing?project=<p>` | project reader | JSON report; see "Alert reference" |
| Active policy | `GET /dispatcher/policy` | org owner | `{ schemaVersion: 1, policy }`; `policy: null` means none is active |
| Activate a policy version | `POST /dispatcher/policy/activate` | org owner | the activated version, or a promotion refusal code |
| Roll back to an earlier version | `POST /dispatcher/policy/rollback` with `{ expectedVersion, version, reason }` | org owner | the audit record with `stopped` (attempts fenced) |
| Fleet or project kill | `POST /dispatcher/control` with `{ project, enabled, reason }` (`project: null` is the fleet) | org owner (fleet) or project owner | `{ enabled, stopped }` |
| Rollout report (shadow, cohorts, drill receipts) | `GET /dispatcher/rollout?project=<p>` | org owner | `{ shadow, baseline, trial, cohortComparison, drills, deferred: ["D12"] }` |
| Record a shadow tick | `POST /dispatcher/rollout/shadow` with `{ project }` | org owner | the audit record; refuses `shadow_required` unless the project is in shadow |
| Rate a disagreement | `POST /dispatcher/rollout/rating` with `{ tickId, project, card, rating, reason }` | org owner | the audit record; `rating_conflict` if already rated or not a disagreement |
| Freeze the comparison | `POST /dispatcher/rollout/freeze` with `{ project }` | org owner | the frozen summary |
| Freeze the 7-day baseline | `POST /dispatcher/rollout/baseline` with `{ project, fromMs, throughMs }` | org owner | the baseline cohort; `baseline_period_invalid` under 7 days |
| Record a drill receipt | `POST /dispatcher/rollout/drill` with `{ drill, result, testedSha, evidenceRef, reason }` | org owner | the receipt; a `fail` sets the fleet kill and fences live attempts |
| Database migration | `node bin/migrate-dispatcher.mjs [--batch-size 1..1000]` | operator on the hub host | `--help` prints usage; needs `RELAY_DATABASE_URL` or `DATABASE_URL` |
| Feature canary | `trantor canary` (`check`, `attach <path…>`, `brief`, `install`) | operator | one pass, fail or skip line per `docs/FEATURES.md` row |

## What failing closed looks like

The Dispatcher never turns a missing input into a default that reads as a plan. Each case below is
what you see, and what to do.

| You see | It means | Do |
|---|---|---|
| `trantor capacity --version 1` prints `hub unreachable (policy_missing)` then `LOCAL ONLY` and `no dispatch token` | The hub answered but has no active dispatcher policy. Today the CLI words this as unreachable; the hub was reachable and refused (B7 seam, open). | Activate a policy with `POST /dispatcher/policy/activate`, or leave the project on advice only. Nothing is admitted meanwhile. |
| `hub unreachable (<reason>)` then `LOCAL ONLY: cached planning view Ns old` | The hub did not answer. The last planning view is shown with its age. | Restore the hub. The cached view is never used to admit; there is no dispatch token. |
| `this hub has no planning view yet (it answered with the display ledger)` | A reachable hub with no dispatcher store (JSON store or auth off: `dispatch_unavailable`). | Run the hub on PostgreSQL with auth on, then `node bin/migrate-dispatcher.mjs`. |
| `hub refused the planning view: <code>` (exit 1) | A refusal such as `permission_denied` or `schema_invalid`. | Fix the caller's key or project scope. |
| `ADVICE REFUSED: <code>` or `NO ADVICE: hub unavailable (…)` | The planner refused or the hub is down. Cached advice is labelled with its age and is never rerun. | Read the code below. |
| Admission refused `kill_switch` (503) | A fleet or project kill is set. | Clear it with `POST /dispatcher/control` and `enabled: false` once the cause is fixed. An `admit` project needs its promotion approval to still be valid (`promotion_reapproval_required` otherwise). |
| Admission refused `policy_stale`, `decision_stale`, `snapshot_stale`, `card_stale` | Something moved after the plan was made. | Run `trantor advise` again and dispatch the new decision. |
| Admission refused `budget_deferred`, `usage_unknown`, `spend_unbounded` | A budget, binding or price is unknown. Unknown is never unlimited. | Repair the account binding or approve an explicit allowance. |
| Admission refused `resource_conflict` | Another admitted writer holds the same seat, file, tree or port. | Wait for it, or narrow the card's claims. |

## Board cards in shadow planning

After deploying the board bridge, rerun `node bin/migrate-dispatcher.mjs` and extend the
selected owner-approved bridge grant through `POST /dispatcher/bridge-grants`: add `card`
to its `kinds` and `board` to its `sources`, preserving its existing permissions. A separate
card-only grant also works when explicitly selected; multiple unselected grants disable ingestion.

Each tick projects ready todo cards with a drill line for shadow/admit projects; off projects
are untouched. Projections carry `depsBasis: "board"` and appear in the shadow ready queue.
Board-done dependencies count only for shadow planning. These projections cannot be admitted,
including cards with no dependencies; managed cards retain their verified-acceptance gates.
Cards without a known dependency close time or valid difficulty are not projected. Missing
kind/subsystem metadata is `unknown`; a missing canary registry is `unregistered` with no
feature claims. Leaving todo removes a projection, while its revision history remains durable.

## Rollout and rollback

A project moves `shadow` → `admit` only on recorded evidence (TDD §7, Stage C). All steps are org
owner calls.

1. Put the project in `shadow` in the policy and activate it (`POST /dispatcher/policy/activate`).
2. Record shadow ticks while the crew works normally (`POST /dispatcher/rollout/shadow`). Each tick
   compares the old Advisor's routing with the planner's, redacted, without creating any decision,
   attempt or outbox row.
3. Rate every disagreement (`POST /dispatcher/rollout/rating`) as `at-least-as-good` or `worse`.
4. Freeze a baseline of at least 7 days before promotion (`POST /dispatcher/rollout/baseline`), then
   freeze the comparison (`POST /dispatcher/rollout/freeze`).
5. Record a receipt for every first-wave drill D1 to D25 on the tested SHA
   (`POST /dispatcher/rollout/drill`). D12 is recorded `deferred` and nothing else may be.
6. Read `GET /dispatcher/rollout?project=<p>` and check: shadow eligible, baseline present, every
   drill passed on the same SHA with its evidence reference.
7. Activate the `admit` policy with the approval. The hub refuses with `shadow_evidence_required`,
   `baseline_required`, `drill_evidence_required`, `drill_new_artifact_required` or
   `promotion_unapproved` when a piece is missing.

**Rollback.** `POST /dispatcher/policy/rollback` with the version you expect to be active
(`expectedVersion`), an earlier activated `version` and a `reason`. It sets the fleet kill, fences
every live attempt and records how many it stopped. It refuses `policy_stale` if the active version
moved and `rollback_policy_unknown` if the target was never activated. Rollback changes routing, not
history: audit records, usage, leases, held liabilities and acceptance evidence all stay.

**After a failed drill.** A `fail` receipt sets the fleet kill and bumps the safety epoch, so every
earlier promotion approval needs reapproval (`promotion_reapproval_required`). Fix under normal crew
review, rerun the exact drill on the new SHA (`drill_new_artifact_required` refuses the old one),
record the pass, then reapprove and clear the kill.

## Recovery drill and evidence

The recovery drill is D15 (TDD §9): promote without evidence, then with approved evidence; inject an
unsafe policy and roll back while an attempt runs. It is automated in
`test/dispatcher/test-rollout.mjs` against a real PostgreSQL fixture:

| Check | Test |
|---|---|
| First promotion without evidence is refused; approved promotion persists its audit | `promotion requires approved cohort and integrated receipts; failure requires rerun and reapproval` |
| Rollback fences running work and keeps every liability, claim and generation | `rollback fences running work and retains every liability, claim and generation` |
| Wrong rules, incomplete drills, stale approval and non-owner receipts are refused | `promotion refuses wrong policy rules, incomplete drills, stale approval and non-owner receipts` |
| Shadow runs are redacted and pinned, with no decision, attempt or outbox row | `actual shadow runs are redacted and pinned, with no decision, attempt or outbox insertion` |
| Only the listed rollout routes are served, behind the authenticated boundary | `rollout route dispatches only explicit operations behind authenticated service boundary` |

Repeat it with `node test/dispatcher/test-rollout.mjs`. Last repeated for #14682 on wave7 at
`837ddd93`: 8 pass, 0 fail. The local-only fallback (D16) is covered in
`test/dispatcher/test-feature-wiring.mjs` (`with the hub down preflight shows the cached planning
view, local-only, with its age and no token`) and watched live by the `dispatcher-fail-closed` probe.

## Pacing and limit alerts

### Where alerts appear

- **System notification.** One per episode. An episode opens when the hub's state first
  crosses a threshold and closes when the state clears. While the state holds, nothing
  is sent again.
- **Dashboard → project sidebar → Dispatcher → Pacing alerts.** Every open episode with how
  long it has held ("for 25m"), and the most recent cleared pace episode per account with
  how long it lasted. A notification the OS refused (switched off in Settings, or macOS
  permission missing) shows here as "notification not delivered". It is not retried each
  minute.

The ledger of episodes is kept on this machine (`tr.dispatcher.alerts` in local storage),
so restarting the app does not raise an episode that is already open again.

The hub serves the pacing state at `GET /dispatcher/pacing`. The app's panel is not yet fed by
that route: until a poller lands it reads "No pacing or limit alerts." whatever the hub says, so
check the route directly when it matters.

### Alert reference

#### Adjust pace: an account runs out before its reset

**Raised when** the forecast (current burn to the reset plus planned ready-card spend)
runs out before the reset on three consecutive one-minute samples.
**Clears when** five consecutive samples are safe: not running out *and* at least 10%
headroom. A thin-headroom sample does not count toward clearing, so the alert does not
flap at the line.

**What already happens.** Lower-priority projects slow first. Running work is never
stopped or preempted by this alert, and priorities are never changed for you.

**What to do.**
1. Run `trantor capacity --version 1` (or open Dashboard → Dispatcher) and read the
   account's capacity row: remaining, held liability, and the reset.
2. Reorder projects or move a deadline in the priority list if the work that matters most
   is not at the top. The planner replans queued work on the new order.
3. Or top up the account, or raise its daily limit, if the spend is intended.
4. Doing nothing is a valid answer: queued low-priority work waits for the reset.

A fleet kill is your declared stop. While the fleet is killed, pace alerts are recorded
but not notified. If the kill lifts while the alert is still open, you get the one
notification then.

#### 80% of daily limit with under $5 cash

**Raised when** today's spend reaches 80% of the account's daily limit and its known cash
balance is below $5. Unknown spend or unknown cash never raises it.
**Dedupe.** One per account per UTC day. If spend drops back under the line and crosses
it again the same day, that crossing is a new episode.

**What to do.** Top up the account, or lower its daily limit so the remaining cash lasts.
The notification names the reset in both forms (time until, and UTC wall time).

#### Weekly limit proposal

**Raised** once per account per ISO week, after the Monday 09:00 UTC review of the seven
preceding complete UTC days.

| Kind | What it says | What to do |
|---|---|---|
| Proposal | A new daily limit, `min(cash/7, clamp(1.25 × P90, 0.75 × limit, 1.25 × limit))` | Accept or reject in Dispatcher. Acceptance takes effect the next UTC day after a fresh account check. No answer keeps the current limit. |
| Pause or top up | Cash covers under $0.25 a day | Top up, or pause the account. |
| Insufficient spend evidence | The days with missing or unbounded usage, and no number | Nothing to decide. Fix the missing usage source if it persists. Limits stay as they are. |

A proposal never spends money and never activates itself. A policy or account change
supersedes a pending proposal.

## Shadow host capacity and placement

Machine capacity comes from the active policy's `machineLimits.maxSeatsByMachine`,
keyed by the exact machine IDs in the snapshot. An absent entry means zero seats
and leaves work waiting on `machine_full`. Keep the other CPU, memory and disk
limits when adding this map. The operator ruling for trantor on 2026-12-05 is:

```json
{
  "maxSeatsByMachine": { "netcup": 6, "MacBook-Pro-M1": 2 },
  "maxSeatsSource": "operator, 2026-12-05"
}
```

Activate these fields in a new policy version before collecting the next bridge
snapshot. Drafts copy the active limits and report their source under
`summary.machineCapacity`; they do not supply fallback limits. Existing policy
hashes remain valid when these optional fields are absent.

When there is no default placement, a draft pins the host with the most qualified
measured seats and reports seats on other hosts under `summary.placement.excludedSeats`.
An existing default pin is preserved. Shadow board projections claim their whole
project repository tree, so a batch can select only one workspace card per project.
The rest wait on resource conflicts even when each card is individually assignable.
Board projections still cannot be admitted.

## Incident runbook

These are the §7 triggers. The immediate action is what the system does; the recovery is
what the operator confirms.

| Trigger | Immediate action | Recovery and evidence |
|---|---|---|
| Hub or store unavailable | New admission stops. Adapters stop on renewal loss at the lease boundary. Capacity and advice are local-only. | Restore the store; the hub rebuilds nonterminal attempts and the outbox and reconciles launch tokens and held windows before it leaves degraded mode. Cached advice is never rerun. `trantor capacity --version 1` stops saying LOCAL ONLY once it is back. |
| Heartbeat expiry or partition | Generation fenced, claims and budget quarantined, cancel sent, alert raised. | Authenticated stop proof, harvest and dirty artifact preserved, charges reconciled; only then release or replace. An unreachable host stays blocked. |
| 401, 403, 429 or outage | A correctly scoped breaker opens; no repeated normal calls. | Repair the account if needed, honor Retry-After; one bounded probe closes or reopens the breaker. |
| Spend crosses 150% or the daily limit | Attempt stopped and fenced, liabilities kept, a bounded top-up ask raised; new account work denied at the limit. | Approve or stop the ask in Dispatch controls with reconciled spend and fresh remaining. A larger lease commits before resume. Day rollover never discards old holds. |
| Wrong policy or poor decisions | Set the project to shadow; a severe budget or permission violation sets the fleet kill (`POST /dispatcher/control`). | `POST /dispatcher/policy/rollback` to the previous version with a reason; queued work is revalidated, unsafe queued work cancelled, running work reconciled under its original liabilities. Re-run failed drills before readmission. |
| Failed safety drill or canary | Promotion blocked; an enabled scope is disabled and alerted. | Fix under normal crew review, rerun the exact drill on the new SHA, record it with `POST /dispatcher/rollout/drill`, reapprove. `trantor canary` names a failed feature probe. |
| Unknown or stale budget | Work deferred; the missing binding, source, price or reset is named. | Refresh or repair the mapping, or approve an explicit expiring shared allowance. Unknown never becomes unlimited. |
| Priority edit conflict or pacing exhaustion | The revision conflict or the affected spend is shown; active attempts stay intact. | Reload, confirm order and deadlines; the hub generates a new policy and snapshot and replans queued work. |

## Review links

- Design: `docs/TDD-dispatcher.md` §7 (rollout stages, incidents, rollback), §7.1 (weekly proposals, features),
  §8 (packages), §9 (drills D1 to D25). Brief: `docs/PRD-dispatcher.md`.
- Cards: B6 #14677 (integration, routes), B7 #14678 (capacity, preflight), B9b #14670 (feature
  registry), B10b #14680 (pacing alerts), B12 #14681 (rollout evidence), B13 #14682 (this page).
- Feature probes for this page: `dispatcher-runbook` and `dispatcher-fail-closed` in
  `docs/FEATURES.md`.
