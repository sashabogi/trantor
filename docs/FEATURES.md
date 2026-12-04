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
  `/health`, `trantor capacity --version 1 --json` (one signed GET of the planning view), the npm
  registry, GitHub releases and the app's read socket. It never writes, sends,
  clicks, navigates, stages or commits.
- A probe says `skip` when the thing it reads is not on this machine (no app running, no idle
  Claude pane, not macOS). A skip is never posted, and it neither opens nor closes an episode.
- When a card's files touch a feature below, that feature's probe joins the card's drill (#14670).
  `files` lists exact repo paths; a path ending in `/` covers that whole directory. A card whose
  claimed files overlap a row carries the row's probe, pinned to this table's registry hash, and a
  probe marked required must pass on the card's artifact SHA before acceptance. A skip or a missing
  run keeps acceptance pending; a host other than `any` means the probe only runs on that machine.
  A claimed path no row covers needs an owner-approved no-feature-impact reason on the card.
  `trantor canary attach <path…>` prints the probes a set of paths attaches.
- Changing a row's files, probe, host or required column changes the registry hash, so every open
  card planned against the old hash replans and reverifies. `trantor canary check` validates the
  mappings: a path with globs, `..` or a leading `/`, a probe missing from `lib/canary/probes.mjs`,
  or a required value other than yes or no fails the check and the daily canary.
- `trantor canary brief` prints open regressions first, oldest first, then a missing daily run or one
  older than 36h. A failure whose alert could not be posted stays open, says so, and is posted again
  on the next run.

## Registry

| id | feature | what the probe reads | origin | files | probe | host | required for acceptance |
|---|---|---|---|---|---|---|---|
| `duty-turns` | The duty seat is alive and takes a turn at least once a day | `~/.agent-bus/duty.pid` names a live process, the runner's `*-trantor-duty.jsonl` turn log has a turn in the last 24h, and the hub's `/health` reports duty online | #14646 | `bin/duty.mjs`, `lib/duty-nudges.mjs`, `lib/duty-recipient.mjs` | `duty-turns` | mac | yes |
| `wake-nudge` | The wake-nudge daemon is installed and polling | `com.trantor.wake-nudge.plist` exists and `wake-nudge-cursor.json` was rewritten in the last 10 minutes (the daemon rewrites it every poll) | #7429 | `bin/wake-nudge.mjs` | `wake-nudge` | mac | yes |
| `bus-delivery` | The bus delivers messages | the hub's `/health`: answers ok, persistence healthy, duty consuming with nothing stuck and no escalations queued | #5686 | `hub/routes/messages.mjs` | `bus-delivery` | any | yes |
| `chat-working-state` | The chat working state follows herdr and the transcript | `herdr agent list` answers with a status on every agent, and the Claude agents' session ids resolve to transcripts under `~/.claude/projects` | #14644 | `desktop/src-tauri/src/chat.rs`, `desktop/src-tauri/src/transcript_facts.rs`, `desktop/src-tauri/src/herdr.rs` | `chat-working-state` | mac | yes |
| `cc-suggestion-pills` | The predicted-prompt pills can read Claude Code's suggestion | `herdr pane read --source visible --format ansi` on idle Claude panes still shows the `❯` + NBSP prompt line the pill parser anchors on | #11649 | `desktop/src-tauri/src/cc_suggestion.rs` | `cc-suggestion-pills` | mac | yes |
| `release-install` | The release install path works | the npm registry's `trantor@latest` has a version and a tarball, and the newest GitHub app release carries a `Trantor_*.dmg` | #14571 | `.github/workflows/release.yml` | `release-install` | any | yes |
| `workspace-layouts` | The Workspace layouts render | the running app's read socket returns the main window's text, non-empty and without an error screen | #14618 | `desktop/src/v2/shell/`, `desktop/src/v2/screens/Workspace/` | `workspace-layouts` | mac | yes |
| `file-actions-no-commit` | File actions in the operator's own checkout don't commit | each known project's main checkout HEAD reflog for the last 7 days has no `create … in the app` / `delete … in the app` / `rename … in the app` commit | #14639 | `desktop/src-tauri/src/file_ops.rs` | `file-actions-no-commit` | mac | yes |
| `launchers` | Every com.trantor.* launcher's program path exists | each `~/Library/LaunchAgents/com.trantor.*.plist`'s pinned paths exist and none is a versioned Homebrew Cellar path | #14646 | `lib/launchd.mjs`, `lib/launch-node.mjs` | `launchers` | mac | yes |
| `dispatcher-runbook` | The dispatcher runbook names only commands and routes this tree serves (runbook: `docs/RUNBOOK-dispatcher.md`; drill: D15 in `test/dispatcher/test-rollout.mjs`) | every `trantor <cmd>` in `docs/RUNBOOK-dispatcher.md` is a subcommand in `bin/cli.mjs`, every `/dispatcher/…` route it names is in `hub/routes/dispatcher-operations.mjs` or `hub/routes/dispatcher.mjs`, and every `bin/*.mjs` it names exists; skips where the runbook is not shipped | #14682 | `docs/RUNBOOK-dispatcher.md`, `bin/cli.mjs`, `hub/routes/dispatcher-operations.mjs`, `hub/routes/dispatcher.mjs` | `dispatcher-runbook` | any | yes |
| `dispatcher-fail-closed` | The planner's capacity view fails closed (runbook: `docs/RUNBOOK-dispatcher.md` "What failing closed looks like"; drill: D16 in `test/dispatcher/test-feature-wiring.mjs`) | `trantor capacity --version 1 --json` answers a planning view with a snapshot id and policy version, or a hub refusal with its code, or local-only with a named cause and no dispatch token | #14678 | `bin/capacity.mjs`, `lib/dispatcher/preflight.mjs`, `lib/dispatcher/snapshot.mjs` | `dispatcher-fail-closed` | any | yes |
