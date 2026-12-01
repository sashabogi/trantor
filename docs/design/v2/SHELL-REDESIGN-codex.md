# Shell redesign proposal — #14585

Recommend a project-first rail, one useful title bar, and a clearly drawn lens row immediately above the work. Remove the permanent project overview band. Let the Workspace's seat strip describe the crew, the source-control pane describe the checkout, and Inbox hold the decisions. Keep a small, persistent attention signal beside each open project so switching projects never requires hunting through notifications.

This is an independent design proposal, not an implementation or a claim that the installed app passes the card's screenshot drill.

## Evidence and scope

Audited `origin/main` at `b18dbf86e69411ff702783f692173c867b70554a`, also the assigned base and seat HEAD at the start. Reviewed `ShellV2.tsx`, shell composition/data/navigation, all routed screen entry points, the HeaderBand components and models, and Workspace's seat, source-control, work-area and chat composition. Source links below are relative to this document and refer to that snapshot.

Local references inspected:

- `/root/shell-redesign-refs/01-trantor-annotated.jpg`: the whole native window, including the largely empty traffic-light row, and the operator's annotations.
- `02-ember-reference.jpg`: useful evidence that window controls and app controls can share a row. Its two visible project tabs do not demonstrate capacity for eight projects. Borrow the use of space, not its navigation structure.
- `03-trantor-2.1.41-main.png`: current content-area capture. Unlike 01, this capture omits the native title row; treating it as the whole window would miss the wasted row.
- `04-rejected-artboard-28.dc.html`: read its full layout/CSS and proposal text. It puts projects, modes and search in one title row, then adds an orchestrator summary, board counts, seat chips and git/release context below. The operator rejected the project-tab crowding and the summary/seat repetition. Neither direction below reinstates that design.

All example project counts and pending items in the sketches are illustrative, not live telemetry. Dimensions below are proposed layout budgets, not measurements of a built prototype.

## What the application is organizing

There are four different choices in this window: which project; which project lens; which seat or checkout; and which view of that seat/file. They deserve separate locations and distinct visual weight. Mode is another kind of control: it changes the workflow, landing lens and available checkout mutations. It is not a project tab or a seat view.

The application has two working contexts. Fleet routes handle triage, people, resources and configuration. Project routes handle Workspace, Code, Graph, Board, Feed and Bus. Workspace is already a substantial workbench: scoped source control at left, selectable live seats and their tools in the middle, and an orchestrator conversation at right. Code has its own explorer/source-control navigation, file tabs, editor/diffs, bottom tools and chat. The shell should make those contexts easy to reach without reproducing their contents above them.

“Fleet” describes the route's intent, not proof of complete multi-hub data. `ShellV2` passes the client resolved for the active project to those routes too. This distinction matters when promising state across several projects.

## Region audit

### Persistent shell and project frame

| Region / source | What it actually shows or does | Where it repeats | Does it earn the space? |
| --- | --- | --- | --- |
| Native title row — [window config](../../../desktop/src-tauri/tauri.conf.json) | Traffic lights and Trantor title; config declares a 1280 × 820 window with no custom title-bar arrangement. Ref 01 shows the unused horizontal span. | App identity is already implicit in the window; all useful shell controls occupy the next row. | Native controls and dragging earn space. An additional mostly empty row does not. Integration requires native window work, not just moving a React div. |
| 50px top bar, project switcher — [TopBar](../../../desktop/src/v2/shell/TopBar.tsx) | Current project, searchable list of **known** projects, Start a project. No per-project live/attention state in the menu. | Rail, large project heading, Dashboard project sidebar, All projects. | A bounded current-project anchor is useful when the rail is collapsed; a second full project list permanently visible would not be. |
| Mode segment | Orchestrator, unavailable Mixed, Developer. [Mode config](../../../desktop/src/v2/shell/shellMode.ts) changes landing, lens ordering, header density, rail preference and checkout mutations. | No equivalent global control elsewhere. | Keep a visible mode control; remove the permanently disabled Mixed segment from the scarce toolbar. Explain its unavailability in the mode menu. |
| Search launcher | Project-scoped palette from the button; global palette via Command-K. Searches text, card IDs and assignees, with card/project jumps. | Local Board search, Code search and other screen filters have narrower purposes. | Keep it. Make scope explicit in the opened palette; do not conflate local filters with global search. |
| Top-right panel cluster | Left = current screen's source control; bottom = its bottom panel; right = chat. Unavailable slots are disabled. [PanelToggles](../../../desktop/src/v2/shell/PanelToggles.tsx). | Local reopen controls/commands provide alternative access. The left button is **not** the main rail toggle. | Keep stable positions and named tooltips. Local recoverability is useful duplication. |
| Bell and account | Bell counts pending proposals + file holds for the current hub client, then opens Inbox. Account shows identity and a Settings entry. | NeedsYou band, Inbox/Dashboard; Settings also at rail bottom. | Keep attention access and identity. Fix scope semantics before making the badge fleet-wide. One visible Settings entry at top right is enough. |
| Conditional shell notices — [ShellV2](../../../desktop/src/v2/ShellV2.tsx) | CLI incompatibility, agent-CLI setup, cross-project wake notice; workspace wake progress/retry below lenses. | Start controls and setup screens explain the same operation in detail. | Keep when actionable. They are transient state/recovery, not generic dashboard decoration. |
| Rail upper area — [Rail](../../../desktop/src/v2/shell/Rail.tsx) | Collapse control currently at left; six fleet destinations: Dashboard, Inbox, Messages, Agents, Usage, Extensions. Inbox badge is unseen direct messages, not bell's pending-decision count. | Bell opens Inbox; other routes have titles/local navigation. | Destinations earn access, but six full rows before projects give secondary navigation priority over frequent project switching. Move collapse to the right edge. |
| Rail project area | Active-now group from registered live orchestrators; other known projects below; selection; start affordance for projects with no live orchestrator. 200px expanded or 58px icon rail. Scrollable project list. | Top switcher, Dashboard project sidebar, All projects. | Persistent project switching earns space. Grouping by changing liveness is less useful than stable positions for the user's open set. Current data has no explicit open-project collection. |
| Rail bottom | All projects, conditional app update, Settings. | Top switcher and account menu; update destination is Settings/General. | All projects remains the catalog; move Settings/update indication to the title-bar gear. |
| Project identity block — [ProjectFrame](../../../desktop/src/v2/shell/ProjectFrame.tsx) | Large project tile/name plus live peer count and open-card count inside a 64px row. Live peer count is not the same thing as “orchestrator running.” | Title switcher, selected rail row, seat strip; open-card total appears again on Board lens tab. | Delete this block from project chrome. It consumes horizontal and vertical room for mostly repeated identity. |
| Phase goal — [PhaseGoal](../../../desktop/src/v2/shell/HeaderBand/PhaseGoal.tsx) | Ring of closed/total cards for a phase chosen by active card priority/recency; goal text, falling back to latest card title for a Setup bucket; up to three open cards on hover. Opens Board without selecting that phase. | Board owns card status/progress, but does not currently reproduce this exact phase summary. | Planning information can be useful in Board. A changing phase chosen by a heuristic is weak permanent orientation. Remove from shell; move useful phase summary into Board, without implying that relocation already exists. |
| Three seat lanes — [SeatLanes](../../../desktop/src/v2/shell/HeaderBand/SeatLanes.tsx) | Last-hour turns plus inferred running bars, sorted then capped at three. Click opens Workspace, not the individual turn/seat. | Workspace seat strip, hover cards, seat bar and terminals; Dashboard working seats; Usage turn/outcome reporting. | Delete from shell. Presence is repeated and truncated. Historical duration/outcome data is distinct, but deserves an inspectable history view rather than a tiny chart with three names. |
| Main health — [MainHealth](../../../desktop/src/v2/shell/HeaderBand/MainHealth.tsx) | Main checkout branch/ahead label; CI state/run link; release tag/age; missing-checkout recovery. In review scope it becomes “Reviewing … / Back.” | Branch/ahead in SCM and selected-seat bar; chat shows its session branch, which may differ. CI/release are not fully duplicated there. | Split by purpose. Scoped git stays with SCM; preserve CI/release details and checkout recovery explicitly. Preserve review context beside the content it scopes. Do not delete those functions with the band. |
| NeedsYou tile — [NeedsYou](../../../desktop/src/v2/shell/HeaderBand/NeedsYou.tsx), [data](../../../desktop/src/v2/shell/HeaderBand/useBandData.ts) | Project-filtered pending proposal/hold IDs; always occupies a tile, including zero. Opens Inbox. | Bell, Dashboard actionable queue, Inbox, seat-specific approval. | Decision access earns space; a zero tile does not. Replace it with project badges and concrete item access, not another permanent summary box. |
| Lens tabs | Workspace / Code / Graph / Board / Feed / Bus; Board open-card count; transparent background, muted inactive labels, active underline. Mode reorders first two. | Embedded classic screens also mount headers, but [theme CSS](../../../desktop/src/v2/theme.css) hides those duplicate headers. Seat views below are a different navigation level. | Essential. Give this row a distinct surface and selected tab shape; keep it above the work in both modes. |
| Developer compact header | Removes identity/64px band but puts compact seat lanes + CI beside lens tabs. | Repeats seat status and competes with the six lens labels. | Remove compact seat lanes too. Do not solve one crowded row by relocating it into another. |
| 40px footer — [BottomBar](../../../desktop/src/v2/shell/BottomBar.tsx) | Provider plans/balances, refresh and snapshot errors/age; machine CPU/memory; hub connection and local-hub setup/retry. Chips scroll independently. | Usage plans/detail; Dashboard machines; setup/settings. | Keep operational awareness at the edge. Detail duplicates are useful drill-downs. It does not need branch, project progress or another seat list added to it. |
| Overlays | Search palette, StartProjectSheet, onboarding, CardSheet, shortcut help; popovers for projects/account. | They expose detail/actions reached from compact controls. | Keep on demand. They do not justify permanent bands beneath them. |

### Workspace and the other routed bodies

These are part of the audit because removing shell content only works if its information has a real home.

| Region / source | Data and controls | Duplication and space judgment |
| --- | --- | --- |
| Workspace left column — [FilesColumn](../../../desktop/src/v2/screens/Workspace/FilesColumn.tsx) | Shared SCM: checkout/worktree scope, branch/ahead, Changes/Files, commit input, changed files, history, stashes, branches/seats; resizable and collapsible. File/change selection opens Code with scope. | Repeats MainHealth branch and some seat names, but binds them to review actions and scope. Keep. A main-checkout branch label must not overwrite a selected seat's branch. |
| Workspace seat strip — [SeatStrip](../../../desktop/src/v2/screens/Workspace/SeatStrip.tsx) | Animated identity/state per live seat, helper and subagent; hover name/card/autonomy; folded/offline access; add seat, focus/split/grid, crew menu and browser previews. | Repeats header seat lanes but is the actual seat selector. Keep as the single permanent crew strip in Workspace. No second row of seat chips above it. |
| Selected-seat bar — [SeatBar](../../../desktop/src/v2/screens/Workspace/SeatBar.tsx) | Name, Terminal/Changes/Browser, current card, scoped branch/ahead when space allows, relevant actions and notices. | Name clarifies the astronaut selection; card/branch contextualize the work. Keep. Lens tabs must look broader than these local view controls. |
| Work area — [WorkArea](../../../desktop/src/v2/screens/Workspace/WorkArea.tsx) | Live terminal, seat diff or project browser; browser navigation/find and maximize; subagent transcript; split/grid seat panes. | Terminal and right chat can show the same orchestrator run in different forms. Both support distinct inspection/input habits; optional panels are preferable to removing one in a chrome redesign. Keep. |
| Local approvals and seat message | Held-edit decision beside affected seat; message composer for eligible crew seats. Orchestrator messaging lives in right chat. | Inbox has the same held-edit decision with wider context. Keep local action and global access synchronized; never create separate decision records. |
| Workspace chat — [RightPanel](../../../desktop/src/v2/screens/Workspace/RightPanel.tsx), [ChatHeader](../../../desktop/src/v2/screens/Workspace/ChatHeader.tsx) | Orchestrator session title/status/branch, handoff, new chat, sessions sheet, Git link; transcript/tool activity and prompt timeline; composer with autonomy/model/effort, attachments and run/queue state. | Orchestrator activity would be repeated by rejected artboard 04's “working on …” header. Keep it here. The header's session branch can legitimately differ from SCM scope. |
| Workspace states | Loading/error, empty crew, StartOrchestrator, wake progress; browser maximize hides the side columns/seat strip. [Workspace](../../../desktop/src/v2/screens/Workspace/index.tsx). | Keep concrete recovery; no empty “everything quiet” band. Preserve shell project/lens navigation during browser maximize. |
| Code — [entry](../../../desktop/src/v2/screens/Code/index.tsx) | Icon navigation, explorer/search/SCM sidebar, source/history list, document tabs, scope/actions toolbar, file editor/diff/conflict/commit detail, contextual graph return, bottom terminals/output/problems, chat rail. | Shares SCM and project/seat facts with Workspace. Those are alternate work surfaces, not simultaneously duplicated global widgets. Keep local scope and recoverability. Lens row should never be mistaken for document tabs. |
| Board — [entry](../../../desktop/src/v2/screens/Board/index.tsx) | View switch (lanes/list/dependencies/by seat), search/seat filters, Needs you and Drill owed filters, nesting control, New card, totals, cards/lanes, detail drawer and create sheet. | Owns card statuses, dependencies and drills. Header open count repeats its totals. Keep planning detail here; move the phase summary here if retained. Its “Needs you” currently means undriven testing + failed/blocked cards, unlike Inbox. |
| Graph — [classic adapter](../../../desktop/src/v2/shell/ClassicLenses.tsx) | Project/seat graph scope and code graph; file opens in Code with return context. | Hidden classic title/lens header is already de-duplicated. Keep scope selector; it changes the graph being inspected. |
| Feed — same adapter | Event-category filters/counts and project event timeline/card detail. | Bus/Board show underlying messages/cards, but chronology is a distinct investigative task. Keep the timeline, not a second shell activity summary. Restore stream health locally if needed: the hidden classic header also contains its live/connecting label. |
| Bus — same adapter | Project conversation, sender/recipient/card context, composer and roster/presence sidebar. | Messages and Workspace expose related conversations or people at different scopes. Keep project channel and recipient clarity. No need for a header seat overview as well. |
| Dashboard — [entry](../../../desktop/src/v2/screens/Dashboard/index.tsx) | Project sidebar/start/resume, duty warning, actionable/working headline, layout modes, stat tiles, decision queue, working list/grid, recent handoffs/lessons, next actions, collisions and machines. | Deliberately summarizes Inbox/Agents/Usage/Workspace. This earns an overview screen, not replication on every project lens. A new persistent project rail makes its second project navigation sidebar redundant; retain start/resume actions in its body. |
| Inbox — [entry](../../../desktop/src/v2/screens/Inbox/index.tsx) | Category/project filters; ranked/searchable list; selected question/proposal/collision detail and action. Stale/answered views. | Canonical human-decision surface; Dashboard/local approvals are shortcuts. Keep. Current project filter is local state initialized empty, so `onNavigate("inbox", project)` does **not** select it. |
| Messages — classic adapter | Conversation/session list, recipient picker, thread and composer; Inbox can focus a sender. | Broader conversation browsing than actionable Inbox. Keep reachable as a fleet destination. |
| Agents — [entry](../../../desktop/src/v2/screens/Agents/index.tsx) | Roster, Add seat, agent cards, machinery/autonomy/overseer controls; Overseer and Harnesses/models tabs. | Seat-strip add/actions are shortcuts. Administrative breadth belongs here, not in the project band. |
| Usage — [entry](../../../desktop/src/v2/screens/Usage/index.tsx) | Range/filters/export, plans, KPIs, daily chart, agent/card/project tables, waste/cache panels, refresh timestamp. | Footer gives immediate capacity; this screen explains it. Historical turn information belongs in this analytical context. |
| Extensions — [entry](../../../desktop/src/v2/screens/Extensions/index.tsx) | Category rail, Open VSX search/results/detail, connected providers; explicit unavailable surfaces for other categories. | Configuration/exploration destination. No reason to give it a full-height slot above every open project. |
| Settings — [entry](../../../desktop/src/v2/screens/Settings/index.tsx) | Searchable section navigation and detail for general, notifications, keyboard, accounts, agents, autonomy, agreements, hub, identity and about/setup. | Account menu and rail duplicate the entry point. Keep screen; put one primary gear in title bar and move update indication there. |
| All projects — classic adapter | Known-project catalog, live marker, Start project and wake controls, empty state. | Keep the catalog separate from the smaller open working set. Opening is navigation; waking starts an orchestrator. |

## Data contract both directions need

These are design requirements for a later implementation, not assertions that the current hooks provide them.

1. **Open, selected and live are independent.** Store an ordered open-project set. Opening a catalog entry adds it; selecting restores its remembered lens (fall back to the mode's landing). Closing removes it from this window, preserving drafts/state and leaving the orchestrator running. Start/stop remain explicit actions. Never auto-reorder projects when presence or attention changes. Current rail selection always goes to mode landing; top-switcher selection keeps the current lens; remembered per-project lenses currently drive relaunch. Unify switching deliberately.
2. **Show live and needs-you together.** A green dot means the registered orchestrator is running, matching `liveOrchestratorProjects`, not “some peer is online” or “currently working.” A separate amber numbered badge means human decisions. A stopped project may still need an answer. Use text/accessibility labels and different shapes; amber must not replace green and erase liveness.
3. **Define one decision collection.** For each project: pending proposals, pending file holds, and unresolved/non-stale human-directed questions under a shared Inbox rule. Dedupe by source hub, project, kind and record ID. Do not count an arbitrary blocked card, a failed CI run, or every testing card as a human question. Board review/drill counts remain separate. Current Inbox/Dashboard differ on seen/settled/stale treatment; seeing a question should not silently become answering it. Resolve that model before shipping shared counts.
4. **Scope every count.** [useShellData](../../../desktop/src/v2/shell/useShellData.ts) currently counts all pending proposals/holds returned by the active project's hub client. Rail attaches this count only to the selected project. HeaderBand filters those records by project. Inbox unread is a third measure. None is a ready-made per-project attention map. Aggregate authorized configured hub sources once per hub, then filter by project; do not multiply requests per row or imply visibility into inaccessible projects.
5. **Unknown is not zero.** Loading, disconnected and stale samples get an explicit unknown/stale state and last-read context. A successful empty result can hide a zero badge. Existing catches/retained snapshots are not sufficient evidence of current zero. Keep last known attention with a stale marker, not a misleading all-clear. Unavailable liveness must not offer Start as though absence were proven.
6. **A badge opens the thing it counts.** Project badges open Inbox with that project's filter; an item opens its detail. Add explicit Inbox navigation intent: the existing route argument only changes active project, not Inbox's internal filter/selection. Bell opens the aggregate decision queue. Catalog/closed projects with pending decisions remain reachable there; closing a project must not hide its obligations.

## Direction A — project-first rail; no replacement band (recommended)

Keep eight projects as stable named rows on the left. Consolidate the native title row and current top bar into a single proposed 44px row. Remove the 64px project title/overview row and Developer's compact seat lanes. The lens row begins directly under the title bar over the work area.

```text
+--------------------------------------------------------------------------------------------+
| o o o | trantor v | Orchestrator / Developer | Search trantor... | drag | L B R | ! | gear | SA |
+-----------------------+--------------------------------------------------------------------+
| Dashboard             | [ WORKSPACE ]  Code  Graph  Board  Feed  Bus       [2 decisions]     |
| Inbox                 +--------------------------------------------------------------------+
| OPEN PROJECTS  +  [<] | SCM / Files       | animated seat strip             | Chat           |
| > trantor       * [2] | branch / scope    | seat / Terminal Changes Browser  | session / status|
|   ibkr          *     | changes          |                                  |                |
|   crebral-cortex* [1] | history          |          terminal                | transcript     |
|   crebral-scribe*     | branches/seats   |                                  |                |
|   qbot-research o     |                  |                                  |                |
|   rock-os       *     |                  |                                  |                |
|   CSS           o [?] |                  |                                  |                |
|   ANE           o     |                  |                                  | composer       |
| All projects          |                  |                                  |                |
| Messages / Agents     |                  |                                  |                |
| Usage / Extensions    |                  |                                  |                |
+-----------------------+--------------------------------------------------------------------+
| provider capacity / refresh / stale-state explanation             machines / hub connection |
+--------------------------------------------------------------------------------------------+
```

Legend: `*` = live orchestrator, `o` = confirmed stopped, `[2]` = two decisions, `[?]` = unavailable attention data. Labels in the bottom two rail lines represent four separate destinations, not new combined routes. `L B R` toggle source control, bottom tools and chat; `[<]` changes the main rail only. The “drag” label marks a reserved unoccupied drag target, not visible copy.

**Project switching.** Propose a 224px rail, with two common fleet routes above Open projects and four secondary destinations below. Eight 40px project rows need 320px; with roughly 260px for navigation/headings/catalog this is feasible within the configured 820px window height after title/footer. Test actual sizing rather than claiming this arithmetic is a rendered result. The project region scrolls on shorter windows; fixed navigation must not consume its whole height. No live/inactive regrouping. Row name selects project; badge independently opens its decisions. A context menu offers Close in this window, reveal folder and explicit Start where appropriate. A searchable catalog handles all other known projects.

**Collapsed rail.** Retain 58px width and eight ordered project tiles, each with independent presence/attention marks. Full name/state appears on hover and keyboard focus; the bounded current-project switcher in the title bar preserves orientation and opens the same ordered list. Repeated initials require accessible full names. This compact mode sacrifices simultaneous names by choice; expanded is the recommended orchestration default. Put the collapse control at the rail's right edge and the expand control against the collapsed rail's right edge; neither is the source-control toggle.

**Title bar.** Traffic lights; a capped current-project menu; the two available modes; search; reserved drag area; panel cluster; attention bell; Settings/update gear; account. On fleet screens, label the primary context as Dashboard/Inbox/etc., while the project menu remains available and search opens globally. The menu also selects context for project-sensitive fleet actions such as adding a seat or configuring autonomy. Do not imply that the fleet screen's contents are filtered merely by changing that menu.

At 1280px, budget approximately 80px native controls, 160px project menu, 240px mode segment, 280px search, 200px control cluster, 80px drag target and 80px combined gaps/padding: 1120px. Remaining space can stretch search/drag. These are budgets to check against actual labels. At narrower widths, replace the two-mode segment with a labelled current-mode menu, cap the project name, then compact search to its labelled button. Keep notification, panel and account targets accessible without horizontal scrolling. The project count never consumes this width. Native drag/double-click/fullscreen behavior and non-draggable controls need their own implementation drill.

**Header removal and information homes.** No replacement strip, no quiet-state placeholder. Decisions remain visible in project badges, bell, and a bounded current-project `2 decisions` button at the lens row's right when nonzero; it disappears at zero. This last repetition is purposeful access when the rail is collapsed, not an independent count. On narrow content widths it moves into the current-project menu before lens labels are truncated. No seat count, phase ring, branch/release line or board-count dashboard occupies that slot.

- Phase purpose/progress moves into Board's own planning area if retained, with an actual phase selection destination. The six lens tabs need no universal open-card total.
- Main branch/ahead remains in scoped SCM. Add a project-checkout details popover there for CI, release tag/age and the CI run link; mark the scope explicitly when a seat is selected. A failed project CI run gets a small alert marker on Code, with details/run access in that surface. This is a proposed relocation; the existing SCM does not already supply the full header's CI/release data.
- Missing-checkout recovery stays inline where local checkout work is attempted. Review scope and its Back action stay immediately above the scoped content even with SCM collapsed.
- Seat timelines leave permanent chrome; retain the underlying turn data for Usage/history inspection. No new seat visualization is required for this proposal.
- Wake, compatibility and connectivity errors still appear when needed, with their existing recovery actions. They are not absorbed into decision totals.

**Lenses.** A proposed 44px row with a distinct background/bottom edge. Each label is a normal body-size navigation target, not dim metadata. Selected tab has a filled surface, visible border/edge and stronger text; inactive tabs remain readable. All six have text labels. Keep the order Workspace, Code, Graph, Board, Feed, Bus stable in both modes; Developer still lands on Code. Give keyboard focus a visible outline and arrow-key navigation; selecting a lens does not change project or seat. At reduced width, allow deliberate horizontal tab scrolling with an overflow affordance, never shrink six labels into illegibility. Document tabs and Terminal/Changes/Browser keep their local, smaller treatment.

**Delete/move list.** Delete the separate old top-bar row, project identity block, both HeaderBand variants, persistent phase/seat/zero-decision tiles and redundant Settings rail entry. Replace Active now/other known-project grouping with Open projects. Move less frequent fleet routes below projects; remove Dashboard's duplicate navigation sidebar while retaining its project recovery actions. Keep the workbench, footer and recovery states.

**Trade-offs.** Eight names remain visible and maintain muscle memory; quiet projects cost one useful navigation row instead of a header tile. The expanded rail takes 24px more width than today's expanded rail, and considerably more than icon mode. This is the right trade for orchestration; dense Code work can collapse it. CI and phase progress lose passive visibility, so their new access points must ship with band removal. This direction requires an explicit open-project model and honest aggregate attention data; it is not just a CSS cleanup.

## Direction B — separate project shelf; conditional action row

Use the full window width for a dedicated project shelf below the title bar, independent of mode/search width. Leave a compact fleet rail at left. Remove the project identity/header band; in its place, show one concrete decision only while something needs the operator.

```text
+--------------------------------------------------------------------------------------------+
| o o o | Orchestrator / Developer | Search trantor... | reserved drag | L B R | ! | gear | SA  |
+--------------------------------------------------------------------------------------------+
| [trantor *  2]       [ibkr *]              [crebral-cortex * 1]        [crebral-scribe *]     |
| [qbot-research o]    [rock-os *]           [CSS o ?]                   [ANE o]       Open +  |
+------+-------------------------------------------------------------------------------------+
|   [<]| WORKSPACE | Code | Graph | Board | Feed | Bus                                        |
| Dash +-------------------------------------------------------------------------------------+
| Inbox| ! trantor: codex-8 requests permission to edit a file        [Review] [1 more]        |
| Msgs +-------------------------------------------------------------------------------------+
| Agent| SCM / Files        | animated seat strip / local views          | Chat                |
| Usage|                    |                                            |                    |
| Ext  |                    |                terminal                    | transcript          |
| All  |                    |                                            | composer            |
+------+-------------------------------------------------------------------------------------+
| provider capacity / refresh                             machines / hub connection           |
+--------------------------------------------------------------------------------------------+
```

**Project switching.** At the default 1280px width, eight named projects occupy a stable four-column/two-row shelf, proposed 40px per row; unused cells stay empty. At sufficiently wide widths, all eight fit one row only if each cell retains a useful name budget (roughly 170px minimum). At four open projects it is one row. Long names ellipsize inside the cell, leaving live and needs-you marks fixed. Selection has a strong edge and fill. Closing via context menu leaves the orchestrator running. Open + launches the catalog. Do not compress projects to dots to force a single row.

For more projects, cap at two rows and put the remainder in an explicit overflow list showing their state; its trigger shows hidden decision count. On narrower windows use fewer columns and the same capped two-row area; hidden projects are a disclosed compromise. Badges and a global decision entry must still reveal attention from hidden/closed projects. The fleet rail contains no second project list. The shelf persists on fleet screens, but project selection is visually distinguished from the current fleet route; clicking a project returns to its remembered lens.

**Title bar.** Same native controls, modes, search, drag target and right cluster as A, with no project selector because the shelf is visible. Search names its project scope; on fleet routes it says Search everything. Project-sensitive fleet actions use an explicit selector in the screen where needed. This gives search more room, but project switching always costs the shelf's height.

**Header replacement.** Delete all summary widgets. Below the lens row, show at most one proposed 36px action row: project, actual pending question/proposal/hold description, Review, and number of other items. Review opens the exact Inbox detail, not a blind approval button. Select the item with Inbox's established ranking and keep it stable while focused; resolving it advances to the next. Zero items means zero rows. Unknown data is labelled unknown in the shelf, not “Nothing needs you.” Do not turn CI errors, ordinary running status, board totals or seat rosters into this row.

This creates useful duplication only for the current unresolved decision. The full queue remains in Inbox. It avoids the rejected summary dashboard but can still repeat an approval already visible beside a seat. For that reason, it is a less clean design than A. CI/phase/review/checkout relocations remain the same as A.

**Lenses.** Draw six adjoining tabs like a clear page selector: selected tab meets the work surface, inactive labels sit on a contrasting background. Use the same text, focus, stable order and narrow-width behavior as A. Distinguish shelf cells by project tile/name/state and lenses by plain labels; avoid making both rows look like browser tabs with close buttons. Even then, project shelf → lenses → seat strip → local views is four horizontal navigation levels in Workspace.

**Delete/move list.** Delete old top bar, main project heading, both header-band variants, rail project groups and rail Settings entry. Move project switching into the shelf; retain fleet destinations in the compact/expandable rail and place its collapse control at its right edge. Remove Dashboard's redundant project navigation sidebar. Keep screen contents/footer and the same contextual recovery destinations as A.

**Trade-offs.** Wider work area and all eight project states visible at ordinary desktop width. More symmetric for users who scan horizontally or keep the rail collapsed. Costs 80px at eight projects/1280px plus up to 36px for a pending decision, largely spending the height recovered by deleting the overview and second title row. Resizing can change project positions. The conditional action row moves content when it appears, and stacked navigation still competes with the animated seat strip. A shelf is preferable to title-bar tabs if horizontal switching wins, but it is a real height trade rather than free space.

## Recommendation and review drill

Choose **A**. The operator's sustained task is supervising several projects while inspecting one. A stable vertical list gives that task a predictable place, fits long names better, and leaves the horizontal hierarchy as title controls → project lens → actual work. The title bar can carry its useful controls without competing with eight variable-width project names. Removing the permanent band is a positive space decision: the current workbench already contains the richer seat and checkout information.

The next review should compare A with B at the actual 1280 × 820 default, plus a wide window matching reference 03, not an isolated strip with only two projects. This document proposes no new aesthetic theme, new live-state inference or final pixel values.

Design acceptance scenarios for the next artifact:

1. Eight open projects, two needing decisions, one confirmed stopped, one unknown; identify each without opening a menu in expanded A or default-width B. Change liveness without reordering the open set. Repeat with long/repeated-prefix names.
2. Collapse/expand the rail using its right-edge control. Independently toggle source control and chat in the title bar; the controls must not be mistaken for one another. With eight projects, modes/search/control cluster retain their positions.
3. Open a project from Code, switch away, return and relaunch. Restore its lens and existing editor/workspace state. Close a running project from the working set; verify it remains running and its pending decisions remain discoverable.
4. Pending question, proposal and held edit agree between project badge and filtered Inbox. Badge click selects the correct project; Review selects the correct item. Reading a question does not resolve it. Simulate stale/offline data; absence of fresh data must not read as zero.
5. Zero decisions: A has no header band or empty action row; B has no conditional action row. Workspace begins immediately after lenses. Seat identity/status occurs in the seat strip and selected-seat context, not in another roster above it.
6. With SCM/chat hidden, distinguish current project from a selected seat's worktree and a chat session's branch. Find CI failure details/run URL, checkout recovery, review Back and retained phase information at their proposed destinations.
7. Visit all six lenses and Dashboard/Inbox/Settings in both modes. All lens names are readable and keyboard reachable; project lenses do not masquerade as seat/document tabs. Fleet pages retain explicit context for any project-specific action.
8. In an installed native window, verify the old empty title row is gone, the window still drags/double-clicks/fullscreens normally, traffic lights remain operable and clicks on toolbar controls never drag the window. Verify narrow width, enlarged UI text and footer overflow too.

Verification of this deliverable is source/document review plus whitespace and changed-file lint checks. There is no application implementation or owned application test file in this design-only contract; running unrelated app suites would not establish the visual drill. The orchestrator should review this proposal before an artboard/build task, and retain ownership of the card's installed-app screenshot acceptance.
