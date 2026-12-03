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
  (researching the exact source for each is the first card). A model id that is not in the live
  list is refused or flagged, never used blindly.
- **Budget.** Remaining quota and reset time per window (Claude 5h and 7d with the Wednesday 18:00
  reset, Codex 5h and 7d, Kimi, Z.ai, Qwen), prepaid balances, and a burn rate from telemetry so
  the ledger can say "at this pace Codex runs out before its reset" or "Claude has 90% left and
  resets in 6 days: spend it".
- **Machines.** Mac and netcup: cores, load, memory pressure, swap, disk, seats running.
- **Seats.** Alive, last turn, recent outcomes, model actually running (no more `cli-default`).

### 2. Learned model fitness

Aggregate telemetry by (provider, model, effort, harness, task kind, difficulty): success rate,
bounce rate, median duration, tokens per card. Record the real model behind CLI-default seats. The
fitness table replaces the hard-coded seat preference (`CREW_PREF`), the token forecast and the JS
capability floors. The 2026-06 capability snapshot and price list become a prior that live outcomes
override.

### 3. The dispatch decision

`trantor advise` v2 takes a request already split into cards (kind, difficulty, subsystem, size,
dependencies) and returns, per card: provider, model, effort, harness (crew seat, Claude sub-agent,
Scrooge one-shot) and machine, plus the parallel groups and the expected wall time and spend. It
weighs expected quality per cost per minute, paced against each provider's budget and reset. Claude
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
- A seat that fails twice on the same contract is swapped automatically to the next-best pick.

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

## Slices (parallel where marked)

| # | Slice | Depends on | Parallel |
|---|---|---|---|
| 1 | Live model discovery for every provider, including Codex, Kimi, Claude, Gemini | none | yes |
| 2 | `/capacity` ledger: budget, burn rate, reset pacing, machines, seats | none | yes |
| 3 | Real model recorded per turn; fitness aggregation by model, task, difficulty | none | yes |
| 4 | No silent failures: unknown-error stderr, alive-but-turnless, auto-swap, Kimi fixed | none | yes |
| 5 | Feature registry and scheduled canary | none | yes |
| 6 | `advise` v2: per-card provider, model, effort, harness, machine, parallel groups | 1, 2, 3 | after |
| 7 | Orchestrator preflight at session start and the dispatch rule | 2, 6 | after |
| 8 | Placement across Mac and netcup, seats started where advise says | 2, 6 | after |
| 9 | Scrooge folded in: one Node engine, `scrooge` and `relay_scrooge` as wrappers, Python engine retired | 3, 6 | after |
| 10 | Orchestrator-agnostic surfaces and a Codex-as-orchestrator drill | 6, 7 | after |

Slices 1 to 5 run at once on five seats, each a small card with its own drill.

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

### Slices added

| # | Slice | Depends on | Parallel |
|---|---|---|---|
| 11 | Fleet-wide pacing forecast and the "adjust pace" notification in the app | 2, 3 | after |
| 12 | Drag-ordered Open projects with optional deadlines; priority feeds the Dispatcher | none | yes |
| 13 | Prepaid daily limits with 80% and low-balance alerts; crew-seat API spend recorded | 2 | after |
