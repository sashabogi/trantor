# Developer layout of the Workspace — #14613

Developer changes the Workspace into an IDE: source control, files and search on the left; documents and diffs in the middle; the existing Workspace conversation on the right; a compact seat strip above the editor and tools below it. Remove the separate Code destination. Keep Workspace, Graph, Board, Feed and Bus in a stable order in both modes.

This follows the operator's Option 1 decision. It supersedes the six-lens recommendation in [SHELL-REDESIGN-codex.md](SHELL-REDESIGN-codex.md) only for Code/Workspace and mode behavior. Keep approved artboard 29's project rail, single title row, readable lens band, attention access and footer. A second Code lens would leave two competing ways to reach the same files, agent and checkout; local document tabs already provide that navigation.

## Evidence and boundary

Audited source at `446726673a6190d29906b375440f7f4fff834cd3`, the assigned base contained in `seat/codex-8`. Inspected `/root/shell-redesign-refs/05-code-tab-developer-annotated.jpg`, `06-workspace-2.1.44.png`, `07-code-side-by-side-2.1.44.png`, and `ShellRail.dc.html` (artboard 29), plus the prior shell proposal. The images establish the reported visual discrepancy; the source establishes component ownership and behavior. Dimensions below are proposed budgets, not measurements of a running prototype.

This deliverable is one design document. It does not implement the layout, create a canvas artboard, fix the terminal, or claim the card's built-app drill passed. The terminal fix is separately assigned (the incoming contract names #14612; the card note names #14622); its owner must supply the working artifact before terminal acceptance. No external product behavior is assumed.

## Current region audit

Paths in this audit are relative to `desktop/src/v2/` unless prefixed otherwise. Shared colors come from [theme.css](../../../desktop/src/v2/theme.css).

| Region | Workspace today | Code today | Consequence / destination |
| --- | --- | --- | --- |
| Shell and project lenses | `shell/ProjectFrame.tsx`: 44px lens band, `--v2-panel-2`, `--v2-edge-2`, body-contrast inactive labels, filled/underlined active tab, decisions and Board count. | Same frame. Code gets the CI failure mark. `ShellV2.tsx` selects a different screen component. | Keep the approved shell; move the CI entry to Workspace/SCM when Code disappears. |
| Mode | `shellMode.ts`: Orchestrator lands on Workspace; separate main-rail preference; own-checkout mutation restrictions. Workspace files default folded unless Developer. | Developer lands on Code and reverses the first two lenses; own-checkout mutations enabled; bottom panel initially open. | “Only reorders tabs” is the visible workflow complaint. Source also changes permissions and defaults; preserve those distinctions while replacing the screen switch with layout selection. Mixed is explicitly unavailable. |
| Outer work surface | `Workspace/index.tsx`: `min-h-0`, 6px padding/gaps, `--v2-chrome`; 8px rounded, 1px `--v2-edge` panels; `useActivePane`. | `Code/index.tsx` already uses the same chrome/gaps/rounded panels/active-pane hook, but imposes `min-h-[600px]` and has more columns. | This is not a missing v2 stylesheet. Unify composition and remove the whole-screen minimum that forces overflow on short windows. |
| Left frame | `FilesColumn`: `--v2-side`, remembered 260px default, 180px minimum, 40% maximum; 40px folded rail. Shared `Splitter` at right. | `IconBar`: extra fixed 50px rail. `Sidebar`: fixed 280px, `--v2-panel`; explorer/search/source/agents/cards. Sidebar auto-folds for source/conflict unless overridden. | One resizable Workspace left panel, no second icon rail or tab-dependent visibility surprise. |
| Source control | `ui/ScmSidebar`: branch/ahead/fetch, checkout health/CI/release, review scope and Back, Changes/Files `Seg`, one scroller, commit box, conflict/ready notices, agents, recent commits, stashes, branches/seats. | Sidebar source view uses the same component. Full Source control instead adds `SourceListColumn` with `ChangesList` or `HistoryView`, both 320px wide, plus a central `Toolbar` and `DiffPane` file chips. With an explicitly opened source sidebar, source lists can coexist. | Reuse `ScmSidebar`; transfer history filtering and unique actions into it. Remove duplicate full-height file lists and changed-file chips. |
| Change rows / commit | `ChangesSection` uses `ListRow`, `CollapsibleSection`, counts/status at the end, hover/focus actions, shared `CommitBox` imported from Code. | `ChangesList` builds its own row with status at the front and permanently allocated actions; both consume the same scoped git bridge. | Keep the Workspace row anatomy and shared commit behavior. Extract `CommitBox` before deleting its old host. |
| File tree | `ScmSidebar` Files uses `ExplorerTree`, selected path, toolbar slot and shared explorer operations. | Standalone Explorer uses that same tree in another wrapper, in addition to the SCM Files view. | One tree instance per shown scope; preserve expanded folders, selected row, keyboard navigation, create/rename/delete and conflict notices. |
| Search | Shell palette exists; no dedicated Workspace text-search panel. | `SearchPane` supports scoped text search/replace, case/regex/word and include/exclude controls, grouped matches and line/column opens. | Move this body into the same left panel's Search view. Keep command/project search in the shell distinct from repository text search. |
| Center navigation | `SeatStrip` uses shared `Tabs`, tall `h-22` bar, astronaut tabs, overflow/finished/offline menus, Add and focus/split/grid controls. `SeatBar` adds a 44px identity/tool/card row. | `TabBar` uses shared `Tabs` at 38px: persistent Source control plus files/conflicts, dirty markers and inline close confirmation; then source toolbar, file chips and diff header. | Developer gets a 36px seat strip and 36px document row. Scope/path/actions occupy one contextual row. No permanent Source control document. |
| Seat work / browser | `WorkArea`: live `SeatTerminal`/subagent transcript, Terminal/Changes/Browser, 10px inset frame with 10px radius, `Approval`, and `SeatMessage` for eligible crew seats. `SeatGrid` uses equal CSS columns, without user splitters. Browser has page/address/device/find controls, native page rectangle tracking and maximize/pop-out. | No seat work area/browser in the Code screen; its Agents list is another seat selector. | Orchestrator retains its work area. Developer keeps seats compact and opens Activity/Browser on demand. Native browser visibility must follow actual active view. |
| Editor and previews | Files navigate out to Code through `setOpenIntent`. | `FileEditor` uses `useFileDoc`, production `features/code/CodeView`, save/conflict recovery, imported-by/history/ask actions, markers and `EditorFooter`; `FilePreview` handles markdown/images. Monaco itself uses legacy `trantor-calm` colors and SF Mono 12px/19px, not the v2 font/color map. | Keep editor capabilities, supply Graphite theme values through an adapter, and open in-place. This is a real token divergence underneath otherwise v2 chrome. |
| Diffs / history / conflicts | `ChangesTab` renders another changed-file list above classic `UnifiedDiffView`, read-only, with a 30% list cap and no splitter. | `DiffView` uses v2 `Seg`, `Button`, `IconButton`, semantic diff colors and line/hunk actions; side-by-side uses equal `minmax(0,1fr)` columns, wrapping and shared row heights. `CommitDetail`, `HistoryView`, `ConflictView` provide richer review. | One diff renderer and document model, with explicit read-only capability for seat review. Preserve the #14583 equal-width/wrapping fix when adding a draggable ratio. |
| Remote review | Workspace center says remote seat changes cannot be read there; sidebar opens Code for other review paths. | `RemoteSeatCode` has its own outer frame, a fixed 260px changed-file list, remote file/diff reads and explicit read-only/truncation states. | Keep the remote reader, place its list in the common left panel and its body in the center; do not redirect remote paths into local editable files. |
| Bottom tools | No common `BottomPanel` here; selected seat terminal occupies the center. Seat message and approvals sit below that content. | `ui/BottomPanel`: Terminal/Output/Problems, shared `Tabs` at 36px and top `Splitter`; height defaults 240px, minimum 120px, max 70%, stored open/tab/height/maximize. Sits under editor only. `Terminals` has a fixed 180px shell list; shell sessions survive tab changes in `shellStore`. | Reuse this panel under Developer center. A shell and a live agent terminal are different targets; label both explicitly. Replace the narrow shell sidebar with a selector, or a resizable list when expanded. |
| Right frame / header | `ChatColumn`: `--v2-side`, default 400px, min 320px, max 60%, folded 44px; remembered splitter. `RightPanel` + `ChatHeader`: session title, working state, branch, session/handoff actions; Sessions overlays chat. | `ChatRail`: fixed 340px open / 46px closed, `--v2-panel`, simple Chat/recipient header. | Use Workspace's column and header in both layouts. |
| Transcript / composer | `RightPanel` embeds production `features/chat/Chat` with `ComposerAdapter`, `ChatNoTray`, `PromptTimeline`, link context, sessions and start recovery. Adapter handles project draft persistence, attachments, optimistic echo, stop/queue/send, model/effort/permission/context controls. `v2-composer-gutter/float` gives floating margins (8/16/12, 12px sides in narrow columns). | Independent `useOrchChat` polling and backfill; only last 40 turns displayed; direct `client.send`; ephemeral draft in Code root. Shares `Transcript` and `Composer2`, but wraps composer in `border-t p-3`, different placeholder/model presentation and no production adapter. Crew targets have no conversation here. | Sharing only `Composer2` is insufficient. Delete the second chat controller and use the complete Workspace chat stack. |

Supporting browser bars, seat menus/hover cards, approvals, empty/loading/error states, branch dialogs, discard controls and editor footer already use v2 text/color primitives around their feature bodies. Retain those behaviors; they do not justify additional permanent columns. The production editor theme and classic Workspace diff remain exceptions to audit when applying the shared palette.

**Resizable today:** Workspace files and chat; Code bottom height. **Fixed today:** Code sidebar/source list/chat/remote list/terminal list; Workspace seat grid proportions and Changes list split; Code diff halves. Workspace widths persist globally per user, not per project/layout; independent percentage maxima do not reserve a usable center. Shared `Splitter` already offers a visible grip, accent hover/focus, ARIA separator values, pointer dragging, 16px arrow-key steps and optional double-click reset.

## Proposed 1280 × 820 layout

The sketch uses artboard 29's collapsed 58px project rail. This is a first-use Developer default, not permission to override a saved expanded rail. Example names and counts are illustrative.

```text
+--------------------------------------------------------------------------------------------+
| o o o | trantor v | Orchestrator [Developer] | Search trantor | drag | L B R | ! | gear | me | 44
+-----+--------------------------------------------------------------------------------------+
|     | [Workspace]  Graph  Board  Feed  Bus                              decisions / Review  | 44
|rail +---------------------+-------------------------------------------+--------------------+
| 58  | checkout / branch v | orch *  c8 *  kimi !  +2  [+]             | session / working  | 36
|     | CI / release        +-------------------------------------------+--------------------+
|     | Changes Files Search| app.ts x   app.ts diff x   Browser        |                    | 36
|     |                     +-------------------------------------------+                    |
|     | commit message      | path / scope / Combined | Side by side   | same conversation  | 32
|     | Staged              +-------------------------------------------+                    |
|     | Changes             |                                           |                    |
|     |   app.ts        M   |          editor or selected diff          |                    |
|     |   theme.css     M   |                                           |                    |
|     |                     |      hunk actions next to the hunk        |                    |
|     | Recent commits  >   |                                           |                    |
|     | Stashes         >   +================== grip ===================+                    |
|     | Branches/seats  >   | Terminal  Activity  Output  Problems  [^]  |                    | 36
|     |                     | shell v  project checkout                 |                    |
|     |                     | $                                         | floating composer  |
|     |                     |                                           | mode/model/send    |
|     +---------------------+-------------------------------------------+--------------------+
| provider capacity                                               machines / hub connected   | 26
+--------------------------------------------------------------------------------------------+
       left 240          6px             center 618             6px        right 340
```

Width budget including borders: `58 + 6 + 240 + 6 + 618 + 6 + 340 + 6 = 1280`. Vertical budget: title 44 + lens 44 + body 706 + footer 26 = 820. Body includes 6px padding top/bottom, leaving 694px panels. Center: seat strip 36 + editor region 432 + splitter gap 6 + bottom tools 220 = 694. The editor region includes document tabs 36 and contextual header 32, leaving 364px for content. These budgets must be checked on the canvas/native window, including traffic-light insets and enlarged text.

With the 224px expanded rail at this size, center is 452px. Use Combined diff initially at that width, with Side by side still selectable. Do not hide chat or force the rail closed when the user explicitly opens it. At wider sizes the center takes the spare width; no fourth permanent column appears.

### Left: one checkout and one navigation panel

Use `FilesColumn` and `ScmSidebar`, extending Changes/Files with Search. Changes contains the existing staged/unstaged rows, commit area and folded history/stashes/branches. Recent commits can expand into the full searchable history body **within this column**, with Back to changes; selected commit detail uses the center. Branch switch, fetch, sync/push and their refusal messages live in the scoped header/menu, not above every document. CI/release stays on `HealthLine`.

Files uses the existing explorer with its toolbar and folder persistence. Search swaps only the panel body and preserves its query/options/results scroll on leaving. A match opens the selected file/line in the center. File navigation never changes mode. A preview tab may be replaced by the next selection until pinned, edited or explicitly opened; dirty tabs are always retained. Changed-file selection opens a diff document; “Open file” opens its editor. There is no second changed-file strip above the diff.

The workbench owns one explicit checkout scope: project, machine and checkout/worktree identity. Document identity additionally includes path and revision/side. Show that scope in the left header and active document context even when the left is hidden. On first use Developer opens the operator checkout. On later mode switches preserve the current explicit scope, including a read-only review. Keep Back to my checkout visible for review scopes.

### Center: edit first, agents available

Use the existing editor, previews, commit detail, conflict resolution and v2 diff components as document bodies. Preserve dirty-close protection, disk-conflict recovery, truncation restrictions, save/undo, line navigation, graph origin/Back and ask-about-selection. Source-control metadata moves left; the center keeps only the active document's path, scope and relevant controls.

The compact seat strip shows an identity, status and needs-you indicator, with the existing hover detail and overflow menus. At 618px it can show a few short labels and a named overflow control; do not compress every seat into an unreadable row. Reuse the seat model, presence rules, add/menu actions and accessible labels. No large astronaut tabs or focus/split/grid toolbar in Developer. Those remain in Orchestrator.

Selecting a seat selects the subject of **Activity**; it does not switch the editor's checkout. “Review changes” explicitly selects that seat's worktree and opens its diff; “Message” opens a recipient-labelled interaction. A working seat cannot silently replace the active document, steal cursor focus or retarget an in-progress message. The SCM branches/worktrees picker changes scope deliberately and keeps documents from other scopes labelled in their tabs.

Browser is a center document backed by the same project browser controller. Retain its address/pages, permissions, devices, find, history, maximize and pop-out behavior. Incoming browser activity can mark the tab/seat without stealing focus in Developer; Orchestrator retains watch behavior. Native webviews must hide while inactive and receive the final visible rectangle after layout changes; an offscreen DOM panel alone does not hide a native view.

### Bottom: tools, not another conversation

Reuse `BottomPanel`, `Terminals`, `Output`, `Problems` and shell sessions. Add Activity for the selected seat's existing terminal/subagent view. Terminal means an operator shell with an explicit project/checkout label; Activity means the named agent session. No automatic shell `cd` or restart when a seat is selected. Seat terminal observation must not attach a second competing renderer to the same session.

At ordinary widths use a shell selector in the panel header instead of spending 180px on its list. An optional expanded shell list gets its own splitter. Problems opens the exact document/line. Retain Output's real source and empty state; do not invent output or diagnostics. Maximize fills the center only, leaving left navigation and chat accessible; Escape restores the previous height. Hiding tools or changing mode leaves shell processes running. The separate terminal repair must prove typing, echo and resizing; visual redesign cannot establish that it works.

### Right: one complete chat component

The canonical component is Workspace `RightPanel`, in `ChatColumn`, using production `Chat` + `ComposerAdapter` + `ChatHeader` + `PromptTimeline` + `ChatLinks`. Reuse it in both layouts with the same component identity. Keep `ChatNoTray` so the orchestrator terminal is not rendered a second time inside chat.

“Add to chat” appends commit/hunk/selection context to the existing project draft, opens the column and focuses the same composer. Include originating project, checkout, path and revision in context. Never send automatically or overwrite existing words/attachments. If a historical session is open, reveal the live draft explicitly while preserving the historical reading position. There is no separate Developer placeholder, transcript tail, polling loop or model chip implementation.

The permanent conversation remains the orchestrator's. Preserve crew `SeatMessage` as a clearly labelled contextual action within Activity, where the seat's actual replies are visible; do not present that command entry as a second project chat. Helpers/read-only subagents retain their current capability limits. A future multi-recipient conversation must first support truthful reply/history transport; this design does not assume it exists.

## Switching modes and retaining work

Both available modes land on Workspace. `ProjectFrame` keeps the same five lenses in the same order. Switching modes while Workspace is visible changes its arrangement immediately; on Graph/Board/Feed/Bus or fleet pages it records the preference and retains the current page until Workspace is opened. Mode selection must not unexpectedly navigate away from a review elsewhere.

Orchestrator keeps its seat-centric focus/split/grid and Terminal/Changes/Browser views. Opening a file or diff there temporarily puts that document in the same center, with Back to seat; it does not flip Developer permissions. Developer restores documents as the primary center and shrinks seats to the compact strip. Both share left navigation and the complete chat.

Use `--v2-dur-2` (180ms) and `--v2-ease` for a short transition of layout bounds and seat chrome. Do not scale editor text or animate terminal/browser pixels as screenshots. Preserve mounted stateful hosts in stable slots; inactive views become hidden/inert, and native browser visibility is managed explicitly. Resize Monaco/xterm after bounds settle. Reduced motion applies the final arrangement immediately. If an editor/terminal had focus and becomes hidden, move focus to its visible view selector; a focused chat composer stays focused with selection and IME composition intact.

| State | Ownership / restoration rule |
| --- | --- |
| Drafts, attachments, sending/queued/optimistic messages, live or historical chat, transcript scroll | One project chat controller; mode is never part of its identity. Keep current draft persistence and echo reconciliation. |
| Open documents, dirty text, undo, selections, editor view state, graph origin | Project + machine + checkout + path/revision identity. Keep live Monaco models/view state across mode changes; existing draft cache alone does not preserve undo after remount. Persist recoverable drafts/tabs across restart; do not promise undo across app exit. |
| Checkout, selected change/commit, tree expansion, search query/options and scroll | Project/scoped workbench state, shared by layouts. A mode change does not change branch or checkout. |
| Seat focus, orchestrator focus/split/grid, browser page, Activity selection | Project state independent of the code scope. Mode only decides which view is foregrounded. |
| Widths, open/collapsed columns, bottom height/tab, optional split ratios | Versioned per project and per layout; migrate current keys once, without overwriting saved choices. Keep desired sizes separate from temporary viewport clamps. |
| Running shells / agents / browser sessions | Keep existing process/session owners. A layout change neither starts a second process nor kills one. Restore UI against actual live sessions after reconnect/restart. |

## Splitters and size memory

Every adjacent user-content pane gets the same `ui/Splitter`: left/center, center/chat, editor/bottom, optional terminal list, side-by-side diff, and Orchestrator split/grid partitions. Toolbars, tab rows, seat strip and the approved shell rail are chrome; they are not independent content splits. Replace the current percentage-only bounds with a shared allocator that reserves the other panes' minima.

Proposed minima are left 180px, chat 320px, center 360px. Default Developer widths are 240/340px; default bottom height 220px, minimum 120px, maximum that still leaves 240px of editor region. Collapsed left/chat keep Workspace's 40/44px rails. Double-click resets the chosen boundary; a Reset layout command resets the current layout only. Drag commits and keyboard changes persist; temporary resize clamps do not overwrite the desired dimensions. Store diff ratio per layout (default 50/50, constrained so neither half disappears), and optional shell-list width with a 120px minimum.

Keep the 6px grip outside panel borders, visible at rest, highlighted on hover/focus/drag. Supply meaningful ARIA labels/values, arrow keys and pointer-cancel cleanup. Native terminal/browser surfaces need a drag shield or capture strategy so crossing them cannot lose the drag. Reflow at window resize and UI zoom, not only on pointer-up.

Below the sum of minima, keep the active center at usable width and offer left/chat as explicit overlay drawers with the same components and saved sizes. Do not silently crush the center or create horizontal scrolling of the whole workspace. Returning to roomier bounds restores the prior arrangement. If two diff halves cannot each have 180px after gutters, default to Combined; retain an explicit user's Side by side choice with wrapping and a focus-editor action. For a dragged diff ratio use one shared grid definition for all rows, retaining row alignment and bounded wrapping from #14583.

## Mixed: watch and approve

Mixed is a future policy workflow using these same regions, not a third screen or another composer. A compact seat strip leads to the next pending change; the center shows its diff and review actions; Activity shows the producing agent; chat supplies discussion. Keep the operator's editing tabs intact while reviewing.

“Approve hunk” must bind to an actual pending proposal, project/worktree, base revision and exact patch. If the agent changes it, invalidate the review and show the new diff. Keep/undo must use the hub's authorization and audit rules. Git Stage, Unstage and Discard are not synonyms for approval; existing file holds are not evidence of hunk-level approval support. Reuse the existing `Approval` UI only for the hold actions it actually implements.

Leave Mixed unavailable until the hub supplies that contract and end-to-end tests. This document specifies its placement and interaction, not invented endpoints, approval IDs or policy defaults. Developer's existing checkout permissions remain separate from agent permission controls in the composer; switching layout does not authorize agent actions or automatically apply pending changes.

## Token and primitive unification

| Adopt / consolidate | Concrete rule |
| --- | --- |
| Workspace pane frame | 6px chrome gutter; 8px outer radius; 1px `--v2-edge`; `--v2-side` for both side columns, `--v2-bg` for document body, `--v2-panel` for tools. One shared frame implementation with `useActivePane`, not copied class strings per layout. |
| Surface hierarchy | `--v2-panel-2` for contextual bars, `--v2-raised`/`--v2-row-hover` for interaction, `--v2-text`/`--v2-text-2`/`--v2-muted` for hierarchy. Reserve accent for selection/focus and semantic warn/bad/ok for actual state. |
| Headers / spacing | Reuse `ChatHeader`, SCM header and `HealthLine`; use a common 36px local tab/header budget, 12px horizontal content inset and existing 6/8/12px spacing rhythm. Permit wrapping when enlarged text requires it. Keep the 44px shell lenses visually distinct. |
| Lists and trees | `ListRow`, `CollapsibleSection`, `ExplorerTree`, `ExplorerRow`, `IconButton`, shared status/count primitives. Same selected row, hover/focus actions, truncation and keyboard semantics in every layout. |
| Tabs / choices | `Tabs` for documents/tools/seats; `Seg` for Changes/Files/Search and diff layout; `Button`/`IconButton`/`Popover` for actions. Retain dirty-tab confirmation. Delete parallel nav chrome, not the reusable widgets. |
| Conversation | Entire Workspace chat stack and `v2-composer-gutter/float`, `--v2-composer-*`, focus glow and motion/reduced-motion behavior. Keep one attachment/draft/echo lifecycle. |
| Typography / Monaco | UI uses `text-v2-*` and `--v2-font`; code uses `--v2-mono`. Add a v2 theme adapter to production `CodeView` that resolves CSS colors into Monaco's required concrete values. Map editor/gutter/background/selection and semantic diff colors; retain tokenization and existing editor sizing preferences. Do not globally restyle classic screens as a side effect. |
| Diff and terminal | Keep `--v2-diff-add/del`, `--v2-ok/bad`, line numbers and shared row alignment. Keep terminal ANSI semantics but align its base surface/font with `--v2-terminal`/`--v2-mono`. Theme alone does not fix terminal input. |
| Resizing / focus | One `Splitter` contract and persistent layout allocator; same active-pane edge, keyboard focus ring, `--v2-dur-*`, `--v2-ease` and reduced-motion handling. |

## Migration: replace the duplicate screen

Implementation must be assigned separately with exact owned filenames. The following are proposed destinations, not files created by this card.

1. **Establish shared state before moving the UI.** Add `desktop/src/v2/screens/Workspace/workbenchState.ts` and `layoutState.ts` for scoped documents and versioned per-layout geometry. Adapt `Workspace/index.tsx`, `chatColumnState.ts` and `ui/BottomPanel/state.ts`. Read existing tab/draft/tree/chat/bottom keys, migrate once and preserve scope. Keep existing scoped git store, document cache, shell store and production chat as the actual data owners.
2. **Make Workspace consume open intents.** Update `shell/openIntent.ts` consumers, `ShellV2.tsx`, `routes.ts`, `shell/shellMode.ts`, `shell/ProjectFrame.tsx`, stored-screen restore and navigation/command entry points. Keep legacy `code` links/commands as compatibility aliases to Workspace document intents; they must not change mode or discard file/seat/machine/line/graph-origin metadata. Move Code's CI attention entry to Workspace and retain `HealthLine` details. Do not leave a blank Code tab.
3. **Extract Code's useful bodies.** Add `Workspace/DocumentArea.tsx` to host existing `Code/FileEditor.tsx`, `FilePreview.tsx`, `DiffView.tsx`, `CommitDetail.tsx`, `ConflictView.tsx` and remote viewer bodies. Keep `useFileDoc`, `useTabs`, `usePatch`, file-watch, search, ask-context, scoped git APIs/store and branch/discard protections in place during the first integration; rename modules later only if separately owned. `Code` can remain an internal feature directory without being a routed screen.
4. **Replace left navigation.** Extend `ui/ScmSidebar/index.tsx` and `Workspace/FilesColumn.tsx` with Search and full history selection. Reuse `Code/SearchPane.tsx` and adapt `HistoryView` to the parent width. Move `CommitBox` from `Code/ChangesList.tsx` to `ui/ScmSidebar/CommitBox.tsx` and update `ChangesSection.tsx` before deleting the old list. Move branch/sync commands from `Code/Toolbar.tsx` into the SCM header/menu. Remove `SourceListColumn`, the duplicate `ChangesList` rows and `DiffPane` changed-file chip navigation; preserve patch-loading/error/truncation logic in the document body.
5. **Use one chat.** Delete `Code/ChatRail.tsx` after routing selection/hunk/commit draft additions through the Workspace adapter. Remove its poller, target inference, transcript-tail limit, direct-send path and Code-root draft state. Keep `RightPanel`, `ChatHeader`, `ComposerAdapter`, `PromptTimeline`, `ChatNoTray` and link/session behavior together. Replace the old `onNavigate("code")` calls in `RightPanel` and Workspace file handlers with local document activation.
6. **Finish the layout replacement.** Add the compact variant to `Workspace/SeatStrip.tsx`; adapt `WorkArea.tsx`, `SeatGrid.tsx` and `ui/BottomPanel/index.tsx` for Activity and shared splitters. Replace `Workspace/ChangesTab.tsx`'s classic diff/list body with the shared scoped diff document. Keep BrowserTab/native lifecycle and approval/SeatMessage capabilities. Adapt `RemoteSeatCode.tsx` into content using common left/center frames. Delete `Code/index.tsx`, `Code/Sidebar.tsx`, `Code/IconBar.tsx` and remaining `SourceControlTab.tsx`/`Toolbar.tsx` presentation once their unique actions are transferred. Retain/adapt `Code/TabBar.tsx` for document tabs without a mandatory Source control tab.
7. **Remove obsolete wiring and migrate tests.** Remove Code-screen panel-slot registrations, obsolete persisted screen choices and fixed-width CSS. Redirect route/intent/command tests to the unified screen; retain editor/diff/git behavioral tests. Delete ChatRail-specific rendering tests only after production-chat parity is tested in both layouts. Ensure exactly one subscriber/controller owns chat, active scope and panel slots. Do not render the old screen alongside the new layout behind a second navigation entry.

## Review and acceptance handoff

The next artifact is a 1280 × 820 canvas artboard for operator review, then an implementation/build. It should show Orchestrator and Developer with the same project/scope/draft, plus an expanded-rail variant and a narrow layout. The approved shell is the frame, not another shell redesign.

The built artifact must demonstrate:

1. Toggle modes with a dirty document, undo history, selected text, unsent draft plus attachment, a running shell and an in-progress agent turn. Restore all of them without duplicate sends, process restarts or branch changes. Repeat with historical chat, a search query and a browser page.
2. Drag left, chat, bottom, diff ratio and optional shell-list boundaries; use keyboard steps and reset; restart and restore sizes per project/layout. Try 1280 × 820, expanded rail, narrow window, large UI text and reduced motion. No horizontal scroll of the whole screen, clipped diff half or lost drag over native content.
3. Open file/change/commit/conflict/search result from Workspace, Graph, chat, a remote seat and a legacy Code link. Land in the right scoped document without changing layout or replacing another checkout's dirty buffer. Verify Graph Back and conflict/truncation recovery.
4. Compare chat in both modes: identical session/header/composer, attachments, context/permission/model controls, optimistic message appearance, working stop/queue/send, scroll pin, timeline and Sessions. Add a hunk into an existing draft; it is appended once and never auto-sent.
5. Stage/unstage a hunk and selected lines, view history/blame, resolve a conflict and inspect a remote/read-only worktree. Preserve the current mutation refusals and trash/confirmation behavior. Mixed remains unavailable until actual approval semantics are delivered.
6. Select a working seat while editing: activity changes, editor scope/cursor stays. Explicit Review changes enters that scope with a visible Back action. A crew message names its recipient and shows the appropriate reply surface.
7. On the separately repaired terminal artifact, type a command, see output, resize, hide/show, switch project/layout and maximize/restore. Verify one live shell session and no duplicate terminal attachment. Exercise browser visibility, pop-out/put-back and rectangle tracking through mode changes.
8. Confirm there is one Workspace lens, one left file/change navigator, one permanent chat, and no second Code icon rail or full Source control list. Compare panels, rows, headers and composer to reference 06 and artboard 29.

For this document-only card, verification is source/reference review, relative-link validation, whitespace checks and `node bin/slop-gate.mjs`. No application test file is owned by this contract; no unrelated suite or full `npm test` establishes a design drill. The orchestrator owns canvas review, built-app verification and card closure.
