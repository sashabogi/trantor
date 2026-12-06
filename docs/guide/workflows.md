# Workflows

The everyday jobs, start to finish. Each one names the buttons you'll press and the CLI command that does the same thing, since you can use either.

## Start a project

1. Open the project menu in the top bar and pick **Start a project**, press ⌘N, or click **Start a project** on [All projects](screens/projects.md).
2. In the sheet, choose how to start: **Blank** or **From a brief**.
3. Give it a **Name** and a **Parent directory**. The sheet shows the folder it will create.
4. For a blank project, pick **Start from**: **Empty repo**, **Git URL** (paste the clone URL) or **Existing folder** (an existing git repo, which gets adopted).
5. For a project from a brief, write what it should become in **Brief**, or drop a PRD file anywhere on the sheet to fill it.
6. Choose **How its agents work**: **Ask before acting** (recommended) or **Act without asking**. You can change it later.
7. Press **Create & wake** (or **Adopt this folder** for an existing one).

Trantor creates or adopts the repo, posts the brief and a first card, and wakes a Claude orchestrator inside it. A blank project's orchestrator asks what to build. One started from a brief reviews the brief and then starts building. The project opens on its Workspace.

From the CLI: `trantor new <name>`, with `--brief <file>`, `--from <git-url>`, `--dir <parent>`, `--adopt` and `--permissions ask|bypass`.

To start the orchestrator of a project that already exists, hover it on the rail or on All projects and press **Start**, or press **Start orchestrator** in its Workspace.

## Add, stop or swap a seat

Seats are the crew agents that take cards. You usually let the orchestrator decide when to bring seats up, but you can do it yourself.

**Add a seat**

- In the [Workspace](screens/workspace.md), press **+** at the end of the seat strip and pick an agent.
- Or on [Agents](screens/agents.md), go to **Add a seat**, pick a provider and press **Start seat**.
- A seat that's offline shows under **+N offline** in the strip with **Start**.

From the CLI: `trantor up <agent>`, for example `trantor up codex` or `trantor up glm:zai-coding-plan`.

The new seat gets its own worktree and a `seat/<name>` branch, and shows up in the strip, on Agents and in the Bus roster.

**Stop a seat**

- In the Workspace, select the seat, open **...** on the seat bar and pick **Stop seat**, then confirm.
- Or press the stop button on its card in Agents and confirm.

Its work stays on its branch. From the CLI: `trantor down <seat>`, or `trantor down` for the whole crew.

**Swap a seat**

Swapping keeps the card and changes the agent or model behind it, for example when one plan runs out.

- In the Workspace, open **...** on the seat bar, pick **Swap agent**, then the agent to swap to. Only agents that are installed, enabled and within quota are offered.
- Or press the swap button on the seat's card in Agents.

From the CLI: `trantor swap`. With **Replace a dead seat** on in [Settings > Autonomy](screens/settings.md#autonomy-and-permissions), Trantor swaps out a seat that ran out of quota by itself.

## Hand work to the crew

You talk to the orchestrator, and the orchestrator talks to the crew.

1. **Tell the orchestrator what you want** in the chat column of the Workspace. Be as rough or as specific as you like.
2. **It files cards** on the [Board](screens/board.md), each with the scope, a difficulty and a drill line saying how to prove it works.
3. **It sends each card to a seat** as a contract on the bus. You'll see it in the [Bus](screens/bus.md) and the [Feed](screens/feed.md).
4. **The seat works the card** in its worktree, moves it to Doing, commits, and reports back with a note naming the sha it verified at. Watch it live by clicking its tile in the seat strip.
5. **Questions come to you.** When an agent needs a decision only you can make, it asks, and the question lands in your [Inbox](screens/inbox.md) and on your phone. The card waits until you answer.

Seats follow the working agreements in [Settings > Working agreements](screens/settings.md#working-agreements): one card per branch, never on main, a commit at the end of every turn, and never touching your live app or logins.

In a Claude Code session, `/trantor:crew` runs the same flow and recommends whether to work solo or with a crew.

## Review and land work

A seat moving its card to Testing means it thinks it's done. Two things decide whether the work lands: the drill, and the source control policy for your mode.

**Run the drill**

1. Testing cards that wait on you show up on the Dashboard under **Waiting for a drill**, and on the Board under **Needs your drill** (or with the **Drill owed** filter).
2. Press **Run drill** on the card. The drawer opens on its drill line and acceptance items.
3. Do what the drill says on the built thing, tick the acceptance items, and add a note with what you saw.
4. Press **Done** if it passed. Otherwise use **Bounce to doing** to send it back, or **Failed**.

Done is refused until the card has a drill line. Usually the orchestrator runs drills itself and only hands you the ones that need a person.

**Land the code**

Seats commit on their own `seat/<name>` branches. Bringing that work into your checkout is "landing", and the mode decides who may do it:

- **Orchestrator mode**: the orchestrator and `trantor integrate` land work on their own (Auto). You'll see it arrive under **Landed** in the source control column. **Mark seen** clears it.
- **Mixed mode**: open the **Review** tab. Each crew seat has a pill with how many hunks are pending. Go through them with **Next pending** and press **Approve**, **Reject** or **Ask** on each hunk. Reject and Ask send a note to the seat's open card. Nothing lands until every hunk is approved, and an approval only counts for the commit it was made at.
- **Developer mode**: nothing touches your checkout until you click. Seat rows under **Branches and seats** show **Land** when they have unlanded commits.

From the CLI, `trantor integrate` collects seat work, merges and verifies it, and pushes when autonomy allows. `trantor integrate --dry-run` rehearses it. Pushing follows the push row of the policy and the **Push after verifying** dial.

## Hand off a session

A long orchestrator session fills its context. A handoff passes the work to a fresh session cleanly.

1. In the Workspace chat column, press **Hand off** in the status line, or pick **Hand off to a fresh session** from the **+** menu.
2. Confirm.
3. The current session writes a handoff record of where things stand, then a fresh session opens in the same project and recaps it.
4. Once the fresh session has taken over, the old one closes.

The chat shows the new session from then on, and the clock button lists past sessions.

In Claude Code you can run `/trantor:handoff`, and from a terminal `trantor handoff`. Trantor also writes a handoff on its own before a session's context compacts.

## Recover after a reboot

When the Mac restarts, the agent sessions that were running die with it.

1. **Check the Dashboard.** Sessions that died show under **Interrupted** in the project sidebar and under **Your move, when you're ready** ("session died with the machine").
2. **Press Resume** on each one you want back. It reopens the session with its full conversation. The **×** dismisses one you don't need.
3. **Bring the crew back** if you need it, with **Start** on offline seats or `trantor up`.

Restoring is opt in per project, so a reboot doesn't wake every project at once:

- `trantor restore enable <project>` opts a project's orchestrator in, and `trantor restore disable <project>` opts it out.
- `trantor restore --dry-run` shows what would come back, and `trantor restore` brings back the opted in orchestrators now.
- `trantor herdr install` adds a login agent that keeps herdr running across reboots and restores opted in orchestrators once its server is back. `trantor herdr status` shows whether it's set up.
