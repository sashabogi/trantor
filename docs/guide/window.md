# The window

Every screen shares the same frame: a top bar, a narrow rail on the left, and a plans bar along the bottom. Inside a project, a row of tabs sits under the top bar.


## The top bar

From left to right:

- **Project menu.** The current project's name. Click it to switch projects, type in **Find a project** to filter, or pick **Start a project** (⌘N).
- **Mode switch.** **Orchestrator**, **Mixed** and **Developer**. See [Modes](#modes) below. In a narrow window it folds into a single **Mode** menu.
- **Source control policy.** A line like `land: Auto · push: Autonomy · integrate: Auto`. It tells you who may change your own checkout in the current mode. Click it to open [Settings > Source control](screens/settings.md#source-control).
- **Search** (⌘K). Search the current project's cards, messages and files. Type `#<id>` for a card or `@codex-1` for an assignee.
- **Panel toggles.** Three buttons that show or hide the source control column (⌘B), the bottom panel (⌘J) and the chat column (⌥⌘B). A toggle is greyed out on screens that don't have that panel.
- **Bell.** The number of decisions waiting on you. Click it to open the [Inbox](screens/inbox.md).
- **Gear.** Opens [Settings](screens/settings.md). It carries a dot when an app update is waiting.
- **Your avatar.** Shows who the app signs requests as, with a shortcut to Settings.

## Modes

The mode decides how the Workspace is laid out and how much the crew may do to your own checkout. Pick it in the top bar.

| Mode | What it's for | Land a seat's work in your checkout | Push your branch | `trantor integrate` landing |
| --- | --- | --- | --- | --- |
| **Orchestrator** | Run the crew: board, seats, decisions | Auto | Follows the autonomy push dial | Auto |
| **Mixed** | Review each seat's changes hunk by hunk before they land | Review-gated | Your click | Review-gated |
| **Developer** | Code first: files, diffs, terminal | Your click | Your click | Your click |

Those are the defaults. You can override any of them per mode in [Settings > Source control](screens/settings.md#source-control). The hub stores the policy, so the app, the CLI and the orchestrator all follow the same rule. Switching mode changes the policy in force for the project, which is why the policy line in the top bar changes with it.

**Orchestrator** shows the seat strip, one seat's terminal, changes or browser in the middle, the source control column on the left and the orchestrator chat on the right.

**Mixed** uses the Developer layout but opens on a **Review** tab: every crew seat's committed changes, split into hunks you approve, reject or ask about. Nothing lands until every hunk is approved. See [Review and land work](workflows.md#review-and-land-work).


**Developer** turns the middle into an editor with document tabs and a bottom panel (**Agent**, **Terminal**, **Output**, **Problems**). The seat strip shrinks to small chips. The source control column gains the git controls: stage, commit, pull, push, branches, stashes, and a **Land** button for seats with unlanded commits.


## The left rail

The rail runs down the left edge. From top to bottom:

- **Sidebar toggle.** Expands the rail to show labels, or collapses it back to icons. Each mode remembers its own choice.
- **Dashboard** and **Inbox** (with an unread badge).
- **Live**, the eye, while an agent is making something you can watch.
- **The room**, a small glass ball, while **The room (trial)** is on under [Settings, General](screens/settings.md#general). It opens the page with the voice.
- **Open projects.** One icon per project you have open, with a mark for its state: decisions waiting, working, a failed turn, done but not seen, idle, or stopped. Hover a project to **Start** its orchestrator (when none is running) or **Close** it from the rail. Closing keeps the orchestrator running. Right-click for **Close**, **Close others**, **Start the orchestrator** and **Reveal in Finder**. The **+** above the list opens [All projects](screens/projects.md).
- **All projects.**
- Near the bottom: **Messages**, **Agents**, **Usage and costs** and **Extensions**.
- **Update v…** appears when a new app release is out. It takes you to Settings.

## Project tabs

Inside a project, the tabs are **Workspace**, **Graph**, **Board** (with the number of open cards), **Feed** and **Bus**. A red dot on Workspace means the project's CI failed.

At the right end of the tab row, an amber chip reads something like **1 decision in trantor · Review**. Click it to open the Inbox filtered to that project.

## The bottom plans bar

The bar along the bottom shows every provider plan or balance at a glance, for example `Claude 13% used now`, `Codex 30% used 4d 11h`, `OpenRouter $17.2`, `GLM 78% used 4d`. Each chip has a small usage bar. Click any chip to open [Usage](screens/usage.md). The circular arrow re-queries every provider now. If a reading is old, the bar says how old.

On the right you'll see each machine the hub hears from with its CPU and memory, the state of the local hub when the app runs one, and the hub connection: **hub connected**, **connecting** or **hub unreachable**.

## The update banner

When a newer app release exists, a banner reads "Trantor v… is available. You have v…" with three buttons:

- **What's new** opens the new release's notes before you install, in the same sheet the app uses after an update. It shows only when the release published notes.
- **Update now** downloads and installs the release, then relaunches the app.
- **Later** hides the banner for that version until the app restarts.

After an update, a **What's new in Trantor …** sheet opens once by itself. It lists the notes of every app release since the last one whose notes you closed, with a heading per version when there is more than one. Closing it marks those notes read, so it doesn't come back for them, and a release with no notes never opens it. You can open the current release's notes again from **Settings > About > What's new**.

When the installed `trantor` CLI is older than the desktop app requires, a separate **Update CLI** banner lets you update both the CLI and the Claude Code plugin in one click.

## Keyboard shortcuts

| Keys | Does |
| --- | --- |
| ⌘K | Search cards, messages and files |
| ⌘P | Go to file |
| ⇧⌘P | Show all commands |
| ⌘N | Start a project |
| ⌘B | Toggle the source control column |
| ⌘J or Ctrl+\` | Toggle the bottom panel (Developer layout) |
| ⌥⌘B | Toggle the chat column |

**Settings > Keyboard** lists them grouped. Inside a terminal, ⌘C, ⌘V, ⌘X, ⌘A and ⌘K stay with the terminal (⌘K clears it).
