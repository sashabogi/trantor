# Feature registry

Long-standing features that must not go dark without anyone noticing. Each row names one read-only
probe. `trantor canary` runs every probe in this table and prints pass, fail or skip per feature;
the daily launchd job (`trantor canary install`) runs the same probes, records the run for
`trantor doctor`, and posts a failure to the trantor lane and the app once per episode: when a
feature first fails, not again while it stays failed, and again only after it has passed in between.

Rules for this file:

- One row per feature. The `id` column is the probe's name in `lib/canary/probes.mjs`; a row whose
  id has no probe fails the canary, so the table and the code cannot drift apart.
- A probe only reads: files, `git log`, `herdr agent list` / `herdr pane read`, the hub's public
  `/health`, the npm registry, GitHub releases and the app's read socket. It never writes, sends,
  clicks, navigates, stages or commits.
- A probe says `skip` when the thing it reads is not on this machine (no app running, no idle
  Claude pane, not macOS). A skip is never posted, and it neither opens nor closes an episode.
- When a card's files touch a feature below, that feature's probe joins the card's drill.

## Registry

| id | feature | what the probe reads | origin |
|---|---|---|---|
| `duty-turns` | The duty seat is alive and takes a turn at least once a day | `~/.agent-bus/duty.pid` names a live process, the runner's `*-trantor-duty.jsonl` turn log has a turn in the last 24h, and the hub's `/health` reports duty online | #14646 |
| `wake-nudge` | The wake-nudge daemon is installed and polling | `com.trantor.wake-nudge.plist` exists and `wake-nudge-cursor.json` was rewritten in the last 10 minutes (the daemon rewrites it every poll) | #7429 |
| `bus-delivery` | The bus delivers messages | the hub's `/health`: answers ok, persistence healthy, duty consuming with nothing stuck and no escalations queued | #5686 |
| `chat-working-state` | The chat working state follows herdr and the transcript | `herdr agent list` answers with a status on every agent, and the Claude agents' session ids resolve to transcripts under `~/.claude/projects` | #14644 |
| `cc-suggestion-pills` | The predicted-prompt pills can read Claude Code's suggestion | `herdr pane read --source visible --format ansi` on idle Claude panes still shows the `❯` + NBSP prompt line the pill parser anchors on | #11649 |
| `release-install` | The release install path works | the npm registry's `trantor@latest` has a version and a tarball, and the newest GitHub app release carries a `Trantor_*.dmg` | #14571 |
| `workspace-layouts` | The Workspace layouts render | the running app's read socket returns the main window's text, non-empty and without an error screen | #14618 |
| `file-actions-no-commit` | File actions in the operator's own checkout don't commit | each known project's main checkout HEAD reflog for the last 7 days has no `create … in the app` / `delete … in the app` / `rename … in the app` commit | #14639 |
| `launchers` | Every com.trantor.* launcher's program path exists | each `~/Library/LaunchAgents/com.trantor.*.plist`'s pinned paths exist and none is a versioned Homebrew Cellar path | #14646 |
