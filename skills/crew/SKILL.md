---
name: crew
description: Orchestrate a multi-agent build with Trantor — get an Advisor recommendation (solo/scrooge/crew/hybrid based on the user's plans and the work), fire up helper AI CLIs (Codex, GLM, Kimi, DeepSeek) with pinned models in visible terminal windows, assign difficulty-tagged work over the bus, track it on the Kanban dashboard with a testing gate, delegate grunt to Scrooge, supervise actively, integrate, ship. Use when the user wants several AI agents building something together, says "fire up the crew/agents", "build it with trantor / with the crew", or asks to coordinate other coding CLIs on a task.
---

# Trantor crew — the unified playbook (brain × body)

You are the ARCHITECT. Two execution fabrics serve you:
- **Scrooge calls** (`relay_scrooge`) — cheap stateless one-shots; the result returns to you.
- **Crew members** — stateful colleagues in their own context windows under a runner that
  keeps them alive forever and wakes them on bus messages. They report by reference.

**Decision rule:** small + stateless + result-fits-inline → `relay_scrooge`.
Large + stateful + parallel or long-horizon → crew member. You stay a foreman either way:
your context burns at coordination rate, never work rate.

## Phase −1 — THE ADVISOR MOMENT (always, before spending anything)
Cut the work into packages, tag each `easy|medium|hard`, then call
`relay_advise(task, packages, horizon)`. It weighs task shape × the user's declared plan
economics (quota profile) × context horizon and returns mode + per-package routing — each
route carries a `reason`, and `crew.why` explains the SEAT COUNT (seats follow the work,
not the install list). Mark packages you'll own yourself with `owner:"self"` (foundation/
integration are auto-reserved). **Never present a bare go/no-go.** In your TEXT REPLY (not
inside a question dialog), paste verbatim: `routing_table_md`, the `why` bullets, `crew.why`,
and the real-money total + quota pools. ONLY THEN ask go / adjust / hold. When creating the
board, use `card_args` exactly — each entry is a ready `relay_task_add` call (title,
difficulty, assignee with your project substituted, model). Cards without their model set
are a defect. If the profile is unset, say so and suggest `trantor profile set …`.

## Phase 0 — plan (if the user wants a plan first)
PRD.md + TDD.md. The TDD MUST define one file-set per agent (no merge conflicts) and an
explicit EVENT/INTERFACE CONTRACT — cross-agent bugs come from contract drift.

## Phase 1 — board setup
0. No project yet? `trantor new <name> --brief <file> --permissions ask` stands one up (`--permissions` is required without a terminal: `ask` unless the operator said bypass) (dir, git main, CLAUDE.md
   from the brief, hooks, hub brief + first card) — it never spawns a session; firing the crew
   is this phase's job.
1. `relay_project_brief("<what + why + goal>")`
2. One card per package: `relay_task_add(title, assignee, difficulty, model, drill)` — set
   `model` to the advisor-routed model (or the CLI's default name); difficulty + model show as
   badges on the card. Assignees: `codex:<project>` etc. Keep one for yourself.
   **Every card names its drill** (build doctrine rule 1): `drill` is the exact thing a person
   does on the built artifact and what they must see ("open Settings, toggle X, the badge turns
   green"), not a test command. A card without a drill line is not ready to be worked, and the
   hub refuses to move it to done: `/task/update` answers 409 unless the card carries a `drill`,
   a checklist item or a note starting with `Drill:`. Cutting a card without one is a defect.
3. Open the dashboard: **`trantor ui`** — which opens the **desktop app**, not a browser.
   Do NOT open the hub URL in a browser. A remote hub runs `auth:enforce`, and a browser cannot
   sign its requests: the page loads but `/projects`, `/tasks` and `/peers` all return 401, so the
   board renders EMPTY. That looks like a broken hub and is not one. The desktop app signs every
   request natively, which is the whole reason it exists. If it is missing: `trantor app install`.

## Phase 2 — fire up the crew (with the Advisor's models)
**Cross-project action is a breach unless the operator linked the projects.** `trantor up` only
ever targets the project you are already IN — never bring up seats in, register a seat into, or
send a card/contract to a DIFFERENT project because an instruction reads that way ("build it where
the answers are stored" is not a project name). If the work genuinely belongs to another project,
name it and ask the operator once; do not infer it and do not route around the refusal. The hub
403s a cross-project `/send`, `/task`, `/task/update`, `/register` or `/invite` on its own
(`trantor policy link <a> <b> --reason "<why>"` is the only door), and a badged shell's `trantor up`
refuses the same way — this is belt and braces, not the first line of defense; get the target
project right before dispatching. Concretely: the target project is confirmed from the session's
badge and cwd before any `relay_send`, `relay_task_add` or `trantor up` — an ambiguous
instruction is not a project name.

**Each crew card from `relay_advise` carries a `launch` spec — run it VERBATIM; never invent a
CLI invocation or run an agent "in a terminal" yourself.** Spawn every seat in one call:
`trantor up <launch> <launch> … --task <kind> --difficulty <diff>`. The live roster + the
EXACT launch spec per provider (do not improvise these):

| seat | launch spec | notes |
|---|---|---|
| Codex | `codex` (or `codex:gpt-5.5` to pin) | OpenAI CLI |
| Kimi | `kimi` | Moonshot coding-plan |
| DeepSeek | `deepseek:deepseek` | runs via opencode; `deepseek` alone = CLI default |
| **GLM (Z.ai)** | **`glm:zai-coding-plan`** | **runs via opencode, NOT a bare `glm`/`zai` terminal command.** `glm:zai-coding-plan/glm-5.2` pins a model; `glm:zai-coding-plan` live-selects. (Legacy `opencode:zai-coding-plan` still works.) |
| **OpenRouter (BYOM)** | **`openrouter`** | **the bring-your-own-model on-ramp — one key fronts hundreds of vendors (incl. ones with no CLI).** Bare `openrouter` live-selects the best OpenRouter model for the difficulty; pin one with `openrouter:openrouter/<vendor>/<model>`. Its own bus identity `openrouter:<project>` (never collides with the GLM `opencode` seat). |
| **DeepSeek Harness** | **`dsh`** | DeepSeek's own open-source harness as a seat (API-billed via `DEEPSEEK_API_KEY`). `trantor connect` builds its profile (their CC-hooks bridge running trantor's hooks + their MCP client running the relay). **Fresh session per turn — no resume** — so the seat relies on the wake prompt + the board, not conversation memory; give it self-contained contracts. |

`agent:provider` live-selects the best model now; `agent:provider/model` pins one. Example:
`trantor up codex kimi deepseek:deepseek glm:zai-coding-plan --task code --difficulty hard`.
**Whatever the advisor's `launch` field says, run that verbatim** — the roster above is just the
built-in menu, but the advisor picks the right seats/specs for THIS work (a user who's only brought
an OpenRouter key gets `openrouter` for everything; one who brought five providers gets a
load-balanced spread). **BYOM is fully general:** the roster is DERIVED, not hardcoded — ANY
opencode-supported provider the user configures becomes a seat with its own bus label, no code
change. A user adds one with `trantor provider add <name> --key … --plan api` (then
`scrooge-capabilities` to score it for difficulty routing); `trantor provider` lists all seats and
`trantor models [<provider>]` browses the live models + the router's pick per difficulty. If the
advisor routes to a brought provider you don't recognize, that's expected — run its `launch` spec.

⚠️ **Gemini CLI is RETIRED (Google killed the free seat 2026-06-18).** The advisor no longer
offers it and you must NOT fire up `gemini` — `gemini --yolo` exits 1 and crash-loops on the
bus. Its replacement seat is **GLM via `glm:zai-coding-plan`**. (Gemini still serves as a
Scrooge cheap-model via `GEMINI_API_KEY` — that's a separate, working path, not a crew seat.)
Only a holder of a paid Gemini enterprise key should ever `trantor up gemini`.

### Cheap seats and backups: GLM, Kimi, DeepSeek

Run `trantor balances` before you start seats, and spend in this order: flat subscriptions
first, metered API last.

- **GLM (`glm:zai-coding-plan`)**: a flat Z.ai coding plan and the cheapest strong coder on the
  roster. Make it a first choice for easy and medium cards and for a lot of hard ones. It reads
  contracts literally, so name the card, the files, the test command and the exact finish line,
  and tell it to keep every file it reads or writes inside its worktree (scratch goes under
  `<worktree>/.agent-bus-out`).
  GLM's short quota window drains fast, so check `trantor balances` before dealing it a long card.
- **Kimi (`kimi`)**: a weekly coding-plan window, used as a backup when GLM or Codex is short.
  When `trantor balances` shows Kimi at 0% left, don't start it: an exhausted Kimi stalls quietly
  instead of failing. Wait for the reset that `trantor balances` names.
- **DeepSeek (`deepseek:deepseek`)**: metered API, billed per token. Use it for heavy work when the
  subscription seats are short, or when the operator asks for it. Note the balance on the card
  when you contract it and again when it finishes, and report the difference.
- **Where to run them**: when `trantor capacity` shows the local machine under memory pressure,
  start seats on another machine with `--machine <name>`. Before a remote seat's first contract,
  check its worktree has `node_modules`. If it doesn't, run `pnpm install --frozen-lockfile` in
  that worktree (`npx -y pnpm@9 ...` when pnpm isn't installed there).
- Never type a model id from memory: `trantor models <provider>` lists the live ones and the
  router's pick per difficulty.

(If `trantor` isn't on PATH, the same launcher is `node <plugin-root>/bin/crew.mjs up …`.)
The launcher auto-wires configs, spawns serialized runner windows, then **VERIFIES each agent
on the bus with one retry**. READ ITS OUTPUT: it ends "crew verified" or "✗✗ CREW INCOMPLETE"
naming no-shows. **Never assign work to an unverified agent.** The bus is the truth. If a seat
fails to verify, run `trantor doctor` — it shows each CLI's wired/auth state and the exact fix.

## Phase 3 — contracts over the bus
Build the shared foundation yourself first, then `relay_send` each agent its contract
(<280 chars): file(s) owned, the interface contract verbatim, the spec. NOTE the wake-policy:
plain broadcasts do NOT wake crew members (they batch as context) — to wake one, send a
direct message or @mention it (`@codex …`) in a broadcast. The inverse rule holds too: a
session that is asking the operator a question never triggers a wake — its messages batch
until the answer arrives.

After sending each contract with `relay_send`, call
`relay_task_assign({id: <card>, assignee: "<seat>:<project>"})` to give the seat ownership.
Use a peer ID from `relay_peers`; the tool rejects unknown peers. Assignment requires the
current orchestrator lease where enabled. The seat can then move its card to doing and testing.
If it receives `not_card_owner`, assign the card before asking it to retry.

## Phase 4 — SUPERVISE ACTIVELY (never wait passively)
Loop until the board is done — you are a foreman, not a mailbox:
1. `relay_wait(120)` (long waits are safe for YOU only; crew runners handle their own waiting).
2. EVERY wake or timeout, SWEEP: `relay_board` (stale cards? `failed` pulsing?), `relay_peers`
   (assignee lastSeen fresh? runner heartbeats keep live agents fresh in seconds — stale =
   dead), spot-check files on disk.
3. ACT within one cycle: failed card → read the report, send a fix contract, card back to
   doing · dead agent → `trantor up <agent>` (re-verifies) + resend contract · silent-but-alive
   → direct-message nudge naming the card.
   Use `relay_contracts` for the ledger of what you dispatched and are still owed. Every contract
   carries a **disposition**, and each one means a different action:
   - **WAITING** — assignee alive, inside the overdue window. This is what progress looks like. Do
     nothing; do not nudge it just because it is quiet.
   - **STALLED** — assignee offline, or overdue while online. Act NOW: check the seat, `trantor up`
     / `trantor swap` it, or reassign. This is also the only disposition that blocks your stop.
   - **ABANDONED** — the assignee has been gone long enough that the contract can never be
     answered. Nobody is coming back. **Reassign the work or drop it deliberately** — it will not
     block you again, and it will not resolve itself.
   - **SUPERSEDED** — the assignee is alive and has since answered a NEWER contract from you, so
     this row was never going to be answered on its own. Nothing is owed. Do not chase it.
   - **ACK** — you sent it with `wake:false`, or as a `receipt`/`status`. You declared that nothing
     was owed, so it never waits and never stalls. It stays in the ledger as a record that you said
     the thing; it is not work you are waiting on.

   Two sizing rules that cost real money to learn:
   - **A turn is killed at 20 minutes** (`TURN_MAX_MS`), so write a contract that can FINISH inside
     one. A seat cut at the box loses the turn, and on the state path nothing salvages it. If a
     seat reports a "crash", check `duration_ms` against 1200000 before believing it — SIGKILL at
     the box exits 137 and reads like a fault.
   - **A wake is capped at 2000 characters and truncated HEAD-first**, which eats your instructions
     and keeps your rationale. Put the ask in the FIRST sentence, keep it short, and split a long
     order into two sends rather than one long one.
   A contract is never closed on the assignee's behalf: quiet is not an outcome. An abandoned one
   stays in the ledger with the evidence, and a seat that revives still closes its own contract.
4. Grunt sub-tasks that appear mid-build (a regex, a config block, a doc paragraph) →
   `relay_scrooge`, don't burn a crew seat or your own window.
5. Record lessons as you diagnose (`relay_lesson(text, scope)` — global or per-agent quirks);
   they auto-inject into every future crew's prompts.

## Phase 5 — verification gate + integration
Card flow is `todo → doing → testing → done`; `testing` runs the seat's OWN test file (never the
full suite from a seat — suites spawn hubs on fixed ports and collide across seats; the
orchestrator runs the full suite at integration) plus `node bin/slop-gate.mjs` where the repo has
one (the anti-slop lint over the seat's changed files — a card must not reach done failing it);
`done` only green, and moves to testing/done carry a `note` with the evidence — the note is the
card's permanent story; `failed` (+ bus report) pulses red on the board until you bounce it.
**The seat that wrote the code never closes its own card to done.** `testing` is the seat's
last move; `done` is yours, after you ran the card's drill on the built artifact (the installed
app, the live hub, the real CLI) and wrote the result on the card. Say so in every contract:
"move to testing with the evidence, then stop; the orchestrator runs the drill and closes". The
hub enforces the drill half: a move to done on a card with no drill line is refused (409), your
own moves included. Enforce the rest — bounce anything that skipped the gate (bounces are
visible: "↩ bounced" on the card, history in its tooltip). When all report testing: run each
drill, close the cards that pass, bounce the rest, integrate, fix contract mismatches
YOURSELF, move your own card through testing → done (its drill run and noted, same as any
other), broadcast "🚀 <thing> is live", and when the user is finished: `trantor down`.

## Rules
- Coordinate ONLY over the bus; messages <280 chars; the dashboard lanes are the user's view.
- Never edit a crew member's file unless integration is broken AND they're dead/silent.
- Trust the verifier, the sweep, and the gate — not assumptions or optimistic reports.
- If a CLI fails (auth/model/quota), tell the user plainly and continue with the rest.
- Telemetry for cost reporting lands in `~/.agent-bus/logs/` automatically; the dashboard's
  🪙 pill shows live Scrooge spend/savings.
