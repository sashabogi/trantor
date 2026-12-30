# Settings

Open Settings from the gear icon in the top bar. Settings opens on **General** by default. The left column groups pages under **You**, **Crew**, **Code and git**, and **System**. **Search every setting** at the top filters groups, pages, and individual rows.

Machine-level settings are stored in `~/.agent-bus/config.json` through the schema-validated `trantor config` CLI (`trantor config get|set|unset|list|deny|probes`), which refuses unknown keys and writes atomically. Autonomy dials live in `~/.agent-bus/autonomy.json` via `trantor autonomy`.

## You

### General

Default Settings page. Controls app behavior on this machine:

- **Vitality**: **Calm** keeps state indicators still; **Standard** uses low-frequency ticks on a shared timer; **Lively** enables smooth animations. System Reduce Motion keeps animations off for every vitality setting.
- **Density**: **Compact**, **Standard**, or **Comfortable** control spacing.
- **Projects folder**: where new projects are created and where Trantor looks for checkouts, along with its source (`TRANTOR_DEV_ROOT`, `projectsRoot` in `~/.agent-bus/config.json`, or default `~/development`). **Choose…** picks another folder and **Reset to default** clears the saved setting.
- **Open code in**: app used to open local checkouts (**System default**, **VS Code**, **Cursor**, **Zed**, or **Reveal in Finder**).
- **Updates**: the single home for desktop app updates, showing the installed and latest release with **Check now** or **Update to v…**. Also controls CLI release checks at session start:
  - **Check for CLI updates** (`updateCheck`, default On; cached for `updateCheckTtlHours`, default 6 hours).
  - **Notify on CLI updates** (`updateDesktopNotify`, default Off) — show native notifications when a newer CLI release is available.
- **The room (trial)**: a page with a voice, off by default. When it is on, **Open the room** stands beside the switch, and a small glass ball named **The room** stands in the left rail. Both open it, and so does **Open the room** in the command search.
- **Onboarding**: **Show onboarding again** reopens the Trantor 2.0 onboarding walkthrough.

### Notifications

Notifications are native and deliberately narrow:

- **Notify me when something needs a human**: direct messages to you, verification gates opening, and crew seats going offline. Broadcasts, card moves, and presence never interrupt you.
- **Only when Trantor is in the background**: skip notifications while the window is open and focused.

### Keyboard

Every shortcut, grouped into **Go to**, **Search**, **View**, and **Commands**. See [Keyboard shortcuts](../window.md#keyboard-shortcuts).

### Accounts and providers

Provider logins, API keys, and live connection state. Key storage depends on the provider and machine (OS Keychain, a file, or no saved key). All providers are optional: Trantor works with whichever logins and keys you already have.

- **System logins** (**Claude**, **Codex**, **Kimi Code**, **Qwen**, **Antigravity (agy)**): show connection state and plan usage, with **Add Account**, **Refresh**, and **Remove login** where supported. For Claude and Codex, **Add Account** opens the sign-in in a window over the page. A plan that isn't signed in says so and has **Sign in** beside **Refresh**.
- **API-key providers** (**Z.ai (GLM)**, **DeepSeek**, **OpenRouter**, **Moonshot**, **DeepSeek Harness**): **Verify and save** tests a key live before storing it and displays balance or quota status.
- **Low-balance and quota alerts**:
  - **Low balance thresholds** per currency (`lowBalance.USD` default `5`, `lowBalance.CNY` default `35`, `lowBalance.EUR` default `5`, plus any three-letter currency code via `lowBalance.<currency>`).
  - **Low quota warning** (`lowQuotaPct`, default `15`%) — warns when a provider's remaining quota window drops below this share.
  - **Publish usage** (`publishUsage`, default On) — publish this machine's provider usage snapshots to its hubs.

### Phone

The companion app enrolls from a single-use QR invite valid for ten minutes with the **approver** role across projects.

- **Pair a phone** displays the QR code.
- **Relay chat to my phone** shares hosted session chats with the phone and accepts messages and prompt answers while the desktop app is open.

See [The phone companion](../phone.md).

## Crew

### Agents and harnesses

- **Installed agents**: each detected agent CLI, enabled/disabled toggles, the default agent (**Auto** or a specific agent), and the launch command for each seat. Matches [Agents > Harnesses and models](agents.md#harnesses-and-models).
- **Code mode**: per-project toggle for `codeModeProjects` in `~/.agent-bus/config.json`, which launches the project's interactive Claude orchestrator in experimental Code Mode. Codex seats always run code mode via OpenAI model metadata, opencode seats can opt in per seat via `~/.agent-bus/seat-env/<seat>.env`, and headless Claude crew seats cannot run it. See [Code mode](../code-mode.md).
- **Agent CLIs**: compares installed Claude Code, Codex, opencode, and Kimi versions on this machine against Trantor's minimum and verified ranges, offers **Update** buttons, and lists live sessions still running an older binary.

### Autonomy and permissions

Choose what runs without asking. **Showing** switches between **Me, all projects** (your defaults) and **This project** (overrides for the pinned project).

- **Agent permissions** *(when scoped to a project)*: controls whether the project's **orchestrator Claude session** uses **Ask before acting** (`prompt`) or **Act without asking** (`bypass`). If the orchestrator is already running, a **Restart it now** button hands off cleanly so the new setting takes effect.
- **Autonomy dials** (stored in `~/.agent-bus/autonomy.json` through `trantor autonomy`):

| Dial | What it does | Default |
| --- | --- | --- |
| **Commit landed work** (`commit`) | Each seat's finished work is committed as that seat. | On |
| **Push after verifying** (`push`) | Integrated work pushes to the remote once tests pass (requires Commit). | On |
| **Handoff mode** (`baton`) | **Ask** before handing off at the context limit, or **Automatic** at the end of the turn. | Ask |
| **Agents started directly** (`directAgents`) | Your orchestrator starting a coding agent outside Trantor, as with `codex exec` or `claude -p`, also through a script. The same dial covers a seat or your orchestrator opening any coding agent, interactive too, in a terminal window of its own (`osascript`, `open` with a `.command` file, `tmux`, `screen`). **block** refuses it and says how to do it inside Trantor, **warn** lets it run with that text, **allow** says nothing. Set it with `trantor autonomy set directAgents warn`. | block |

- **Your session** *(under Me, all projects)*: default permission mode (**Ask me** or **Skip prompts**) for your orchestrator Claude session.
- **Reset to defaults** restores the dials for the current scope. Each row shows where its effective value comes from.
- **Overseer level**: sets the hub-shared overseer ladder globally or per project (**1 observe**, **2 warn**, **3 gate**, **4 auto**). Also adjustable on [Agents](agents.md#the-right-column).

*(Push and landing rules per mode live in [Source control](#source-control). The crew's working agreements live in onboarding and the README.)*

### Seats

Per-machine seat lifecycle, git attribution, and active runner limits:

- **Idle seat retirement**: **Idle hours** (`seatRetirement.idleHours`, default `2`; `0` disables idle retirement) and per-project **Keep seats** (`seatRetirement.keep.<project>`) naming seats never retired automatically.
- **Seat commit author**: per-project git author override (`projects.<project>.commitAuthor.name` and `email`) for repositories or deploy hooks that require a specific commit author. The `Trantor-Seat` trailer is always preserved.
- **Per-seat environment files**: read-only list of `~/.agent-bus/seat-env/*.env` files by name (file contents are never shown in Settings).
- **Card token budget and turn limits**: read-only view of the active runner limits, their defaults, and the environment variable names that control them (`TRANTOR_CARD_TOKEN_BUDGET`, `TRANTOR_CARD_CONTEXT_CAP`, `TRANTOR_CARD_CAP_MIN_STEPS`, `TRANTOR_CARD_CAP_MAX_HANDOFFS`, `TRANTOR_TURN_MAX_MS`, `TRANTOR_TURN_CEILING_MS`, and `TRANTOR_TURN_WATCHDOG_MS`).

See [Harness and seats](../harness.md).

### Sessions and handoffs

Controls reboot restore, idle pane cleanup, and handoff succession:

- **Restore after reboot**: `resumeOnRestore` (projects whose interrupted orchestrators may resume automatically after a reboot) and `frozenProjects` (projects excluded from automatic restore).
- **Idle pane retirement**: `paneRetireHours` (default `24` hours; automatic retirement requires an explicit positive value).
- **Context window and warning**: `contextWindow` (`auto` / `0` reads model and Claude Code settings, or set an explicit token count) and `contextWarnFrac` (default `0.9`, max `0.9`) — the context fraction at which Trantor warns or triggers handoff.
- **Automatic handoff prompt**: `autoHandoffPrompt` (default Off) and `handoffPromptTimeout` (default `25` seconds).
- **Baton lifecycle**: `batonSpawn` (default On — allow handoff to open a successor session), `batonClose` (default On — close the predecessor after a successful handoff), and `autoCloseOriginal` (default Off — allow automatic handoff to close the original window).
- **Operator names**: `operatorNames` — names recognized as operator actions in carried session state.
- **Handoff probes**: read-only list of per-project live checks configured in `~/.agent-bus/handoff-probes/<project>.json` with the file path (`trantor config probes <project>`).

## Code and git

### Source control

Who may land and push in each workspace mode. There is one block per mode (**Orchestrator**, **Mixed**, **Developer**), each with three rows:

- **Land a seat's work in your checkout**: merge, commit, checkout, reset, pull, stash, or push of your branch by anyone other than you (**Auto**, **Review-gated**, or **Your click**).
- **Push the operator's branch**: **Autonomy** (follows the Push dial) or **Your click**.
- **`trantor integrate`'s landing step**: **Auto**, **Review-gated**, or **Your click**, independent of the Land row.

Each row starts on **Default**, shows its effective value and hub revision, and saves overrides to the hub so the app, CLI, and orchestrator share the same policy. See [Modes](../window.md#modes).

### Graph

Each project has its own setting:

- **Who names the parts**: the plan whose agent reads the files and writes what each part of the [map](graph.md) does. Without one, parts keep their folder and file names. **Make the map** sets it to the plan you pick there.

### Extensions and tools

Opens the [Extensions](extensions.md) screen.

## System

### Machines

- Add a computer from your Tailscale network, name it, verify its SSH connection and installed tools (`node`, `trantor`, `herdr`), or remove its saved route. See [Add a machine](../add-a-machine.md).
- Each machine shows its load, memory used of total and seats online. **Leftovers** are programs an agent started that kept running after it ended: how many, how much memory they use, which ones, and how many were stopped in the last day. It says **not watched** when the [resource guardian](#resource-guardian) doesn't run there or its state isn't known. A machine that stopped reporting says for how long and keeps its last numbers.
- **New agents start on** (`seatMachine`): the machine where agents start when you don't name one, this one or a computer you added. The row below it sets a different machine for one project (`projects.<project>.seatMachine`); **Same as every project** removes that choice. A seat that can't start there starts on this machine and says why. The CLI reads the same settings: `trantor config set seatMachine <id>`, where `here` means this computer.
- **This machine**: displays `machineLabel` (read-only local machine ID; runners use the hostname when unset) and a toggle for **Health heartbeat** (`healthHeartbeat`, default On — runners publish CPU and memory to the hub every 30 seconds).

### Hub

Lists every hub the app talks to with its address, live reachability, whether it runs on this machine or remotely, and which projects it serves. Connect a project to a remote hub with `trantor hub set <project> <url>`.

### Identity and keys

Shows the identity the app signs requests as. When stored in macOS Keychain, `~/.agent-bus/keys` holds only a public stub if present; file-held keys are also supported. The webview never sees the private key. Set `RELAY_OWNER_IDENTITY` to change the signing identity, and use `trantor keys status` or `trantor keys migrate` to manage key storage.

### Privacy

Manages your local **leak deny list** (`~/.agent-bus/leak-deny.txt`) via `trantor config deny`:

- Displays the entry count and masked entries (first character and length) with a reveal toggle.
- Add or remove plain words or `/regex/flags` entries that `bin/leak-guard.mjs` must refuse before any commit.
- The deny list is copied over SSH to remote machines when you start a seat (`trantor up --machine`), and is never sent to the hub.

### Resource guardian

Configures the background watcher that stops runaway worker processes started by agent sessions:

- **Editable settings**:
  - **Dry run** (`resourceGuardian.dryRun`, default On) — logs what it would stop without signalling processes.
  - **Tree memory cap** (`resourceGuardian.treeBytes`, default 8 GiB) — maximum RSS for one owned worker tree.
  - **Keep list** (`resourceGuardian.keep`) — extra executable basenames the guardian must never stop (in addition to built-in protections for agent sessions, ancestors, `colima`, `docker`, and `postgres`).
- **Thresholds** *(read-only)*: displays the remaining guardian parameters (`sampleMs`, `orphanMs`, `orphanBytes`, `swapGrowthBytes`, `swapWindowMs`, `pressureMs`, `pressureMinBytes`, `stopIntervalMs`, `psiSomeAvg10`, `graceMs`, `idleOrphanMs`, `idleWindowMs`, and `idleCpuMs`).

See the [resource guardian reference](../../reference/resource-guardian.md).

### About

Shows the installed Trantor Desktop version and **What's new**, which opens the current release's notes.

Gemini uses Google's Antigravity CLI. In **Accounts and providers**, its row offers **Install** (with Google's installer address shown first), **Sign in** in a terminal pane, **View usage**, and **Remove login**. See [Gemini seats](../../reference/gemini-agy.md) for the command flow and fields awaiting live verification.
