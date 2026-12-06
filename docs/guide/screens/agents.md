# Agents

Agents is where you see and manage the crew: who's running, what each seat is on, the overseer that watches them, and which agent CLIs are installed. Open it from the robot icon near the bottom of the rail. The header names the project and counts live and working seats. **Add seat** at the top right starts a new one.

Three tabs: **Roster**, **Overseer** and **Harnesses and models**.

## Roster

![Agents, Roster tab](../img/agents-roster.jpg)

The filter chips choose whose seats you see: **This project**, **All projects**, **Working**, **Needs you** and **Idle**. Cards are sorted with the ones that need you first, then working, then ready.

Each seat card shows:

- Its name, harness and model (`glm-5 · glm · zai-coding-plan/glm-5.3`).
- Its state, when it was last seen, and its machine.
- The card it's working on.
- The project's autonomy level, like **Autonomy 2 · warn**.
- Its plan usage, like `30% used 4d 11h`.
- Four buttons: **Message** the seat, **Open its terminal** in the Workspace, **Swap** (swap the model, keep the card) and **Stop**. Stop asks you to confirm, and the seat's work stays on its branch. Your own orchestrator session can't be stopped or swapped from here.

**Add a seat** under the cards lists each provider with how much room its plan has left (`Kimi 10% · room`, `DeepSeek metered`, `Claude your Claude plan`). Pick one and press **Start seat**.

**Machines** shows each machine that reports its load to the hub, with CPU and memory, and the seats on it. **Elsewhere** lists seats working on other projects.

### The right column

- **Overseer · duty seat**: the duty seat's state, its last sweep, its model and how many escalations are queued. Buttons: **Open duty log**, **Start duty** and **Stop duty**.
- **Autonomy ladder**: the project's overseer level, with minus and plus buttons to move one rung.
  1. **Observe**: the overseer only watches and records.
  2. **Warn**: it tells you when something looks wrong.
  3. **Gate**: it holds risky steps until you approve.
  4. **Auto**: it acts on its own within your autonomy dials.
- **Open episodes**: problems the overseer is tracking right now, or why it's clear.
- **Grants in force**: standing permissions you approved, each with when it applies and what it doesn't cover.
- **Project links**: pairs of projects you've allowed to talk to each other, with the reason. **×** unlinks. To add one, name the other project and a reason, then **+ Link**. Without a link, agents in one project can't message or send work to another.

## Overseer

![Agents, Overseer tab](../img/agents-overseer.jpg)

The overseer is the mechanical watcher plus the duty seat that triages what it finds.

- Four tiles: **Watcher** (operating, and how often it ticks), **Watching** (live sessions across projects), **Open episodes** and **Escalation ledger** (queued escalations plus recent undelivered notices).
- **Duty seat**: online state with **Start**, **Stop** and **Log**, then the latest notices it raised, like "UNDELIVERED for 2m".
- **Episodes**: one row per condition, with its evidence and how long it lasted. Repeats add to the same episode instead of making new rows. For example, two sessions live on the same project shows as `same-project-sessions`, "warned once", "resolved 126h ago".

## Harnesses and models

![Agents, Harnesses and models tab](../img/agents-harnesses.jpg)

- **Default Agent**: the agent used when you run `trantor up` without naming one. **Auto** lets Trantor choose.
- **Installed**: each agent CLI Trantor detected, with the command that starts it (`trantor up claude`, `trantor up glm:zai-coding-plan` and so on), **Enabled** or **Disabled**, **Set default**, a link out, and an arrow for details. A disabled agent isn't offered for new seats. **Refresh** looks again.
- **Available to install**: CLIs Trantor knows about that aren't on this machine. Install one, then refresh.

The same list is in **Settings > Agents and harnesses**.
