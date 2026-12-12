# Install Trantor

Trantor has three parts: the `trantor` CLI (which runs the hub, the crew harness, and agent wiring), the desktop app (`Trantor.app`, where you watch and steer projects), and an optional iPhone/iPad companion app. The CLI, hub, and seat runner work on macOS and Linux; the desktop app ships for Apple silicon Macs.

## Prerequisites

| Requirement | Needed for | Notes |
| --- | --- | --- |
| **Node.js 18 or newer** | `trantor` CLI, runner, and hub | Installed on your Mac and any Linux machine hosting seats or a shared hub |
| **Git** | Crew worktrees | Seats commit on isolated `seat/<name>` branches |
| **Apple silicon Mac** | Desktop app | Optional on headless Linux seat hosts |
| **herdr** (recommended) | Orchestrator and seat panes | Terminal multiplexer that keeps sessions alive across window closes and reboots; onboarding can install it |
| **At least one signed-in agent CLI** | Orchestrator and crew seats | Claude Code is the usual orchestrator; Codex, Kimi Code, OpenCode (GLM, DeepSeek, OpenRouter, custom endpoints), DeepSeek Harness (`dsh`), and Qwen run as crew seats |

Trantor uses the provider logins and API keys you already have and does not require a Trantor cloud account.

## 1. Install the CLI

```bash
npm install -g trantor
trantor setup
```

`trantor setup` installs the local hub as an always-on service, initializes `~/.agent-bus/`, wires your installed agent CLIs to Trantor's relay MCP tools, and finishes with `trantor doctor`. Run `trantor doctor` again any time something looks off; `trantor doctor --fix` repairs what it can.

Then install the Trantor plugin for Claude Code so a Claude session can act as an orchestrator:

```bash
claude plugin marketplace add sashabogi/trantor
claude plugin install trantor
```

The plugin adds the `relay_*` tools, the `/trantor:*` skills (crew, handoff, prd-review, research, and sim), and the hooks that register a session, maintain presence, mirror work onto the board, and write handoffs before compaction.

### Using Kimi Code CLI as orchestrator

Kimi Code CLI can also orchestrate through Trantor's Kimi dialect bridge (`kimi/bridge.mjs`):

1. Add the `relay` MCP server to `~/.kimi-code/mcp.json` pointing `node` at `<path-to-trantor>/mcp.mjs` with `"RELAY_AGENT": "kimi-orch"` (do not hardcode `RELAY_URL`; per-project hub pins select the hub).
2. In the Kimi TUI, install the Trantor plugin (`/plugins install <path-to-trantor>`), run `/reload`, and start a new session. Re-run `/plugins install` after upgrading Trantor so managed plugin snapshots stay current.

### Store provider API keys

Provider API keys (such as `ZAI_API_KEY`, `DEEPSEEK_API_KEY`, or `OPENROUTER_API_KEY`) can be added with `trantor provider add` or in **Settings > Accounts and providers**. On macOS, migrate file-held keys in `~/.agent-bus/.env` into the OS keychain:

```bash
trantor secrets migrate
trantor secrets list
```

Declare your plans once so the Advisor routes work accurately between subscription quotas and metered APIs:

```bash
trantor profile set claude=max codex=plus zai=coding-plan kimi=coding-plan deepseek=api
```

## 2. Install the desktop app

Install from the CLI:

```bash
trantor app install
```

This downloads the newest release DMG and installs `Trantor.app` into `/Applications`. `trantor app status` compares your installed version with the latest release, and `trantor app update` installs a newer build and relaunches the app.

You can also download the DMG yourself from GitHub Releases (each desktop release is tagged `app-v<version>` with a file named `Trantor_<version>_aarch64.dmg`), open it, and drag **Trantor** into `/Applications`.

## 3. Set up herdr

`herdr` hosts orchestrator and seat panes so closing a window or restarting the desktop app does not kill your running crew. Install its login agent (and keep macOS Screen Recording permissions intact across `herdr` updates by re-signing ad-hoc builds under a fixed identifier):

```bash
trantor herdr install
trantor herdr status
```

`trantor doctor --fix` also checks and re-signs `herdr` when needed.

## 4. First launch

The first time the desktop app opens, an eight-step onboarding flow walks you through setup and explains how Trantor 2.0 works. Every step has **Back** and **Skip tour**, and finishing lands you directly on your project's Workspace.

1. **Welcome** — how one orchestrator runs a crew of agent CLIs in parallel with one board, one bus, one record, and shared cost tracking.
2. **Check your setup** — checks Node, the `trantor` CLI, and `herdr`, with plain reasons and install buttons for anything missing.
3. **Connect providers** — connect your existing subscriptions or metered API keys (you need at least one to build).
4. **How the crew works** — orchestrator vs. seats, cards and contracts, isolated worktrees, testing then done with evidence and drills, and the crew's working agreements.
5. **Machines, hub, and phone** — signing identity, local vs. shared hub, running seats on another machine, and optional phone pairing.
6. **Autonomy and git modes** — commit/push dials, handoff mode, overseer ladder, and Orchestrator, Mixed, and Developer modes.
7. **Tour** — Workspace, Board, Agents, Usage, Inbox, Extensions, Settings, handoffs, and updates.
8. **Start a project** — create a new repository, clone a URL, or adopt an existing folder, then open its Workspace.

Returning users upgrading to 2.0 are offered the tour steps once, and you can reopen the full flow anytime from **Settings > General > Show onboarding again**.

## 5. Connecting to a shared hub

Out of the box, the local hub listens on loopback (`http://127.0.0.1:4477`). If you run a shared remote hub (for example on a server reached over Tailscale or HTTPS), enroll your machine with an invite token when the hub requires authentication (`trantor invite` on an owner machine, then `trantor enroll <token>`) and point projects at it:

```bash
trantor hub set <project> <url>
trantor hub list
```

**Settings > Hub** shows each hub the app talks to, whether it is reachable, and which projects it serves. To run seats on additional computers, see [Add a machine](add-a-machine.md). For file locations and precedence, see [Configuration files](../reference/config-files.md).

## 6. Pair your phone

Pair the iPhone and iPad companion app from a QR code in **Settings > Phone** or with `trantor pair`. See [The phone companion](phone.md).

## 7. Updating

- **Desktop app** — checks automatically for new releases and shows an update banner plus an **Update** entry on the left rail when one is available. You can also check from **Settings > General > Updates** or run `trantor app update`. See [the update banner](window.md#the-update-banner).
- **CLI and Claude Code plugin** — when the desktop app expects a newer CLI than is installed, an **Update CLI** banner offers one-click update for both the CLI and the Claude Code plugin. You can also update manually with `npm install -g trantor`.
- **Agent CLIs** — **Settings > Agents and harnesses** lists Claude Code, Codex, opencode, and Kimi with their installed versions, verified ranges, and **Update** buttons so you can see when a CLI has moved ahead or fallen behind.

## Footprint and removal

All local Trantor state lives in `~/.agent-bus/` (`config.json`, `autonomy.json`, worktrees, logs, keys, and optional `.env`). To remove Trantor from a Mac:

```bash
claude plugin uninstall trantor
trantor herdr remove
trantor duty down
launchctl bootout gui/$(id -u)/com.trantor.hub
rm -f ~/Library/LaunchAgents/com.trantor.hub.plist
rm -rf ~/.agent-bus
```
