# PRD: the Dispatcher, Trantor's resource-aware factory brain

Status: draft for the operator, 2026-12-03. Nothing here is built yet.

## Why

Trantor exists to turn many cheaper models into fast, parallel, tested production. Right now it
does the opposite. The operator, 2026-12-03:

> "You always basically default to what's right in front of you, not have and have no idea or
> check what's available." "Everything seems to be hard coded." "We're just dropping things
> silently." "I would rather you spend more time upfront figuring out what is the best model and
> effort to use on any available resource for the task at hand."

Evidence from the same day:

- Capacity was idle: Codex 99% of the week left, Kimi 100%, Z.ai 48%, Qwen active with 8 models,
  DeepSeek $13, OpenRouter $17, Claude 2% used. The orchestrator used two seats, one card at a time.
- glm-5 ran `glm-5.3` while `glm-5.4` was live on the plan; the router's picks stop at 5.3.
- glm-5 turns took 631-1006 s against codex-8's 125-608 s on similar cards. Part of that was the
  orchestrator asking every seat to run the 10-minute root suite on Linux, which proves nothing.
- Kimi-9 failed 24 of its last 36 turns as `api-error: exit 1 with no known failure pattern`.
  Nobody was told why.
- The duty seat ran on a deleted node binary and took no turn for three days while showing online.
- The chat's prompt pills vanished because herdr reported an idle session as working.
- `trantor models` lists only opencode providers; Codex, Kimi and Claude have no live model list.

## Goal

Before any batch of work, the orchestrator can answer, from live data:

1. What can I run right now? Every provider, its live models, remaining quota and when it resets,
   and every machine's headroom.
2. What is the best model, effort and harness for each task here, given quality, cost, speed and
   how much budget is left before each reset?
3. How should this request split into cards that run in parallel, and where does each run?
4. Did anything that used to work stop working?

Then it dispatches, supervises, merges and verifies, and learns from the outcome.

## What already exists (reuse, don't rebuild)

| Piece | Where | Keeps |
|---|---|---|
| Usage and resets for Claude, Codex, Kimi, Z.ai, Qwen, OpenRouter, DeepSeek, Moonshot | `lib/balances.mjs`, pushed to the hub per machine | the adapters |
| Per-turn telemetry (model, duration, outcome, tokens, machine) | runner jsonl, `POST /telemetry/turns`, `/insights` | the store and routes |
| Machine load (cpu, memory) per host every 30 s | `lib/machine-health.mjs` | the beat |
| Cost and quality router with capability scores | `engine/bin/scrooge` | the weighing math |
| Model catalog with effort per difficulty | `configs/model-catalog.json`, `lib/model-catalog.mjs` | the effort flags |
| Advisor (solo, scrooge, crew, hybrid) | `bin/advise.mjs` | the card shape |
| Seat record and bench rule | `lib/seat-record.mjs` | the bench idea |

## What changes

### 1. One live capacity ledger

A hub view `GET /capacity` (and `trantor capacity`) that merges, per provider and per machine:

- **Models, live.** Every provider lists its models from its own source at seat start and daily:
  opencode providers via `opencode models`; Codex, Kimi, Claude and Gemini via their CLIs or APIs
  (researching the exact source for each is the first card). Each model carries one state
  (Revision 1, R4): `callable`, `entitled`, `listed` or `unknown`. Only `callable` models are
  dispatched without asking; an `unknown` model that a CLI default runs stays usable and is labelled
  unknown, never treated as missing.
- **Budget.** Remaining quota and reset time per window (Claude 5h and 7d with the Wednesday 18:00
  reset, Codex 5h and 7d, Kimi, Z.ai, Qwen), prepaid balances, and a burn rate from telemetry so
  the ledger can say "at this pace Codex runs out before its reset" or "Claude has 90% left and
  resets in 6 days: spend it".
- **Machines.** Mac and netcup: cores, load, memory pressure, swap, disk, seats running.
- **Seats.** Alive, last turn, recent outcomes, model actually running (no more `cli-default`).

### 2. Learned model fitness

Aggregate attempt records (Revision 1, R5) by (provider, model, effort, harness, task kind,
difficulty, machine): success rate,
bounce rate, median duration, tokens per card. Record the real model behind CLI-default seats. The
fitness table replaces the hard-coded seat preference (`CREW_PREF`), the token forecast and the JS
capability floors. The 2026-06 capability snapshot and price list become a prior that live outcomes
override.

### 3. The dispatch decision

`trantor advise` v2 takes a request already split into cards (kind, difficulty, subsystem, size,
dependencies) and returns, per card: provider, model, effort, harness (crew seat, Claude sub-agent,
Scrooge one-shot) and machine, plus the parallel groups and the expected wall time and spend. It
ranks by expected time to an accepted result with cost as a tie-breaker (exact rule: R2 and R14, which win over this sentence), paced against each account's budget and reset. Claude
seats and sub-agents are in the pool, priced by remaining weekly % and time to reset.

The orchestrator's session start carries the ledger summary and the rule: check capacity, split
into parallel cards, run advise, then dispatch. The orchestrator spends its own tokens on the split
and the verification, not on defaulting.

### 4. Placement: Mac or netcup

Decided per card from live load and the card's needs, not a fixed rule. UI drills, Rust builds and
the installed app run on the Mac. Plain coding seats run where load and memory are lowest; on
2026-12-03 netcup had 16 cores at load 1-2 while the Mac (10 cores, 32 GB) was at load 8 with 3.9 GB
of swap. Seat speed is mostly model API time, so placement chases headroom and local needs, and the
fitness table measures whether a host is actually faster.

### 5. Nothing fails silently

- A seat error the classifier does not know keeps its stderr tail on the card and in `/insights`
  (Kimi first).
- A seat that is alive but has taken no turn while work waits for it is a fault (the duty seat).
- Launchers resolve a stable node, and `trantor doctor` checks every background agent (card #14646).
- A seat whose attempt fails twice on the same card for a non-infrastructure reason is swapped to
  the planner's next-ranked eligible pick, through the executor's safe handoff (Revision 1, R1).

### 6. The project does not forget features

`docs/FEATURES.md`: a registry of every long-standing feature with a live probe (duty seat takes
turns, wake delivers, chat working line and pills follow the real state, release installs, the
Workspace layouts render, file actions don't commit). A scheduled canary runs the probes and posts
any that went quiet the same day. Every card names the features its files touch, and their probes
join its drill. The orchestrator's brief before a batch lists open regressions first.

### 7. Scrooge folds into Trantor (operator, 2026-12-03)

Scrooge (`engine/`, a Claude Code plugin from about a year ago, Python) was the first attempt at
this: route each task to the best quality-per-cost model and keep a spend ledger. What it has today:
a weighing formula (capability floor by difficulty percentile, then quality^1.5 / cost^w), a
capability snapshot from 2026-06-04, a price list from 2026-06-01, hand-written per-model lessons,
a cost ledger, and one-shot calls to cheap models. The Advisor carries a second, simpler copy of the
same logic in JavaScript (`scroogeModelFor` in `bin/advise.mjs`), so the two already disagree.

Decision proposed: Scrooge stops being a separate plugin and becomes the Dispatcher's engine inside
Trantor, in one language (Node, like the rest of the CLI and hub; doctrine rule 6, one language per
layer). Keep the weighing idea, the ledger and the lessons; replace the frozen snapshots with the live
ledger (section 1) and learned fitness (section 2). Scrooge's one-shot calls become one harness the
Dispatcher can pick ("stateless one-shot"), next to crew seats and sub-agents. `relay_scrooge` and
the `scrooge` command keep working as thin wrappers until nothing calls them, then go.

### 8. Any orchestrator, not only Claude Code (operator, 2026-12-03)

Someone who installs Trantor may orchestrate from Codex, the DeepSeek harness, Kimi or anything
else. So the Dispatcher lives in Trantor's own surfaces, never in one harness's plugin system:

- The hub holds the ledger, fitness and decisions (`/capacity`, `/advise`), reachable by any signed
  client.
- The CLI exposes them plainly (`trantor capacity`, `trantor advise`, `trantor dispatch`), with
  `--json` for agents.
- The relay MCP server exposes the same as tools (`relay_capacity`, `relay_advise`), and MCP works in
  Codex, Kimi, opencode and Claude Code alike.
- The orchestrator brief and the dispatch rule reach each harness through what `trantor connect`
  already wires per CLI (hooks where a harness has them, rules or instruction files where it does
  not), generated from one source.
- Claude-specific pieces (sub-agents, Workflows) are one more harness the Dispatcher may pick when the
  orchestrator is Claude Code, never a requirement. The equivalent for a Codex orchestrator is its
  own sub-agents or crew seats.

Gate: the same batch, run with Codex as the orchestrator, gets the same plan from `trantor advise`
and dispatches it without anything Claude-only.

## Hard-coding that becomes data

The roster, seat preference per difficulty, token forecasts, capability floors, the pinned price
proxy, mode thresholds, plan tiers, the glm default provider, the native-CLI list with no discovery,
and the 8-model static catalog. Reset times are already read live and stay that way.

## Revision 1 (2026-12-03): architecture, contracts and the review's gaps

The crew review (card #14650) returned 5 of 5 REVISE. This section answers it and wins over any
earlier section it contradicts.

### R0. Architecture: three separate parts (codex-8's proposal, adopted)

1. **Collectors** only observe. Discovery, balances, burn, machine health, seat state and attempt
   outcomes each write timestamped observations. A missing or stale observation stays null with an
   age; unknown is never zero and never unlimited.
2. **The planner** is a pure, versioned function: `plan(snapshot, cards, policy) -> decisions`. It
   reads one pinned capacity snapshot and the policy version, holds no state, and explains every
   decision (eligible candidates, why the pick won, what was excluded and why). The same snapshot,
   cards and policy version always give the same plan, which is what "any orchestrator gets the
   same plan" means (§8).
3. **The executor** admits and runs decisions. It takes budget leases, launches the attempt on the
   chosen harness and machine, observes it, reconciles actual spend, and releases the lease.

The UI, the CLI (`trantor capacity`, `trantor advise`, `trantor dispatch`, all with `--json`) and the
MCP tools call the same hub service; none of them carries its own routing logic. `bin/advise.mjs`'s
JS copy of the weighing (`scroogeModelFor`) goes away once the planner replaces it.

### R1. The dispatch lifecycle (gap 1)

- A dispatch request carries an idempotency key; repeating it returns the same attempt, never a second.
- One active attempt per card. A new attempt needs the old one ended (done, failed, cancelled,
  expired).
- **Budget leases.** Before launch the executor reserves an estimated spend against each budget
  window the attempt draws on (for example Claude 5h and 7d). Reservation is atomic in the hub
  store, so two projects cannot both take the last of a window. A lease expires if the attempt never
  reports, and actual spend replaces the estimate when the attempt ends.
- **Lost acknowledgement.** If a launch succeeds but its acknowledgement is lost, the next request
  with the same key finds the running attempt by its key instead of launching again.
- **Safe swap.** A swap first fences the old seat (it is told to stop and its writes to the card are
  refused), saves its unharvested commits to a `harvest/<card>` ref (the mechanism seats already
  use), then starts the new attempt from the latest commit. External effects are never replayed.
- **Retry budget.** At most two swaps per card, with backoff. After that, or when no candidate is
  eligible, the executor stops and reports `no feasible assignment` with the reasons.
- **Operator controls.** A kill switch per project and fleet-wide, a manual override of any decision,
  and an audit log of every decision, lease and policy change.

### R2. Formulas, thresholds and taxonomy (gap 2)

- **Eligibility first (hard filters).** Callable model; harness supports the task; the machine has the
  needed tools and credentials; the capability floor for the difficulty; the provider is not
  circuit-broken (R4); the lease can be granted inside the reserve (R2, reserves).
- **Ranking second.** Among eligible candidates, minimize expected time to an accepted result
  (accepted = the card's drill passed), with marginal cost as a tie-breaker and a constraint, not a
  term to maximize:
  - expected time = median attempt duration / success probability, from fitness (R5);
  - marginal cost for prepaid APIs = estimated tokens × price; for subscriptions = the share of the
    remaining window the attempt would use, so a window about to reset with plenty left is cheap and
    a nearly empty one is expensive. Spending expiring quota never outranks useful verified work.
- **Reserves.** Each subscription window keeps an orchestrator reserve: by default 15% of the window
  for whichever harness is the active orchestrator, configurable per account. Crew-only providers
  (Kimi, GLM, Qwen) have no reserve; running them dry is allowed and reported with the reset time.
- **Priority and deadlines.** Ready cards are scheduled by project priority (the sidebar order: top
  weight 1.0, then 0.7, 0.5, 0.35, …), raised by a deadline as it nears (weight doubles in the last
  48 hours), with aging so lower-priority work still advances (each hour waiting adds 5% weight).
- **Task kinds.** A fixed starting taxonomy the orchestrator assigns when it writes a card: `ui`,
  `frontend-logic`, `backend`, `hub`, `cli`, `rust-native`, `test-fix`, `research`, `review`,
  `docs`. Unknown kinds fall back to difficulty-only fitness.
- **Definitions.** Bounce: the card moved from testing back to doing by someone other than its seat.
  Hollow done: a seat reports done but the orchestrator's drill fails or the diff is empty.
  Fails twice: two attempts on the same card ended `failed` for non-infrastructure reasons.

### R3. Security and privacy (gap 3)

- `/capacity`, `/advise` and `/dispatch` require signed requests and reuse the hub's existing scopes
  and project-link rules. A project sees fleet-wide budget aggregates (window %, reset, burn), never
  another project's card contents.
- Fleet-wide planning never grants cross-project mutation: a dispatch can only touch projects the
  caller is scoped to.
- Stderr tails and decision logs are scrubbed by `lib/redact.mjs` before they are stored, and kept
  30 days (attempt records 180 days).

### R4. Discovery states and fallback (gap 4)

- Model states: `callable` (proved by a successful call or a seat turn in the last 24 hours),
  `entitled` (the account's plan includes it), `listed` (the provider lists it), `unknown` (no source).
- Discovery refreshes at seat start and daily; a result older than 48 hours is stale and the planner
  treats its models as `listed`.
- A provider whose discovery times out keeps its last good result, marked stale.
- **Circuit breakers** are separate from quality. A 401, 403, 429 or outage opens a breaker on that
  provider or model with backoff and the provider's retry-after; the breaker closes on the next good
  call. Breakers never become quality scores, and quality exclusions need the operator.

### R5. Fitness you can trust (gap 5)

- Fitness is built from attempt records (attempt id, card, seat, provider, model actually run,
  effort, harness, machine, start and end, commit, outcome, infrastructure flag), so a swap credits
  the attempt that did the work, never the card's final assignee.
- Infrastructure failures (auth, quota walls, crashes of the runner or machine) are excluded from
  quality and counted only toward circuit breakers.
- **Cold start and sparse data.** Each cell needs 5 attempts in the last 30 days before it is used
  alone; below that it is pooled with its parent (drop machine, then task kind, then effort) and
  finally with the capability prior. Estimates carry their sample count.
- **Exploration.** Up to 10% of eligible low-risk cards (easy or medium) may go to a candidate with
  little data, so an early winner does not monopolize the evidence.

### R6. Degraded modes (gap 6)

- Hub down: the CLI and MCP fall back to local balances and the last cached plan, mark the output
  local-only, and the executor does not take new leases.
- Discovery down: the last good result, marked stale (R4).
- Planner error: the orchestrator may read today's advisor output as advice only, and says so; no lease is taken and nothing launches from it (R10).
- Targets: `/capacity` answers in under 1 second from cache; a plan for 20 cards in under 3 seconds.

### R7. Migration and rollback (gap 7)

- **Shadow mode first.** The planner runs beside today's advisor for at least one week of real
  batches; both decisions are logged and compared, and the operator sees the differences.
- The planner becomes the routing authority only after the shadow comparison, behind a per-project
  flag that can turn it off.
- **Scrooge (scope cut, 3 reviewers).** Scrooge's one-shot executor stays as it is behind the
  planner's harness interface; `scrooge` and `relay_scrooge` keep working; its ledger keeps writing.
  Retiring the Python engine is deferred until slices 1 to 3 have replaced its frozen inputs and
  parity fixtures pass.
- Hard-coded values (CREW_PREF, forecasts, floors, roster) move to policy config first, with today's
  values as defaults, before the fitness table overrides them.

### R8. Acceptance and baselines (gap 8)

- **Baseline (2026-12-01 to 12-03, from the runner logs):** glm-5 card turns 631 to 1006 s, codex-8 125
  to 608 s; 2 seats busy per batch; Kimi 24 of 36 turns unexplained `api-error`; Codex 99% and Kimi
  100% of the week unused.
- **Targets:** median time per card down 40%; seats busy per batch matching the plan; every failed
  attempt names its cause; each subscription window at least 60% used before its reset when work was
  queued; no budget overrun from concurrent projects.
- **Drills (from codex-8's list):** duplicate dispatch with the same key; two projects claiming the
  last of a window at once; 5h exhausted while 7d remains; a stale balance; a provider denial
  (403/429); a crash during a swap; permission separation between projects; the same snapshot giving
  the same plan through the CLI and MCP; Codex as the orchestrator running a batch.

## Revision 2 (2026-12-03): what the re-review left open

The re-review of Revision 1 (card #14650: codex-8, glm-5, kimi-9, deepseek-v4-pro; zai/glm-5 could
not run) returned REVISE with fewer gaps. This section answers them and wins over Revision 1 where
they differ. Items reviewers labelled TDD (schemas, payloads, exact endpoints) stay for the TDD.

### R9. Model-state precedence (3 reviewers)

One rule, applied in this order when the planner decides whether a model is eligible:

1. An open circuit breaker on the model or provider makes it ineligible, whatever else is known.
2. `callable` within 24 hours is eligible without asking.
3. A model a running seat is using right now through its CLI default is eligible for that same seat
   and harness, even if discovery says `unknown` or is stale: the live turn is the evidence. It is
   not offered to other seats until discovery or a call confirms it.
4. `entitled` or `listed` (fresh, under 48 hours) is eligible only for exploration (R5) or when the
   operator pins it on a card.
5. Stale or `unknown` with no live use is not eligible, and the plan names it with the reason.

### R10. Lease expiry and safe fallback (3 reviewers)

- A lease carries a heartbeat: the executor renews it from the seat runner's own presence
  heartbeat (posted every 30 seconds while the runner lives, mid-turn included), not from turn ends,
  so a long turn keeps its lease. A lease with no runner heartbeat for 10 minutes expires.
- Expiry first fences: the attempt is marked expired, its seat is told to stop, and the hub refuses
  further card writes from that attempt id. Only then is the budget released and a new attempt
  allowed. An attempt that wakes up after expiry finds its writes refused and stops.
- Unharvested commits from an expired attempt are saved to `harvest/<card>` as in R1 before any new
  attempt starts.
- Fallback is safe by construction: any degraded path (hub down, planner error, discovery down) may
  only refuse or defer new work; it never launches, swaps or extends an attempt.

### R11. Budgets per account, and the orchestrator reserve for any harness (3 reviewers)

- Budgets are keyed by billing account and window, not by seat or project. Two seats on the same
  Codex login share one 5h and one 7d budget; leases from every project draw on that shared budget.
- The orchestrator reserve belongs to the account the active orchestrator bills to, whichever
  harness it is: Claude Code bills to the Claude account, a Codex orchestrator to the Codex
  account, a DeepSeek-harness orchestrator to the DeepSeek prepaid balance. Each live orchestrator
  registers its account with the hub; the reserve is 15% of each window of that account. For a
  prepaid orchestrator account it is 15% of that account's daily limit (operator decisions), and
  never less than $0.25.
- Several orchestrators on one account share one reserve, sized for all of them.
- Admission: a lease is granted only if the account's remaining window minus the reserve minus
  outstanding leases covers the estimate. Otherwise the planner picks the next eligible account or
  returns `no feasible assignment`.

- **Stop-loss.** When an attempt's actual spend passes 150% of its lease, the executor pauses it,
  fences it as in R10, and asks the orchestrator to approve more or stop. A day's prepaid spend that
  reaches its limit stops new prepaid leases until the next day or an operator override.
- **Migration to accounts.** Existing seats map to accounts from their CLI login (the same source
  `lib/balances.mjs` already reads); a seat whose account cannot be determined is treated as its own
  account with no shared budget data, and the plan says so.

### R12. Fitness counts verified outcomes only (2 reviewers)

An attempt counts as a success only when the orchestrator's drill on that card passed (the card's
done note carries the drill result). A seat's own "testing" report is not success. Bounces, hollow
dones and failed drills count as failures. Attempts without a drill result yet are pending, not
counted.

### R13. The gate out of shadow mode (2 reviewers)

The planner becomes the routing authority for a project only when, over at least 20 shadow-mode
cards across at least 5 days:

- the planner's pick agrees with the advisor's or, where it differs, the operator rates the
  planner's pick as at least as good in at least 80% of differences;
- no lease, budget or permission drill (R8) failed;
- the projected budget use stayed inside every account's reserve.

The operator approves the switch per project; a single flag turns it back off.

### R15. Ready means dependencies accepted

A card is ready for dispatch only when every card in its `deps` is accepted (its drill passed and it
is done). Parallel groups are formed from ready cards only; a card whose dependency is merely in
testing waits. A dependency that fails makes its dependents wait, never launch.

### R14. Ranking and priority math, made exact (1 reviewer each)

- **Expiring quota.** Marginal cost of a subscription attempt = estimate / (remaining window − reserve
  − outstanding leases). It feeds only the cost tie-breaker. It cannot make an ineligible or lower
  expected-quality candidate win: candidates are first ordered by expected time to an accepted
  result; every candidate whose expected time is at most 1.10 × the best candidate's expected time
  is in the tie set, and the tie set's lowest marginal cost wins.
- **Priority weight** of a ready card = base × deadline × aging, where base comes from the sidebar
  order (1.0, 0.7, 0.5, 0.35, then 0.25 for the rest), deadline is 2 inside the last 48 hours of a
  project deadline and 1 otherwise, and aging = 1 + 0.05 per hour waiting, capped at 2. The weight is
  capped at 4.

## Slices (Revision 1)

| # | Slice | Depends on | Parallel |
|---|---|---|---|
| 1 | Live model discovery with states and breakers (R4) | none | yes, built (#14652) |
| 2 | `/capacity` collectors and view: budgets, burn, machines, seats, and crew-seat API spend (R0, R3, R6) | none | yes, built (#14653) |
| 3 | Attempt records, the real model per turn, read-only fitness (R5) | none | yes, built (#14654) |
| 4 | No silent failures: unknown-error stderr (redacted), alive-but-turnless, Kimi's real error | none | yes |
| 5 | Feature registry and daily canary (§6) | none | yes, built (#14655) |
| 6 | The planner, pure and versioned, in shadow mode beside the advisor (R0, R2, R7) | 1, 2, 3 | after |
| 7 | The executor: leases, idempotent dispatch, safe swap, retry budget, kill switch (R1) | 2, 6 | after |
| 8 | Orchestrator preflight and the dispatch rule, all surfaces calling the hub (R0, §8) | 2, 6 | after |
| 9 | Placement across Mac and netcup inside the planner (machine in fitness, R5) | 2, 3, 6 | after |
| 10 | Drag-ordered Open projects with deadlines (feeds R2) | none | yes |
| 11 | Prepaid daily limits enforced as leases, with 80% and low-balance alerts (spend is recorded by slice 2) | 2, 7 | after |
| 12 | Fleet pacing forecast and the adjust-pace notification | 2, 3, 6, 10 | after |
| 13 | Harness adapters (discover, capabilities, launch, observe, cancel, hand off) and the Codex-as-orchestrator drill | 7, 8 | after |
| 14 | Python Scrooge retirement, after parity fixtures (R7) | 1, 2, 3, 6 | deferred |


## How we know it works

- Median card cycle time and wall time per batch drop from today's numbers.
- Seats busy per batch goes from 2 to the number advise asks for.
- Each subscription's weekly budget is mostly used before its reset instead of expiring idle.
- Every seat failure on the board names its cause.
- The canary catches a broken long-standing feature before the operator does.

## Operator decisions (2026-12-03)

### Pacing is global, across every project

The operator runs several projects at once, and usage is shared. So the ledger and the pacing are
fleet-wide, not per project. The status bar at the bottom of the app already shows live usage; the
Dispatcher reads the same data.

- Orchestrators of different projects share the ledger and can see each other's planned spend.
- The Advisor watches every live project, estimates the usage of what each one is building, and
  forecasts each budget against its reset.
- When the forecast says a budget runs out before its reset, the app raises a notification: adjust
  what we're building, or slow the pace, and here is which project is spending what.
- The orchestrator budget is protected first, whatever harness the orchestrator is (Claude, Codex,
  DeepSeek). Running a crew provider dry (Kimi, GLM, Qwen) is fine; the app says so and names its
  reset time.

### Project priority: drag the open projects

- The Open projects list in the sidebar becomes user-ordered by drag, replacing last-used order.
  Top is most important.
- Resources go by priority: when budgets are tight, the top project keeps its seats and pace and
  lower projects slow or pause first.
- A project may carry an optional deadline, which raises its weight as the date nears.
- When pacing needs a decision, the notification asks the operator to confirm or reorder the
  priority instead of guessing. This works the same for any person running Trantor.

### Prepaid APIs: a daily limit, starting conservative

Data on 2026-12-03: DeepSeek $13.26 left, OpenRouter $17.25 left. Scrooge one-shot spend was $0.50
over 30 days (max $0.13/day). Crew-seat API spend is not recorded anywhere yet, which slice 2 fixes.

- Starting limits: DeepSeek $2/day (about 10M tokens on deepseek-v4-flash) and OpenRouter $3/day,
  about a week of runway each at full use.
- Alert at 80% of a daily limit, and when a balance drops under $5, with a top-up prompt.
- The limits live in config, and the Dispatcher proposes new ones weekly from real spend.

### No exclusions, but fitness can propose one

Every provider and model is in the pool. When the fitness table shows a provider or model keeps
failing, bouncing or ignoring instructions (bounce rate, hollow dones, repeated fixes), the
Dispatcher lowers its weight and raises it to the operator as a proposed exclusion with the evidence.
It never excludes on its own.

