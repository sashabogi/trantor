---
name: crew
description: Run a multi-agent build with Trantor. Get an Advisor recommendation (solo, scrooge, crew or hybrid), start helper AI CLIs (Codex, GLM, Kimi, DeepSeek) as seats, give them contracts over the bus, track the board, verify and integrate. Use when the user wants several AI agents building together, says "fire up the crew/agents" or "build it with trantor / with the crew", or asks to coordinate other coding CLIs.
---

# Trantor crew

Goal: the user's thing, built by several agents and proven on the real artifact. You design, contract,
supervise, verify and integrate; seats build, so your context lasts for the whole job.

- **Scrooge** (`relay_scrooge`): small, stateless, and the result fits inline.
- **Crew seat**: large, stateful, parallel or long. A runner keeps it alive and wakes it on messages.

You are finished when every card is `done` on evidence you produced yourself, the work is integrated,
and the crew is down if the user is finished with it.

## 1. Advise, then ask
Cut the work into packages, tag each `easy|medium|hard`, mark your own with `owner:"self"`, and call
`relay_advise(task, packages, horizon)`. In your text reply (not in a question dialog) paste
`routing_table_md`, the `why` bullets, `crew.why` and the money total with the quota pools, then ask
go, adjust or hold. The user is choosing what to spend, so a bare go/no-go is not enough. If the plan
profile is unset, say so and suggest `trantor profile set`.

If the user wants a plan first: PRD.md and TDD.md. The TDD gives each agent its own files and fixes the
interfaces between them, because cross-agent bugs come from contract drift.

## 2. Board
- No project yet: `trantor new <name> --brief <file> --permissions ask` (`bypass` only if the operator
  said so). It starts no session.
- `relay_project_brief("<what, why, goal>")`, then one card per package from the advisor's `card_args`,
  used exactly: `relay_task_add(title, assignee, difficulty, model, drill)`.
- **Every card names its drill**: what a person does on the built artifact and what they must see ("open
  Settings, toggle X, the badge turns green"), not a test command. A card without a drill line is not ready to be worked:
  `/task/update` answers 409 unless the card carries a `drill`, a checklist item or a note starting
  with `Drill:`.
- Show the user the board with `trantor ui` (missing app: `trantor app install`). Never open the hub URL
  in a browser: it can't sign requests, so the board looks empty.

## 3. Start seats
Work only in the project you are in: confirm it from the badge and cwd before any `relay_send`,
`relay_task_add` or `trantor up`. If the work belongs to another project, name it and ask the operator
once. Only the operator's `trantor policy link <a> <b> --reason "<why>"` opens that door; never route
around a refusal.

Every coding agent runs as a seat started here, never with `codex exec`, `claude -p` or the like yourself.

1. `relay_peers` first. A live seat needs a contract, not a restart: `trantor up` over it kills its context.
2. `trantor capacity` and `trantor balances`. Spend flat subscriptions first, metered API last. Don't
   start a provider at 0%: it stalls quietly instead of failing.
3. Start all seats in one call, using each card's `launch` spec verbatim:
   `trantor up <launch> <launch> --task <kind> --difficulty <diff>`. Seats start on the default machine
   (`seatMachine`), or here with the reason; `--machine <id>` or `--machine here` decides it yourself.
4. Read the output. Never assign work to a seat it did not verify; `trantor doctor` names the fix.

| seat | launch spec | notes |
|---|---|---|
| Codex | `codex` | |
| Kimi | `kimi` | weekly plan window; a good backup |
| GLM | `glm:zai-coding-plan` | cheap and strong, short window; reads contracts literally |
| DeepSeek | `deepseek:deepseek` | metered; note the balance on the card before and after |
| OpenRouter | `openrouter` | one key, many vendors |
| DeepSeek Harness | `dsh` | metered; fresh session each turn, so contracts must stand alone |

`agent:provider` picks the best live model and `agent:provider/model` pins one. Never type a model id
from memory: `trantor models <provider>` lists them. The user can add any opencode provider
(`trantor provider add`), so a `launch` you don't recognize is fine. `gemini` runs on
the user's Google plan through `agy` (signed in with `agy login` on that machine); without `agy` it needs a
paid GEMINI_API_KEY. A remote seat's worktree needs
`node_modules` before its first contract (`pnpm install --frozen-lockfile` there).

## 4. Contracts
Build the shared foundation first. Put the detail on the card: files owned, the interface word for word,
checks, drill. Then assign it with `relay_task_assign({id, assignee: "<seat>:<project>"})` (a seat can't
move a card it doesn't own: `not_card_owner`) and `relay_send` a short contract that opens with the ask
and says "move to testing with the evidence, then stop; the orchestrator runs the drill and closes".

- A direct message or an @mention wakes a seat. A plain broadcast doesn't, and neither does a session that
  is waiting on the operator.
- Size it for one turn: the box is 20 minutes by default. Past 2,000 characters the middle of a message is cut.

## 5. Supervise
Until the board is done, loop on `relay_wait(120)`. On every wake or timeout check `relay_board`,
`relay_peers` and `relay_contracts`, and act in the same cycle:

- **WAITING**: progress. Leave it alone.
- **STALLED**: offline or overdue. `trantor up` or `trantor swap` the seat, or reassign.
- **ABANDONED**: nobody is coming back. Reassign it or drop it on purpose.
- **SUPERSEDED**, **ACK**: nothing is owed.
- A failed card: read the report, send a fix contract, move it back to doing.
- A turn that "crashed" at about 1,200,000 ms hit the box; make the contract smaller.
- A CLI that fails on auth, model or quota: tell the user plainly and go on with the rest.

Never edit a live seat's file. Record what you learn with `relay_lesson(text, scope)`; later crews get it.

## 6. Verify and integrate
Cards go `todo → doing → testing → done`; `failed` shows red until you bounce it. Seats run only their own
tests, plus `node bin/slop-gate.mjs` where the repo has one, because full suites collide across seats. The
full suite is yours, at integration, with a worker limit and a timeout.

Test suites, builds and headless browsers that don't need this machine go through
`trantor run [--get <path>] -- <command>`: your present files, uncommitted ones included, run on the default
machine, or here with the reason, and `--get` brings results such as a report or a screenshot back.

A job that needs a fast graphics card can run on a rented one: `trantor rent run --project <p> --card <n> --gpu "RTX 5090"
--max 30m [--send <path>] [--get <path>] -- <command>`. It needs money at the service (`trantor rent providers` shows
balance and prices of all) and the project's daily limit (`trantor rent list` shows it). Never
send a real person's face or other private data there.

**The seat that wrote the code never closes its own card to done.** `testing` is the seat's
last move; `done` is yours, after you ran the card's drill on the built artifact (the installed app, the
live hub, the real CLI) from the seat's commit and wrote the result on the card. The hub refuses a drill-less done, your
own moves included. Bounce anything without evidence.

When all cards are in testing: run each drill, close what passes, bounce the rest, merge, fix contract
mismatches yourself, and take your own card through the same gate. Tell the crew it is live, then run
`trantor down` when the user is finished.
