<div align="center">

```
████████╗██████╗  █████╗ ███╗   ██╗████████╗ ██████╗ ██████╗
╚══██╔══╝██╔══██╗██╔══██╗████╗  ██║╚══██╔══╝██╔═══██╗██╔══██╗
   ██║   ██████╔╝███████║██╔██╗ ██║   ██║   ██║   ██║██████╔╝
   ██║   ██╔══██╗██╔══██║██║╚██╗██║   ██║   ██║   ██║██╔══██╗
   ██║   ██║  ██║██║  ██║██║ ╚████║   ██║   ╚██████╔╝██║  ██║
   ╚═╝   ╚═╝  ╚═╝╚═╝  ╚═╝╚═╝  ╚═══╝   ╚═╝    ╚═════╝ ╚═╝  ╚═╝
```

### One window, CLI, and hub for running AI coding crews in parallel.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
![Node](https://img.shields.io/badge/node-%E2%89%A518-339933?logo=node.js&logoColor=white)
![Platform](https://img.shields.io/badge/desktop-macOS%20Apple%20Silicon-000000?logo=apple&logoColor=white)
![CLI & Hub](https://img.shields.io/badge/CLI%20%26%20hub-macOS%20%C2%B7%20Linux-2DD4BF)

</div>

---

Trantor coordinates a crew of AI coding agents — **Claude Code**, **Codex**, **GLM**, **DeepSeek**, **Kimi**, and any provider you connect through **OpenCode** — across one shared board, message bus, and cost ledger.

It has three parts:

- **The desktop app** (`Trantor.app`, macOS Apple silicon) — watch every seat's terminal, diff, and built-in project browser, steer your orchestrator in chat, review work hunk by hunk, run drills, and track plans and spend.
- **The `trantor` CLI** (macOS and Linux) — installs and wires your agent CLIs, starts and swaps crew seats in isolated git worktrees, manages machines and hubs, and runs the runner harness.
- **The hub** (local or shared remote) — keeps the project board, signed message bus, presence, verification gates, turn telemetry, and dispatcher state for the desktop app, CLI, remote seat machines, and iPhone/iPad companion app.

![The Workspace: seat strip, branches and seats, and a seat working its card](docs/images/workspace.png)

## Install and first run

### Prerequisites

| Requirement | Needed for | Notes |
| --- | --- | --- |
| **Node.js 18+** | CLI, runner, and hub | macOS or Linux |
| **Git** | Crew worktrees | Seats commit on isolated `seat/<name>` branches |
| **macOS (Apple silicon)** | Desktop app | Optional on Linux machines that only host remote seats or a shared hub |
| **herdr** (recommended) | Hosted panes and reboot recovery | Keeps orchestrator and seat terminals alive across window closes and reboots (install the executable from [herdr.dev](https://herdr.dev), then run `trantor herdr install` to install its login agent) |
| **At least one agent CLI** | Orchestrator and seats | Sign in with the accounts or API keys you already use — Claude Code, Codex, Kimi Code, OpenCode, DeepSeek Harness (`dsh`), Qwen, or Gemini through Google Antigravity (`agy`) |

### 1. Install the CLI and plugin

```bash
npm install -g trantor
trantor setup
```

`trantor setup` installs the local hub service, initializes `~/.agent-bus/`, wires installed agent CLIs to Trantor's relay MCP tools, and finishes with `trantor doctor`. `trantor doctor --setup` shows what Trantor needs from Claude Code and Codex and adds each thing on request; the desktop app has the same list under Settings, Your setup.

Give Claude Code the Trantor plugin so your Claude sessions can orchestrate crews:

```bash
claude plugin marketplace add sashabogi/trantor
claude plugin install trantor
```

*(Kimi Code CLI can also act as an orchestrator through Trantor's Kimi dialect bridge; see the [install guide](docs/guide/install.md).)*

### 2. Install the desktop app

```bash
trantor app install
```

This downloads the latest signed release DMG (`app-v*`) and installs `Trantor.app` into `/Applications`. You can also grab the DMG directly from GitHub Releases and drag it into `/Applications`.

Setup also installs the model-free macOS wake service, the economics engine and its five commands and weekly refresh, and global `@nanonets/graft`; each is named during setup. See the [installation inventory and removal instructions](docs/guide/install.md). `trantor uninstall` previews removal and asks before deleting; boards and keys stay unless you explicitly request `--purge-data`. Codex's global instructions apply only to projects with `.trantor/project.json`.

Claude's trust question starts on **No, exit**; explicitly select trust to continue after reviewing it.

### 3. First launch

When Trantor opens for the first time, the onboarding walkthrough guides you through setup and lands you directly in your project's Workspace:

1. **Welcome** — how the orchestrator, seats, board, bus, and cost ledger fit together.
2. **Check your setup** — verifies Node, the `trantor` CLI, and `herdr`, with one-click install where missing.
3. **Connect providers** — connects your existing subscriptions and metered API keys (you need at least one to build).
4. **How the crew works** — orchestrator vs. seats, cards, contracts, isolated worktrees, testing/done with drills, and the working agreements.
5. **Machines, hub, and phone** — signing identity, local vs. shared hub, remote seat machines, and optional phone pairing.
6. **Autonomy and git modes** — commit/push dials, handoff mode, overseer ladder, and Orchestrator, Mixed, and Developer modes.
7. **App tour** — Workspace, Board, Agents, Usage, Inbox, Extensions, Settings, handoffs, and updates.
8. **Start a project** — from a new idea, a folder on this Mac (in Git or not) or a Git address, with your own first message to the agent.

Run the walkthrough again anytime from **Settings > General > Show onboarding again**. See the full [install guide](docs/guide/install.md).

## Core concepts

- **Orchestrator** — the lead session for a project (typically Claude Code). It plans the work, creates cards, sends contracts, reviews diffs, runs drills, and lands approved commits.
- **Seats** — crew agents running under the Trantor runner. Each seat works one card at a time in its own git worktree on branch `seat/<name>` and stays idle at zero token cost between wakes.
- **Cards** — units of work on the project board with a difficulty, assignee, permanent note log, optional acceptance checklist, and a **drill** line.
- **Contracts** — direct messages over the bus assigning a card with its scope and a pinned `base: <sha>` commit.
- **Testing, Done, and Drills** — cards flow `todo → doing → testing → done` (plus `failed`, `blocked`, and `stale`). A seat moves a card to `testing` once its commit is made, every checklist item has evidence (or a dropped reason), and its focused tests pass — then stops. A **drill** describes what to check on the built artifact; the hub refuses `done` without a drill line.
- **Board** — the durable record of every project's cards, dependencies, checklists, narratives, and linked commits.
- **Bus** — the signed message channel connecting orchestrators, seats, the desktop app, the CLI, and the phone companion, carrying contracts, questions (`relay_ask`), verification gates, and permission proposals.

### Working agreements

- **One card, one branch.** Every seat works on `seat/<name>` in its own worktree, never on `main`.
- **The drill is the gate.** A card cannot reach `done` until its drill has run on the built artifact.
- **Red blocks merge.** Failing tests block landing.
- **Map the blast radius first.** Inspect callers before renaming, moving, or deleting shared code.
- **Seats never touch live surfaces.** Seats do not launch desktop apps, sign into providers, or run `trantor up`/`trantor down`.
- **Every turn ends with a commit.** Uncommitted work is saved as a WIP commit on the seat branch if a turn is cut or parked.

### Three workspace modes

Switch modes from the top bar to control both the layout and who may modify your checkout:

| Mode | Layout | Land seat work | Push your branch |
| --- | --- | --- | --- |
| **Orchestrator** | Seat strip, terminal/browser, source control, chat | Auto | Follows autonomy push dial |
| **Mixed** | Hunk-by-hunk **Review** tab across seat diffs | Review-gated | Your click |
| **Developer** | Code editor, bottom terminal/agent panel, full git controls | Your click | Your click |

Defaults can be overridden per mode in **Settings > Source control**. See [The window](docs/guide/window.md#modes).

## App tour

The Workspace (shown at the top of this page) brings every live seat, its terminal, uncommitted changes, the project's built-in browser, source control, and the orchestrator chat into one view. Four other screens cover the rest of day-to-day crew operations:

### Board

Track cards across **Lanes**, **List**, **Dependencies**, and **By seat** views, filter to **Needs you** or **Drill owed**, and open any card's drawer for its **Overview** (drill and acceptance checklist), **Code**, **Story**, and **Timeline**.

![The Board: cards from todo to done, with drills owed](docs/images/board.png)

### Agents

Inspect the live **Roster** across every connected machine, add, swap, or stop seats, adjust the per-project **Overseer** autonomy ladder (observe, warn, gate, auto), manage project links and permission grants, check **Harnesses and models**, and monitor the always-on duty seat.

![Agents: each seat, its card and harness, the machines, and the overseer](docs/images/agents.png)

### Usage and costs

Combine live subscription windows and prepaid balances, turn and wasted-turn telemetry, daily vendor charts, and Scrooge savings vs. all-frontier routing, with CSV export by agent, card, and project.

### Settings

Opens on **General** and searches every control across **You**, **Crew**, **Code and git**, and **System** — including **Seats**, **Sessions and handoffs**, **Privacy** (the private leak deny list), **Resource guardian**, **Agents and harnesses**, and **Source control**.

Additional screens include **Dashboard**, **Inbox**, **Graph**, **Feed**, **Bus**, **Messages**, **Extensions**, and **All projects**. Read the full [user guide](docs/guide/index.md).

![Settings > Seats: idle retirement, seats to keep, and a commit author per project](docs/images/settings.png)

## Crew seats and providers

Trantor mixes native agent CLIs with **OpenCode** as a universal adapter so you can run whatever subscriptions and API keys you already have:

| Seat | Harness | Auth / billing | Notes |
| --- | --- | --- | --- |
| **Codex** | Native `codex` CLI | ChatGPT plan or OpenAI API key | Runs Code Mode by default; non-relay MCP servers disabled on seats |
| **Claude** | Native `claude` CLI | Anthropic subscription | Usual orchestrator; also runs headless (`-p`) as a crew seat |
| **GLM** | `opencode` (`zai-coding-plan`) | `ZAI_API_KEY` / `GLM_API_KEY` | Quota coding plan; auto-parks with reset time when quota runs out |
| **DeepSeek** | `opencode` or native `dsh` | `DEEPSEEK_API_KEY` | Prepaid metered API; `dsh` starts a fresh session each turn |
| **Kimi** | Native `kimi` CLI | `kimi login` | Coding-plan quota (5-hour, weekly and monthly windows); also works as orchestrator |
| **BYOM (OpenRouter, Qwen, custom)** | `opencode` | Provider API key | Wire any OpenAI-compatible endpoint with `trantor provider add` |

Declare your real plans once so the Advisor (`trantor advise`, backed by the hub's planner) can weigh your subscriptions against your prepaid balances when it plans crew work. Small one-off tasks such as a summary or a quick extraction can go to Scrooge, Trantor's built-in router for cheap models (the `relay_scrooge` tool), which picks a model by capability and cost for that one call:

```bash
trantor profile set claude=max codex=plus zai=coding-plan kimi=coding-plan deepseek=api
trantor provider status
trantor models --all
```

Store provider API keys in your OS keychain with `trantor secrets migrate` and `trantor secrets set <NAME>` (with `~/.agent-bus/.env` as a fallback).

## The harness

Every crew seat runs inside Trantor's runner harness, which manages isolation, liveness, budgets, and recovery:

- **Runner loop** — runs one turn per wake, long-polls the hub at zero token cost while idle, resumes the card's session on follow-up wakes, scrubs secrets from logs, stamps commits with `Trantor-Seat`, and ships turn telemetry to the hub.
- **Worktrees** — creates `~/.agent-bus/worktrees/<project>/<seat>` on `seat/<seat>`, aligns to the contract's `base: <sha>` while safely parking unharvested commits on `harvest/<ref>`, and applies optional `.trantor/worktree.json` links, stubs, and preflight checks.
- **Time box and watchdog** — defaults to a 20-minute turn box (`TRANTOR_TURN_MAX_MS`) with automatic +10-minute extensions while active up to a 60-minute ceiling (`TRANTOR_TURN_CEILING_MS`), a 10-minute silent-turn watchdog (`TRANTOR_TURN_WATCHDOG_MS`), and one wrap-up follow-up turn when cut so finished work commits cleanly.
- **Per-card token budget and context cap** — defaults to 1,000,000 tokens since the last commit (`TRANTOR_CARD_TOKEN_BUDGET`); committing resets the counter, crossing it holds the card until moved. Native seats past the per-step context cap (`TRANTOR_CARD_CONTEXT_CAP`, default 120,000) hand off cleanly to a fresh session via a card note.
- **Quota holds and retirement** — exhausted quotas, auth failures, and Linux OOM kills park the seat with evidence (`trantor seat-why <agent>`) instead of looping retries; quota parks with a reset time resume automatically when the window lifts. Idle seats with no open cards retire automatically after 2 hours (`seatRetirement.idleHours`).
- **Per-seat environment files** — drop overrides into `~/.agent-bus/seat-env/<seat>.env` to test a different CLI binary, data home, timeout, or experimental flag on one seat without touching the rest of the crew.
- **Machine protection** — a machine-wide heavy-gate semaphore (`heavyGateSlots`), shared per-project build cache (`~/.agent-bus/cache/<project>/`), Linux systemd cgroup v2 per-seat memory limits (8 GiB default), and the background resource guardian (`resourceGuardian.dryRun`).

Read the full [Harness and seats guide](docs/guide/harness.md).

## Code mode

Code mode lets a model write and execute short scripts against tools in one turn instead of making serial tool calls one round trip at a time. Core Trantor relay tools return structured data alongside text so scripts can chain them without parsing prose.

- **Codex** seats run code mode **by default**, driven by OpenAI model metadata.
- **Claude Code**'s code mode (`CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1`) is experimental and **interactive-only**. Trantor enables it per project for the interactive Claude orchestrator via `codeModeProjects` in `~/.agent-bus/config.json` (or **Settings > Agents and harnesses**). Headless Claude crew seats (`claude -p`) cannot run it.
- **opencode 1.19.6** offers code mode behind `OPENCODE_EXPERIMENTAL_CODE_MODE` and wraps **MCP tools only** (not built-in file or shell tools). Individual seats can opt in via `~/.agent-bus/seat-env/<seat>.env`.
- **2026-12-11 trial result** — a side-by-side trial on GLM seats found that upgrading to the newer opencode build, **not** enabling code mode, was what made GLM seats faster.

Read the full [Code mode guide](docs/guide/code-mode.md).

## Handoffs

Long orchestrator sessions hand off cleanly before context degrades:

- At 90% of the context window (`contextWarnFrac`, aware of Claude Code's auto-compact settings), the session writes a handoff summary and opens a fresh successor session that recaps where work left off.
- Trigger a handoff manually from the Workspace **Hand off** button, `/trantor:handoff`, or `trantor handoff`. Control automatic vs. ask-first behavior with **Handoff mode** (`baton`) in **Settings > Autonomy and permissions**.
- Full handoff records stay intact on disk, section-aware injection keeps open threads and standing operator facts across handoffs, and optional per-project live checks in `~/.agent-bus/handoff-probes/<project>.json` refresh real facts on takeover.

## Phone companion

The iPhone and iPad companion app (distributed via TestFlight) pairs from a single-use, 10-minute QR code in **Settings > Phone** or `trantor pair`. Paired phones receive the `approver` role across projects and keep their signing key in the iOS Keychain.

Four tabs keep you in control away from your desk:

- **Now** — pending decisions (file holds, verify gates, permission proposals, questions) with Face ID approval, plus live session permission prompts and MCP questions.
- **Projects** — mirrored orchestrator **Chat** (with photo attachments), **Board**, **Crew** controls, starting new projects, and adding cards.
- **Fleet** — **Seats**, **Machines**, and **Usage** across your crew.
- **Activity** — **Events** (live feed) and **Messages** (bus threads).

**Now**, **Board**, **Fleet**, and **Activity** talk directly to the hub; **Chat** and **Crew** relay through the desktop app (or an opt-in `trantor relay` service). See [The phone companion](docs/guide/phone.md).

## Machines and hubs

- **Local or shared hub** — `trantor setup` starts a local hub on `http://127.0.0.1:4477`. For multi-machine work or always-on phone access, run a shared hub (PostgreSQL-backed, signed Ed25519 requests, invite/enroll via `trantor invite` and `trantor enroll`) and pin projects to it with `trantor hub set <project> <url>`. Move an existing project between hubs cleanly with `trantor adopt <project>`.
- **Multi-machine crews** — add laptops, desktops, or Linux servers over Tailscale and SSH in **Settings > Machines** or with `trantor machine add`. Start remote seats with `trantor up <agent> --machine <id>`; Trantor verifies SSH, Node, CLI, and `herdr`, installs missing worktree dependencies, syncs your private leak deny list over SSH (never through the hub), and displays live machine CPU and memory heartbeats in the bottom bar and Agents screen.

See [Add a machine](docs/guide/add-a-machine.md).

## Updates and releases

- **Desktop app** — ships as signed GitHub release DMGs (`app-v*`). The app checks automatically, shows an update banner with **What's new** and **Update now**, and can be checked from **Settings > General > Updates** or managed from the CLI with `trantor app status` and `trantor app update`.
- **CLI and plugin** — update with `npm install -g trantor` or click the desktop app's **Update CLI** banner when a release expects a newer CLI (it updates the CLI and Claude Code plugin together). Background services such as the resource guardian restart themselves onto new versions, and active runners preserve their state across restarts.
- **Agent CLIs** — **Settings > Agents and harnesses** compares installed Claude Code, Codex, opencode, and Kimi versions against Trantor's verified ranges and provides one-click updates.

## Documentation and CLI

- **User guide:** [Overview](docs/guide/index.md) · [Install](docs/guide/install.md) · [The window & modes](docs/guide/window.md) · [Workflows](docs/guide/workflows.md) · [Harness & seats](docs/guide/harness.md) · [Code mode](docs/guide/code-mode.md) · [Settings](docs/guide/screens/settings.md) · [Phone companion](docs/guide/phone.md) · [Add a machine](docs/guide/add-a-machine.md)
- **Reference:** [CLI reference](docs/reference/cli.md) · [Architecture](docs/reference/index.md) · [Configuration files](docs/reference/config-files.md) · [Resource guardian](docs/reference/resource-guardian.md) · [Seat memory limits on Linux](docs/reference/seat-memory.md)

Common CLI commands (see the [CLI reference](docs/reference/cli.md) for every command and flag):

```text
Setup & health:   trantor setup | doctor | connect | herdr | app | config | secrets | keys
Providers & plan: trantor profile | provider | models | balances | capacity | fitness | advise | dispatch
Projects & crew:  trantor new | open | up | swap | down | seats | seat-why | seat-record | integrate | review | harvest | sync
Handoff & fleet:  trantor handoff | takeover | restore | retire | duty | patrol | disk | machine | hub | adopt | pair | relay
Governance & QA:  trantor autonomy | carry | policy | proposals | gate | gates | memory | canary | sim | telemetry | extensions
```

## Honest limits

- **No mid-turn seat interruption.** You cannot inject a message into a running crew seat turn; messages queue until the current turn finishes (idle seats wake immediately, and the interactive orchestrator in Workspace can be interrupted with **Stop** or `Esc`).
- **Desktop app platform.** `Trantor.app` ships for Apple silicon Macs (`aarch64` DMG). The CLI, hub, crew runner, and remote seats run on both macOS and Linux.
- **Provider sign-ins stay with each CLI.** Trantor checks login state, quotas, and balances, and shows what to fix, but each provider CLI owns its own sign-in and billing.
- **Phone chat and crew controls need a Mac relay.** **Now** decisions, **Board**, **Fleet**, and **Activity** talk straight to the hub, while mirrored **Chat**, live session prompts, and **Crew** controls require the desktop app (or opt-in `trantor relay`) to be online.
- **Remote seat diffs.** Live terminals and landed commits work across machines, while uncommitted diffs in the Workspace **Changes** tab are local-machine only.
- **Claude Code Mode.** Remains experimental and interactive-only; headless Claude crew seats do not run it.

## License

[MIT](./LICENSE) © 2026 Sasha Bogojevic

Trantor finds a project’s app icon or logo automatically and shares its small picture with project members across devices. To name your own, put `.trantor/logo.png` (or `.svg`) in the project, or use **Settings → Project logos → Choose picture**.
