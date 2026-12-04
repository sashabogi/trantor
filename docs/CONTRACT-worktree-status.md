# Worktree status contract

## Purpose

A crew runner publishes the live Git state of its own seat worktree. The hub keeps the latest snapshot and streams it to the desktop, whose seat rows can then show remote worktrees without reading another machine's disk.

## Snapshot payload

`POST /worktree-status` accepts one JSON object:

```json
{
  "seat": "kimi-9",
  "project": "trantor",
  "machine": "netcup",
  "branch": "seat/kimi-9",
  "head": "79ddb50a6742f8101420c2d77be8696946c7a189",
  "ahead": 0,
  "fileCount": 1,
  "files": [
    { "path": "docs/CONTRACT-worktree-status.md", "status": "??", "added": 12, "removed": 0 }
  ],
  "observedAt": 1786380000000,
  "sequence": 7
}
```

- `seat` is the runner persona, not the full session id. `project` and `machine` identify the reporting worktree.
- `branch` is the current branch name, or `null` for a detached HEAD. `head` is the full commit SHA.
- `ahead` is the number of commits ahead of the branch's upstream, or `null` when no upstream is configured.
- `files` comes from porcelain status plus numstat. `status` preserves the two-column porcelain code, including renames and untracked files. `added` and `removed` are non-negative integers, or `null` when Git has no line counts (for example, a binary file).
- `fileCount` counts every changed path before `files` is capped at 200 entries in porcelain order. Paths are UTF-8 strings capped at 500 characters.
- `observedAt` is the runner's Unix timestamp in milliseconds when the snapshot was collected. `sequence` increases for each distinct snapshot sent by a reporter process; retries reuse the same sequence. Across reporter restarts, `observedAt` orders snapshots.

The runner treats collection and transport as best-effort: a Git or hub failure is logged and retried on a later scan or heartbeat, never allowed to terminate the runner.

## Timing

The runner scans for worktree changes every 3,000 ms using asynchronous Git and file I/O. A changed digest schedules one report after a 2,000 ms quiet period; further changes restart that timer, so an edit burst produces one debounced report. Numstat runs only when the porcelain digest changes; unchanged scans reuse the prior file list and diffstats. Each runner heartbeat also collects and sends the current snapshot, even when unchanged, so the latest state is refreshed after a quiet period, a hub restart or recovered transport failure. Because the runner blocks in `spawnSync` during a CLI turn, the detached turn watchdog sends the same heartbeat on the presence cadence while that turn is active. A clean worktree is reported with `fileCount: 0` and `files: []`.

## Hub API and live delivery

- `POST /worktree-status` validates the payload, stores only the latest snapshot per `(project, seat, machine)`, and returns `{ "ok": true, "status": <snapshot> }`. The writer needs write scope on `project`; an agent writer may report only its own `seat:project` identity.
- Every accepted new snapshot publishes a `worktree-status` event on the project stream. The event has `project`, `by: seat`, and `status: <snapshot>`.
- `GET /worktree-status?project=<project>` returns `{ "statuses": [<snapshot>, ...] }`, sorted by seat then machine. Only identities with read access to that project may read it; other identities receive 403. There is no unauthenticated or cross-project listing.

Snapshots are live in-memory hub state. A hub restart may leave the list empty until runner heartbeats repopulate it; no historical worktree contents are retained.

## Desktop subscription lifecycle

The desktop subscribes to `worktree-status` events only while a sidebar showing seat rows is visible and the app is active. Closing or hiding that view closes the subscription; there is no background polling while it is hidden. When the sidebar becomes visible again, it performs one project-scoped GET to catch up, then resumes the live subscription.
