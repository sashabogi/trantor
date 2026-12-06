# Workspace

The Workspace is where you watch the crew work. It's the tab a project opens on. In Orchestrator mode it has three columns: source control on the left, the seats in the middle and the orchestrator chat on the right.

![The Workspace in Orchestrator mode](../img/workspace-orchestrator.jpg)

Mixed and Developer mode rearrange it. See [Modes](../window.md#modes).

## The seat strip

Across the top of the middle column, each agent working on the project is an astronaut tile in its vendor's colour. Crew seats come first, then helpers, then sub-agents. The astronaut's pose tells you its state: working, needs you, ready, waiting or idle.

- **Hover a tile** for a card with the seat's name and state, the card it's doing, its branch and how far ahead it is, its uncommitted changes, its machine and what it may do.
- **Click a tile** to show that seat below the strip.
- **+** (**Add a seat**) lists the installed agents you can start. See [Add, stop or swap a seat](../workflows.md#add-stop-or-swap-a-seat).
- **+N finished** collects sub-agents that finished more than ten minutes ago. Click it to open one.
- **+N offline** lists seats that aren't running, each with **Start**.

At the right end of the strip:

- **Focus**, **Split** and **Grid** choose how many seats you see at once: one, the selected seat beside another, or every live seat. Click a tile in the grid to open it full size.
- **...** has **All seats** (every seat in a list) and **Preview seat states** (a short demo of the five astronaut poses).

## The seat pane

Under the strip, the selected seat's name sits in a pinned tab. Below it are three views:

- **Terminal**: the seat's live terminal. For the orchestrator it's the Claude Code session itself.
- **Changes**: the seat's uncommitted diff, with a count. For the orchestrator, use the source control column instead. Helpers keep their output in the terminal and have no Changes view. A seat on another machine says its diff can't be read yet.
- **Browser**: the project's built-in browser (below).

To the right of the views:

- A chip with the seat's current card (`#14520 A contract sent as…`). Click it to open the card.
- A branch chip, **Review this seat's worktree**.
- **...** with **Message** the seat, **Review** its worktree, **Swap agent** and **Stop seat**.

When you start, stop or swap a seat, a status line under the bar shows progress and then "done" or the reason it failed.

## The browser

![The Workspace browser with nothing open](../img/workspace-browser.jpg)

Each project has its own browser. Links you click in chat open here, and so does a dev server when a seat starts one. Agents can drive it too (the `browser_*` tools), and they wait while you're using it.

The toolbar has **Back**, **Forward**, **Reload**, an address field (**Type an address or search**), **Inspect the page**, **Devices**, **Maximize the browser**, **Pop out into its own window** and **More**. A popped out browser gets **Put back** instead. With two or more pages open, a page strip appears.

**Devices** shows a bar of presets (iPhone 15, iPhone SE, Pixel 8, iPad, Laptop, Desktop), width and height fields, **Rotate** and **Done**. It changes the size and user agent only.

**More** has new and close page, zoom, user agent, find in page, device emulation, history, favorites, site permissions, **Clear browsing data**, **Screenshot to chat**, **Pick an element for chat** and **Open in your default browser**.

Shortcuts while the browser is showing: ⌘T new page, ⌘W close page, ⌘D add to favorites, ⌘F find, ⇧⌘M device emulation. Esc closes find, then leaves maximize.

## The source control column

The left column is the project's source control. At the top you see the branch (for example `wave7 ↑514`), the latest CI result and release, and **Fetch from origin**. Three tabs sit under it:

- **Changes**, in sections:
  - **Landed**: commits that landed since you last looked, with **Mark seen**.
  - **Changes**: files changed in your checkout, marked M (modified) or U (untracked).
  - **Recent commits** (collapsed).
  - **Branches and seats** (collapsed): your checkout and every seat branch, with how far ahead it is and how many files it has changed.
  - In Mixed mode, **Waiting for your review** comes first.
- **Files**: the project's file tree.
- **Search**: search across files.

In Orchestrator and Mixed mode the column is read only, so the crew lands work under the source control policy. In Developer mode it gains **Stage all**, **Discard all**, a commit box (⌘Enter commits), **Pull**, **Push**, **New branch**, **Switch branch**, **Amend last commit**, **Undo last commit**, **Stashes**, and **Land** on seat rows with unlanded commits.

Drag the column edge to resize it, and double-click the edge to reset. ⌘B hides and shows it.

## The chat column

The right column is your conversation with the project's orchestrator. The header shows the chat's title, what the orchestrator is doing right now (working, the tool it's in, how big its context is) and the branch it's on.

Header buttons:

- **Hand off** passes the session to a fresh one. It asks you to confirm first. See [Hand off a session](../workflows.md#hand-off-a-session).
- **+** offers **Hand off to a fresh session**.
- The clock opens **Sessions**: past Claude sessions for this project.
- **...** has **Copy session id** and **Close chat**.

The transcript folds tool work into short lines ("Ran 2 commands", "Explored 1 file") that expand on click, and shows questions the orchestrator asked you with your answers.

The composer at the bottom says **Message the orchestrator (⇧⏎ new line)**. Under it:

- **The agent chip** (for example **Full auto**). It sets how the orchestrator's next session handles permissions: **Ask before acting**, **Act without asking** or **Full auto**. When the live mode can be read, it also offers the agent's own modes, like Plan or Accept edits.
- **The model chip** (for example **Opus 5.5**) and **Effort**, from Low to Max. These show for Claude orchestrators.
- **Attach a file or image.** You can also drop or paste.
- A ring showing how full the context is.
- **Stop** interrupts the current turn (or press Esc). If you type while a turn runs, your message waits for the next turn.

⌥⌘B hides and shows the chat column.

## When no orchestrator is running

The middle and the chat both show **No orchestrator is running for this project.** with a **Start orchestrator** button. You can also start one from the project's icon on the rail.

## Sub-agents

When the orchestrator spawns sub-agents, each gets a tile in the strip wearing Claude's mark. Opening one shows its live transcript, read only, with a "Finished" banner once it's done.
