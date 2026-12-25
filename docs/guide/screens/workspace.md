# Workspace

The Workspace is where you watch the crew work. It's the tab a project opens on. In Orchestrator mode it has three columns: source control on the left, the seats in the middle and the orchestrator chat on the right.


Mixed and Developer mode rearrange it. See [Modes](../window.md#modes).

## The seat strip

Across the top of the middle column, each agent working on the project is an astronaut tile in its vendor's colour. Crew seats come first, then helpers, then sub-agents. The astronaut's pose tells you its state: working, needs you, ready, waiting or idle.

When the crew spans more than one machine, each tile carries a small badge naming where the seat runs: **this Mac** for seats on your machine, otherwise the other machine's name (like **remotehost**). A crew on one machine shows no badge. The hover card and the Agents screen name the machine the same way.

Helpers and sub-agents get a wider tab with two lines: the name over its kind and status, like `helper · working` or `sub-agent · running 3m` (then `finished in 4m` or, in red, `failed after 2m`). A helper's tab has a close button: **Stop** while it runs, **Dismiss** once it has finished and left its exit summary.

- **Hover a tile** for a card with the seat's name and state, the card it's doing, its branch and how far ahead it is, its uncommitted changes, its machine and what it may do.
- **Click a tile** to show that seat below the strip.
- **+** (**Add a seat**) lists the installed agents you can start. See [Add, stop or swap a seat](../workflows.md#add-stop-or-swap-a-seat).
- **+N finished** collects sub-agents that finished more than ten minutes ago. Click it for the **Finished agents** list, each with its task and when it finished, and click one to open it.
- **+N offline** lists seats that aren't running, each with **Start**.

At the right end of the strip:

- **Focus**, **Split** and **Grid** choose how many seats you see at once: one, the selected seat beside another, or every live seat. Click a tile in the grid to open it full size.
- **...** has **All seats** (every seat in a list) and **Preview seat states** (a short demo of the five astronaut poses).

## The seat pane

Under the strip, the selected seat's name sits in a pinned tab. Files you open sit as tabs beside it. **N open** at the right lists them (with a close button each), and **+** searches for a file to open in a new tab. Below the tab are the seat's views:

- **Terminal**: the seat's live terminal. For the orchestrator it's the Claude Code session itself.
- **Changes**: the seat's uncommitted diff, with a count. For the orchestrator, use the source control column instead. Helpers keep their output in the terminal and have no Changes view. A seat on another machine says its diff can't be read yet.
- **Browser**: the project's built-in browser (below). Every seat has it, helpers included, because the browser belongs to the project, not to one seat.

To the right of the views:

- A chip with the seat's current card (`#14520 A contract sent as…`). Click it to open the card.
- A branch chip, **Review this seat's worktree**.
- **...** with **Swap agent** (pick another installed agent within quota) and **Stop seat**, which asks you to confirm. The orchestrator has no seat menu: it's managed from its own chat. A helper is stopped from its tab, and a sub-agent has nothing to stop.

When you start, stop or swap a seat, a status line under the bar shows progress and then "done" or the reason it failed.

## The browser


Each project has its own browser. It fills the pane every time the app starts. Links you click in chat open here, and so does a dev server when a seat starts one. Agents can drive it too (the `browser_*` tools), and they wait while you're using it.

The toolbar has **Back**, **Forward**, **Reload**, an address field (**Type an address or search**), **Inspect the page**, **Devices**, **Maximize the browser**, **Pop out into its own window** and **More**. A popped out browser gets **Put back** instead. With two or more pages open, a page strip appears.

When the pane is narrow, the toolbar keeps **Back**, **Reload**, the address (showing just the site's host until you click it), **Pop out** and **More**. **Forward** and **Inspect the page** move into the More menu.

**Devices** shows a bar that starts with **Fit** (pressed while no preset is on, so the page fills the pane), then presets (iPhone 15, iPhone SE, Pixel 8, iPad, Laptop, Desktop), width and height fields, **Rotate** and **Done**. It changes the size and user agent only. A preset lasts for this session: the next launch fits the pane again.

**More** (the **...** at the end of the toolbar) has, top to bottom:

- **New page** (⌘T) and **Close page** (⌘W).
- **Zoom**: minus, the current percentage, plus and **Reset**. The menu stays open while you nudge it.
- **User agent**: the current one (like Safari), with a list to pick another.
- **Find in page** (⌘F) and **Device emulation** (⇧⌘M).
- **History**, **Favorites** and **Add this page to favorites** (⌘D).
- **Site permissions**.
- **Clear browsing data**. It asks "Sign this project's browser out of everything?" with **Clear** and **Keep**.
- **Screenshot to chat** and **Pick an element for chat**.
- **Open in your default browser**, when a page is open.
- **Browser settings**: the project's saved user agent and zoom, and whether a device size is on, with **Fit the pane** to turn it off.

Rows that need a page, like Close page or Add this page to favorites, are greyed out while nothing is open.

Shortcuts while the browser is showing: ⌘T new page, ⌘W close page, ⌘D add to favorites, ⌘F find, ⌘Y history, ⇧⌘M device emulation, and ⌘+, ⌘- and ⌘0 to zoom in, out and back to 100%. Pinch zooms too. Esc closes find, then the menus, then leaves maximize.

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

A question the orchestrator files for you (to you as the owner or a person on the roster) shows at the end of the transcript with its quick answers and a reply box. Answering it here is the same as answering it in the [Inbox](inbox.md): the question leaves both, and your phone. An ask id the orchestrator mentions, like `ask #52923`, is a link that opens that question in the Inbox.

The composer at the bottom says **Message the orchestrator (⇧⏎ new line)**. Under it:

- **The agent chip** (for example **Full auto**). It sets how the orchestrator's next session handles permissions: **Ask before acting**, **Act without asking** or **Full auto**. When the live mode can be read, it also offers the agent's own modes, like Plan or Accept edits.
- **The model chip** (for example **Opus 5.5**) and **Effort**, from Low to Max. These show for Claude orchestrators.
- **Attach a file or image.** You can also drop or paste.
- A ring showing how full the context is.
- **Stop** interrupts the current turn (or press Esc). If you type while a turn runs, your message waits for the next turn.

⌥⌘B hides and shows the chat column.

## When no orchestrator is running

The middle and the chat both show **No orchestrator is running for this project.** with a **Start orchestrator** button. You can also start one from the project's icon on the rail. If an agent already runs in the project's folder outside Trantor, nothing new starts. For Claude, **Bring it in** closes that session and goes on with its conversation here, once it's done with what it's doing. Any other agent has to be closed there first.

## Sub-agents

When the orchestrator spawns sub-agents, each gets a tile in the strip wearing Claude's mark. Opening one shows its live transcript, read only, with a "Finished" banner once it's done.
