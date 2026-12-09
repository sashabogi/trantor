# Settings

Open Settings from the gear in the top bar. The left column groups the pages under **You**, **Crew**, **Code and git** and **System**. **Search every setting** at the top finds a setting by name.


## You

### General

App behaviour on this machine.

- **Projects folder**: where new projects are created and where Trantor looks for checkouts, with where the value comes from. **Choose…** picks another folder and **Reset to default** clears it.
- **Open code in**: the app that opens local checkouts: **System default**, **VS Code**, **Cursor**, **Zed** or **Reveal in Finder**.
- **Updates**: the latest release and **Check now**.
- **Onboarding**: **Show onboarding again** walks through providers, identity, autonomy and starting a project.

### Notifications

Notifications are native and deliberately narrow.

- **Notify me when something needs a human**: direct messages to you, verify gates opening, and crew seats going offline. Broadcasts, card moves and presence never interrupt you.
- **Only when Trantor is in the background**: skip the notification while the window is open and in front of you.

### Keyboard

Every shortcut, grouped into **Go to**, **Search**, **View** and **Commands**. The list is in [The window](../window.md#keyboard-shortcuts).

### Accounts and providers

Provider logins, keys and live connection state. All of it is optional: Trantor works with the logins you already have.

- **Claude** and **Codex** show the system login on this machine, whether it's connected, and plan usage. **Add Account** signs in another account, **Refresh** re-reads usage and **Remove login** signs out.
- **Kimi Code**, **Z.ai (GLM)**, **Qwen**, **DeepSeek**, **OpenRouter**, **Moonshot** and **DeepSeek Harness** take an API key. **Verify and save** checks the key live before saving it, **How to copy** explains where to find it, and each shows its connection state and balance or quota.
- **Antigravity (agy)** shows whether its CLI is installed and signed in.

### Phone

The companion app pairs itself from a QR code: one invite, single use, valid for ten minutes, with the approver role on every project.

- **Pair a phone** shows the QR code.
- **Relay chat to my phone** shares hosted session chats with the phone and accepts messages from it while this app is open.

See [The phone companion](../phone.md).

## Crew

### Agents and harnesses

The installed agent CLIs, the default agent and the launch commands. It's the same list as [Agents > Harnesses and models](agents.md#harnesses-and-models).

### Autonomy and permissions

What runs without asking. **Showing** switches between **Me, all projects** (your defaults) and **This project** (overrides for the current project).

**The five dials.** Each one can only be as open as the one before it allows: push needs commit, and deploy needs push.

| Dial | What it does | Default |
| --- | --- | --- |
| **Retry a failed turn** | A turn that errored is run again instead of leaving the seat idle. | On |
| **Replace a dead seat** | Swaps out a seat that ran out of quota, without losing its work. | On |
| **Commit landed work** | Each seat's finished work is committed as that seat. | On |
| **Push after verifying** | Integrated work goes to the remote once tests pass. | On |
| **Deploy after pushing** | Runs the project's deploy step. | Off |

**Your session** picks whether your own Claude session asks before it acts: **Ask me** or **Skip prompts**. It takes effect the next time the session starts.

Each row says where its value comes from (for example `~/.agent-bus/autonomy.json`) and whether it's the default. **Reset to defaults** puts all five back.

**Overseer level** sets the overseer's ladder for every project: **1 observe**, **2 warn**, **3 gate**, **4 auto**. It's stored on the hub and shared with your team. You can change one project's level on [Agents](agents.md#the-right-column).

**Always asks, at every level** lists the actions that never get an Always button, even in full auto: force push, push to main, deleting a branch with unlanded commits, `rm -rf` outside the worktree, hard reset, touching SSH keys or credentials, piping a download into a shell, logging into a provider, and launching or quitting the app.

Every change here goes through the `trantor` CLI (`trantor autonomy`), so the rules between dials live in one place.

### Working agreements

The working agreements summarize the crew's rules. They're read only here.

- **One card, one branch.** A seat works on `seat/<name>` in its own worktree, never on main.
- **The drill is the gate.** Done is refused until the drill ran on the built thing and its result is on the card.
- **Red blocks merge.** A red suite blocks merge. A flaky test is fixed or deleted within a week.
- **Map the blast radius first.** List callers before a rename, move or delete.
- **Seats never touch your live surfaces.** No app launches, provider logins, or `trantor up` and `down`.
- **Turn ends with a commit.** Uncommitted work doesn't exist.

## Code and git

### Source control


Who may land and push in each mode. There's one block per mode (**Orchestrator**, **Mixed**, **Developer**), each with three rows:

- **Land a seat's work in your checkout**: a merge, commit, checkout, reset, pull, stash or push of your branch by anyone but you. Choose **Auto**, **Review-gated** or **Your click**.
- **Push the operator's branch**: **Autonomy** follows the push dial above, and **Your click** makes every push explicit.
- **trantor integrate's landing step**: the CLI's landing step follows this rule on its own, separate from the Land setting.

Every row starts on **Default**. Picking another value overrides it for that mode only, and **Default** removes the override. Each row shows the effective value, the default and the hub revision. The hub stores the policy, so the app, the CLI and the orchestrator all read the same one. The defaults are in [Modes](../window.md#modes).

### Extensions and tools

Opens the [Extensions](extensions.md) screen.

## System

### Machines

Add a computer from your Tailscale network, name it, verify its SSH connection and installed tools, or remove its saved route. See [Add a machine](../add-a-machine.md) for preparation and seat placement.

### Hub

Connections, machines and health. Each hub the app talks to is listed with its address, whether it's reachable, whether it's local or remote, and the projects it serves. To connect a project to a remote hub, run `trantor hub set <project> <url>`.

### Identity and keys

Every request the app makes is signed as you, and this page shows the identity it signs as. The key lives in `~/.agent-bus/keys` and stays on the app's native side, never in the web view. Set `RELAY_OWNER_IDENTITY` to change it.

### About

The app version, **Updates** with **Check now**, and from 2.1.62 a **What's new** button for the current release. **Agent CLIs** lists each agent CLI's version against the range Trantor has verified, and flags sessions that may still run an old version. It checks this machine only.
