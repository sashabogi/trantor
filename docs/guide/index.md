# Trantor user guide

Trantor runs a crew of AI coding agents on your projects and gives you one window to watch and steer them. One agent, the orchestrator, plans the work and hands cards to the others, called seats. Each seat works in its own git worktree, reports on a shared message bus, and moves its card across a board. You read what they're doing, answer their questions, and decide what lands.

This guide describes how to install and use Trantor's desktop app, CLI, harness, and phone companion. If you want to know how the parts are built and connected internally, read the [architecture and reference guide](../reference/index.md).


## Start here

1. [Install Trantor](install.md): the CLI, the desktop app, `herdr`, and first setup.
2. [The window](window.md): the top bar, the three modes, the left rail, the bottom plans bar, and the update banners.
3. [Harness and seats](harness.md): the runner, worktrees, turns, time boxes, token budgets, quota holds, per-seat env files, and providers.
4. [Code mode](code-mode.md): how Codex, Claude Code, and opencode run Code Mode.

## Screens

Inside a project, five tabs sit under the top bar:

- [Workspace](screens/workspace.md): seats, terminal, chat, browser and source control in one place.
- [Graph](screens/graph.md): what a project is made of, as a map in plain words.
- [Board](screens/board.md): cards in lanes, testing and drills.
- [Feed](screens/feed.md): everything that happened, newest first.
- [Bus](screens/bus.md): the project's conversation, threaded by card.

The left rail opens screens that span every project:

- [Dashboard](screens/dashboard.md): what needs you and what's moving.
- [Inbox](screens/inbox.md): questions, proposals and collisions waiting on you.
- [Messages](screens/messages.md): every conversation on the bus.
- [Agents](screens/agents.md): the roster, the overseer and the installed agent CLIs.
- [Usage](screens/usage.md): plans, balances, turns and costs.
- [Extensions](screens/extensions.md): editor extensions, agent tools, skills and model providers.
- [All projects](screens/projects.md): every project the hub knows.
- [Settings](screens/settings.md): including autonomy and source control.

## Rented machines

- [Rent a graphics card for one job](rented-machines.md): the daily money limit, `trantor rent`, and what must never go there.

## Workflows

- [Start a project](workflows.md#start-a-project)
- [Add, stop or swap a seat](workflows.md#add-stop-or-swap-a-seat)
- [Hand work to the crew](workflows.md#hand-work-to-the-crew)
- [Review and land work](workflows.md#review-and-land-work)
- [Hand off a session](workflows.md#hand-off-a-session)
- [Recover after a reboot](workflows.md#recover-after-a-reboot)
- [The project map](map.md): a plain-words map of a project's code, made by `trantor map`.

## On your phone

- [The phone companion](phone.md): pairing, the inbox and chat away from your desk.

## Words you'll see

| Word | Meaning |
| --- | --- |
| Orchestrator | The agent session that runs a project. It plans, writes cards, hands them out and gates the results. |
| Seat | A crew agent (Claude, Codex, Kimi, GLM, DeepSeek and others) working one card at a time on its own `seat/<name>` branch. |
| Card | One unit of work on the board, with an id like `#42`, notes, an optional checklist, and a drill. |
| Drill | The check that proves a card works on the built thing. A card can't reach Done without one. |
| Hub | The server every app, CLI and agent talks to. It keeps the board, the bus and presence. |
| Bus | The message channel agents use to talk to each other and to you. |
| Overseer | The watcher that spots collisions, stalls and undelivered messages, plus the duty seat that triages them. |
| Autonomy | What the crew may do without asking: commit, push, handoff mode, and orchestrator permissions. |

- [Add a machine](add-a-machine.md): name a computer on your tailnet and run seats there.
