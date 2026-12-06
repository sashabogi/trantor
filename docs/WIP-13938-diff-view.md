# WIP #13938 (netcup diff view, turn 1): recon pinned

Contract #38263 (with #13944, #14493), base e6f64da (verified: HEAD = e6f64da, tree clean).

## What the 2.1.62 drill failed on, confirmed in code

1. `desktop/src/v2/ui/ScmSidebar/BranchesSection.tsx` — `RemoteFiles` rows render `ListRow`
   with only `shell` (no `main` button), so a remote seat's changed-file rows are not clickable.
2. `desktop/src/v2/screens/Workspace/WorkArea.tsx:26` — a seat with `seat.machine` gets
   `NotWired` ("its diff is not readable from here yet") for its Changes tab.

## What already exists and is reused (no new transport)

- Rust `remote_file_patch` (`desktop/src-tauri/src/remote_seat.rs`): diff vs merge base with
  main/master, 400KB cap, `machines.<label>.ssh` target, "unreachable:" prefix on transport
  failure, exit 20 "no worktree", exit 21 deleted file, exit 22 no merge base. Tested.
- `remoteSeatApi.ts` wrappers + `RemoteSeatCode.tsx` (#14493, codex-8): the remote review
  document — file nav, diff vs base rendered with the shared v2 `DiffView` (the local diff
  view's styling: `--v2-diff-add`/`--v2-diff-del`, hunk headers), read-only file body, Refresh,
  ssh errors in place. Mounted only via DocumentArea (`tab.kind === "remote"`), opened from
  SeatBar's "Review X's worktree".
- BranchesSection's remote file list itself comes from hub worktree statuses
  (`useWorktreeStatuses`), not ssh.

## Plan

1. `workbench.openRemote(seat, machine, path?)` carries the picked file on the remote tab;
   DocumentArea passes `tab.path` to RemoteSeatCode as the focused file.
2. RemoteSeatCode: optional `path` prop (initial + in-place selection sync), optional
   `onCheckout` (hide the button when the host has no checkout to open).
3. BranchesSection: remote file rows become buttons (`data-remote-file`) calling a new
   `onOpenRemoteFile(seat, machine, path)` prop, threaded ScmSidebar → FilesColumn → Workspace
   index → `bench.openRemote`. Click opens the remote diff document in the centre.
4. WorkArea: the remote seat's Changes tab renders RemoteSeatCode instead of NotWired
   (ssh down shows "unreachable: …" in place, never clean).
5. Tests: BranchesSection click, RemoteSeatCode path focus, WorkArea remote Changes tab
   (new file), FilesColumn end-to-end (sidebar row click → remote document with diff over
   mocked ssh IPC). Rust untouched; `cargo test remote_seat` re-run as the gate.

No containers or dev servers will be started.
