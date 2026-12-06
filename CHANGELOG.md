# Changelog

What changed in each release, written for the people using Trantor. "Trantor" is the desktop app (tags `app-v*`) and "CLI" is the `trantor` command and its hooks (tags `v*`). Newest first.

The desktop app shows its own section in "What's new" after an update, and every GitHub release uses its section here as the release notes. To print one section, run `node bin/changelog-section.mjs <version or tag>`.

## Trantor 2.1.66 (2026-12-06)

- Browser history shows when you actually visited each page. It used to say "now" for everything.
- Sub-agent tabs show how long each one has been running, on the tab and in its pane.
- The Dashboard's machine list includes this Mac, the same as Agents > Machines.
- On a narrower window the bottom bar shrinks provider names to icons instead of cutting them off, and extra seat tabs fold into a "+N" menu.

## CLI 0.18.170 (2026-12-06)

- When a seat's turn ends with a leftover process still running, the runner keeps the last line the agent printed, including the line Kimi uses to resume its session. In 0.18.168 that line could be lost.
- The dispatcher's trial run counts its first usable comparisons, keeps tick counters, and previews a draft policy before you turn it on. Turning it on is still your call; the steps are in docs/RUNBOOK-dispatcher.md.

## Trantor 2.1.65 (2026-12-06)

- Diffs open for seats on netcup. Click a changed file in Branches and seats, or open a remote seat's Changes tab, and you see its diff against the base with the same colours as a local seat. If the machine can't be reached, it says so instead of calling the seat clean.
- The browser menu works: find in page, history, per-project settings, clearing site data, picking a user agent, and the Web Inspector, now in release builds too.
- Claude sub-agents the orchestrator starts show as tabs beside the seats, with how long they've run, and they say so when one fails.
- The Workspace dividers remember their sizes per project and per layout. Double-click a divider to reset it, or reset the whole layout from the menu. The middle never gets narrower than it can use.
- The title row leaves room for the window buttons, and on a narrower screen the policy line shortens so search still fits.
- The Dashboard's project filter counts the same projects as the Fleet tile.

## Trantor 2.1.64 (2026-12-06)

- Extensions is tidier. The Plugins page lists only plugins, the INSTALLED list on the left shows counts and only what needs your attention, and an MCP server that comes from a plugin says which one, like "slack · engineering".
- The browser tab fills its pane at its real size instead of shrinking a 1920 by 1080 page into it, and it remembers the pages you had open in each project. Zoom works like a normal browser, with Cmd plus, Cmd minus, Cmd 0 and pinch. Device sizes are still there when you want one.
- Seat tabs and the orchestrator card say which machine each one runs on, this Mac or netcup.
- When the orchestrator runs a one-off helper, it shows up as a tab marked helper, with its live terminal, a Stop button, and a short summary when it finishes.
- The bottom bar says how old the usage numbers are, or what went wrong, when it can't refresh them.

## CLI 0.18.168 (2026-12-06)

- A seat's turn ends when its agent CLI exits, even if the agent left a background process running. Before, a leftover process could keep a seat stuck on "working" for hours on a card it had already finished.
- A contract sent to a seat that's busy with another turn waits quietly in its queue. You only hear about it if it's still waiting after an hour, or the seat goes quiet.
- `trantor helper run -- <command>` runs a one-off job in its own pane, so you can watch it in the app.
- `trantor retire` can now run on its own and close orchestrator panes nobody has used in a while, after saving a handoff. It's off until you set a threshold, for example `TRANTOR_PANE_RETIRE_HOURS=24`.
- `trantor extensions` gives every row its own id, even when several plugins ship a server with the same name.

## Trantor 2.1.63 (2026-12-06)

- Extensions shows what's actually installed. Agent tools (MCP), Skills and Plugins list everything your agents can use, across Claude Code, Codex, Kimi Code and opencode, including the plugins and skills your Claude account syncs to this Mac.
- Pick any MCP server, skill or plugin to see where it comes from, what it runs, and whether it's on. Check health tests every MCP server and tells you which ones need you to sign in.
- You can turn a plugin on or off, add an MCP server, and remove one, right from Extensions.
- Model providers lists every provider you have connected, the same ones as the bottom bar.
- The Dashboard lists a handoff as soon as it happens, and Agents > Machines includes this Mac.
- Usage > By agent counts each agent's own finished cards, instead of showing every card in the project.
- The Inbox, the Dashboard, the bell and the sidebar badge agree on what needs you. An answered or stale question no longer counts.
- Picking a seat on this Mac in Branches and seats shows that seat's worktree in the sidebar, says so plainly, and gives you one click back to your own checkout.
- With a big file tree open, the Recent commits and Branches and seats headers stay visible at the bottom of the sidebar.
- There's now a full user guide and an architecture reference in the repo, under docs/guide and docs/reference.

## CLI 0.18.167 (2026-12-06)

- New `trantor extensions` command lists the MCP servers, skills, plugins and marketplaces installed for every agent on the machine. It never prints a secret, only the names of the settings that hold one.
- `trantor extensions plugin enable`, `disable` and `install`, and `trantor extensions mcp add` and `remove`, change them through Claude Code's own commands.
- A handoff now always reaches the hub's log, and the handoff storm guard works again.
- A Kimi seat that runs out of its weekly quota now waits for the reset instead of retrying every 15 minutes. Kimi hid the real quota error behind a generic failure, so those retries showed up as wasted turns.

## Trantor 2.1.62 (2026-12-05)

- After an update the app tells you what changed, once, and you can read it again any time in Settings under About. The update banner has a What's new link, so you can read about a release before you install it.
- The app checks for updates when you come back to its window and every 30 minutes, so a new release no longer goes unseen for hours while the app sits in the background.
- The usage bar shows when your Claude limit actually resets. It used to say "13% used now" because it misread the reset time.
- The usage bar follows whichever Claude window is closest to its limit, and a window that has already reset drops off instead of showing "now".
- The Usage card leads with how much OpenRouter credit you have left, with lifetime spend and your key limit underneath.

## CLI 0.18.166 (2026-12-05)

- Claude reset times read correctly in the CLI too, so a past reset no longer shows as "now".
- Seats stop filling the board with cards named after the text of their prompts.

## CLI 0.18.165 and Trantor 2.1.61 (2026-12-05)

- Kimi usage stays readable on a Mac that isn't running Kimi Code. Trantor refreshes an expired Kimi login by itself, so the bottom bar no longer says "Kimi usage unread".
- In the app, a long name in the sidebar now shortens with an ellipsis instead of pushing its stats off the right edge.

## CLI 0.18.164 and Trantor 2.1.60 (2026-12-05)

- Saving the Trantor config can no longer leave a half written file behind for someone else to read.
- The app stops showing "hub unreachable" when it catches the config mid save. It tries again and keeps using the last hub it knew.

## Trantor 2.1.59 (2026-12-05)

- The app stops asking herdr about empty panes over and over. It used to send about fifteen failing calls every second and a half, and now it asks once and reuses the answer for a few seconds.

## Trantor 2.1.58 (2026-12-05)

- When a new version is out, a banner under the title row says so, with Update now and Later, and Settings gets a dot. Before, the only sign was a row inside Settings.
- The phone mirror reads every seat's state in one call instead of asking pane by pane.

## Trantor 2.1.57 (2026-12-05)

- A browser preview chip goes away once its server stops answering.
- The app reads seat states from herdr in one call per refresh. After a reboot it used to fail thousands of times on other projects' empty panes.

## CLI 0.18.163 (2026-12-05)

- Codex seats record their token usage again and pick up their own session when they resume. A newer Codex had changed how it names sessions and Trantor didn't recognize the new names.
- Two flaky checks in the release run are fixed.

## CLI 0.18.162 (2026-12-05)

- Claude seats record their token usage in the same detail as the other CLIs, so every seat now reports what it used.
- Trantor works out how fast each subscription's quota goes down from what its turns actually used, and only gives a rate once it has enough clean readings.
- When two balance readings disagree, the newest one wins, and reset times are kept whichever format the provider sends.

## CLI 0.18.161 (2026-12-05)

- The dispatcher's estimates count only real work turns and wait for at least five before trusting a number. It also says why a seat has no estimate yet.
- Codex seats record input, output and cached tokens separately.

## CLI 0.18.160 (2026-12-05)

- The dispatcher learns from turns recorded before it was switched on, and it lists every turn it leaves out and why.
- Each runner reports which version of the crew adapter it's running, and the hub keeps that across restarts.

## CLI 0.18.159 (2026-12-05)

- The dispatcher, still in shadow mode, builds its plan from what your seats have actually done instead of made up numbers, and records how its plan compares with what really happened every 30 minutes.
- After a reboot, the orchestrator comes back attached to the right session.
- `trantor herdr install` leaves a running herdr and its panes alone.
- The duty seat's launcher keeps its process record current on every start.
- Version 0.18.158 had the same changes but never published because its release run failed.

## CLI 0.18.157 (2026-12-04)

- The hub no longer reports itself busy about twice a minute. It saves each round of dispatcher evidence in one go and only logs a slowdown once while it lasts.
- The orchestrator no longer counts as a seat.
- A Kimi seat signed in with both an API key and a login keeps one identity, so it stops dropping out of the dispatcher's view.
- Version 0.18.156 had the same changes but never published because its release run failed.

## Trantor 2.1.56 (2026-12-04)

- Developer mode lets you stage single hunks.
- You can land a seat's work with one click, within what your git policy allows.
- Developer mode shows the branch's pull request and its checks.
- The chat stays where it is when you switch modes.

## CLI 0.18.155 (2026-12-04)

- Idle seats stay visible to the dispatcher instead of blinking out between check ins.
- The Mac's Claude seat reports the same machine name everywhere, so it matches its machine.
