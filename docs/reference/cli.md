# CLI reference

This inventory is generated from every literal `case` in `bin/cli.mjs`, then explained using its delegates. At the [audited revision](index.md), there are **78 dispatch spellings**: 76 non-flag names (including aliases and `version`) and two flag aliases (`-v`, `--version`). The table below is the authoritative count: 78 rows. Source: [bin/cli.mjs:20](../../bin/cli.mjs#L20).

To regenerate the list without invoking any subcommand:

```sh
node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
const source = readFileSync('bin/cli.mjs', 'utf8');
const commands = [...source.matchAll(/case "([^"]+)"/g)].map(match => match[1]);
console.log(commands.join('\n'));
console.log(`Dispatch spellings: ${commands.length}`);
JS
```

Run this snippet from the repository root. `node bin/cli.mjs --help` prints the top-level help through the default branch; that text omits some implemented commands. Delegated arguments pass through with inherited stdio and working directory. Sources: [bin/cli.mjs:11](../../bin/cli.mjs#L11), [bin/cli.mjs:282](../../bin/cli.mjs#L282). The descriptions below identify write/launch effects; they are reference entries, not a sequence to execute.

| Command | Meaning and principal forms | Source |
| --- | --- | --- |
| `trantor setup` | Install hub service, client configuration and CLI wiring, then run doctor. | [dispatch:21](../../bin/cli.mjs#L21); [deploy/setup.sh:1](../../deploy/setup.sh#L1) |
| `trantor doctor` | Inspect runtime, hub, plugin, agent CLIs, authentication, profile and queues; --fix applies supported repairs. | [dispatch:22](../../bin/cli.mjs#L22); [bin/doctor.mjs:2](../../bin/doctor.mjs#L2) |
| `trantor canary` | Run feature probes and record them; --daily also reports failures. check inspects regression status; attach associates paths; brief prints context; install/uninstall/plist manage scheduling. | [dispatch:23](../../bin/cli.mjs#L23); [bin/canary.mjs:29](../../bin/canary.mjs#L29) |
| `trantor sim` | Drive an owned iOS Simulator: boot selects a device; install loads an app; launch runs a bundle; screen captures it; tap/swipe/type send input; shutdown stops it. | [dispatch:24](../../bin/cli.mjs#L24); [bin/sim.mjs:147](../../bin/sim.mjs#L147) |
| `trantor connect` | Wire installed agent CLIs to relay MCP, backing up changed configuration; --dry-run previews. Claude's plugin is verified rather than patched. | [dispatch:25](../../bin/cli.mjs#L25); [bin/connect.mjs:2](../../bin/connect.mjs#L2) |
| `trantor profile` | Show declared provider plans; set provider=plan updates them for routing economics. | [dispatch:26](../../bin/cli.mjs#L26); [bin/profile.mjs:43](../../bin/profile.mjs#L43) |
| `trantor provider` | list discovers providers; status reports readiness; verify probes a key without saving; login starts authentication; add configures a provider; remove (rm) removes it, optionally credentials. | [dispatch:27](../../bin/cli.mjs#L27); [bin/provider.mjs:296](../../bin/provider.mjs#L296) |
| `trantor providers` | Alias of `trantor provider`; accepts the same arguments and has the same effects. | [dispatch:27](../../bin/cli.mjs#L27); [bin/cli.mjs:27](../../bin/cli.mjs#L27) |
| `trantor secrets` | list shows provider-key metadata; set NAME reads the value from stdin; remove (rm) deletes it; migrate moves supported .env keys into the key store, with --dry-run available. | [dispatch:28](../../bin/cli.mjs#L28); [bin/secrets.mjs:78](../../bin/secrets.mjs#L78) |
| `trantor keys` | status inspects identity-key storage; migrate verifies a Keychain round trip before replacing file-held private keys with stubs; prune previews unused keys unless --apply. | [dispatch:29](../../bin/cli.mjs#L29); [bin/keys.mjs:98](../../bin/keys.mjs#L98) |
| `trantor models` | Browse discovered models and routing picks; optionally name a provider or use --all; --refresh/--no-cache control cached discovery. | [dispatch:30](../../bin/cli.mjs#L30); [bin/models.mjs:74](../../bin/models.mjs#L74) |
| `trantor memory` | check validates note pins against source (--strict can enforce); pin NOTE or pin --all writes/rebuilds them, with --dry-run available. | [dispatch:31](../../bin/cli.mjs#L31); [bin/memory.mjs:6](../../bin/memory.mjs#L6) |
| `trantor advise` | Plan solo, crew, Scrooge or hybrid work from JSON packages; --card N (repeatable) requests the hub planner for real cards. Advice does not itself launch seats. | [dispatch:32](../../bin/cli.mjs#L32); [bin/advise.mjs:108](../../bin/advise.mjs#L108) |
| `trantor dispatch` | --decision ID admits planned cards through the hub; status ATTEMPT reads an attempt; preflight checks readiness. Admission can refuse stale or unauthorized requests. | [dispatch:33](../../bin/cli.mjs#L33); [bin/dispatch.mjs:68](../../bin/dispatch.mjs#L68) |
| `trantor verify` | Check that specified agents registered for a project: verify PROJECT AGENT… [--timeout 30] [--since MS]. This is presence verification, not a test of their output. | [dispatch:34](../../bin/cli.mjs#L34); [bin/crew-verify.mjs:14](../../bin/crew-verify.mjs#L14) |
| `trantor up` | Spawn crew seats from agent/provider/model specs in the project; resolves models, checks launch prerequisites and uses the selected terminal adapter. Without `--machine` the seats start on the [default machine](config-files.md#default-machine-for-new-seats), and here only with a stated reason; `--machine ID` never falls back, `--machine here` means this machine. `--json` lists `seats` with the machine of each, and `fallbackReason` when a seat meant for another machine started here. | [dispatch:35](../../bin/cli.mjs#L35); [bin/crew.mjs:46](../../bin/crew.mjs#L46) |
| `trantor open` | Open the project's orchestrator session in a hosted pane; routed through openOrchestrator. | [dispatch:36](../../bin/cli.mjs#L36); [bin/crew.mjs:158](../../bin/crew.mjs#L158) |
| `trantor herdr` | install/remove/status manages the login agent that keeps herdr available and restores opted-in orchestrators. | [dispatch:37](../../bin/cli.mjs#L37); [bin/herdr-agent.mjs:115](../../bin/herdr-agent.mjs#L115) |
| `trantor autonomy` | show/list prints resolved local dials; get reads one; set changes a project or --global default; json returns structured state. Dials include harness, baton, commit, push, deploy, swapDeadSeat, retryFailedTurn and directAgents (block, warn or allow a coding agent an orchestrator starts outside Trantor; inside an orchestrator or seat session set only takes block for it, the operator loosens it in Settings). checks on/off is per project and kept by the hub: a finished card's check runs on the seat's machine and a failure goes back to the seat. | [dispatch:38](../../bin/cli.mjs#L38); [bin/autonomy.mjs:20](../../bin/autonomy.mjs#L20) |
| `trantor agent-settings` | status lists launch preferences; set-enabled AGENT true/false changes availability; set-default AGENT/auto changes default selection. | [dispatch:39](../../bin/cli.mjs#L39); [bin/agent-settings.mjs:4](../../bin/agent-settings.mjs#L4) |
| `trantor adopt` | Resolve an existing terminal conversation and arrange to resume that session in Trantor; conversation identity is preserved rather than moving a live PTY. | [dispatch:40](../../bin/cli.mjs#L40); [bin/adopt.mjs:2](../../bin/adopt.mjs#L2) |
| `trantor integrate` | Collect seat work, merge and verify it, and push when autonomy permits; --dry-run rehearses the process. | [dispatch:41](../../bin/cli.mjs#L41); [bin/integrate.mjs:2](../../bin/integrate.mjs#L2) |
| `trantor review` | publish uploads committed seat diffs to the hub for hunk review; it does not merge or edit those files. | [dispatch:42](../../bin/cli.mjs#L42); [bin/review.mjs:2](../../bin/review.mjs#L2) |
| `trantor attribution` | Produce JSON code attribution using repository history and card assignees from the hub; supports --root, --project, --ref and --cache-dir. | [dispatch:43](../../bin/cli.mjs#L43); [bin/attribution.mjs:8](../../bin/attribution.mjs#L8) |
| `trantor harvest` | Record a seat-sha → main-sha receipt after manual landing, optionally --card N; sync uses that receipt. | [dispatch:44](../../bin/cli.mjs#L44); [bin/harvest.mjs:2](../../bin/harvest.mjs#L2) |
| `trantor sync` | Realign a seat branch using harvest receipts or equivalent patches; refuses unharvested commits. Optional seat name, --dry-run and --no-fetch. | [dispatch:45](../../bin/cli.mjs#L45); [bin/sync.mjs:2](../../bin/sync.mjs#L2) |
| `trantor down` | Stop the current project's crew. The implementation also accepts seat names and guarded --all --yes; teardown closes tracked resources. Treat it as an execution command, not a diagnostic. | [dispatch:46](../../bin/cli.mjs#L46); [bin/crew/state.mjs:143](../../bin/crew/state.mjs#L143) |
| `trantor swap` | Replace an existing seat's backend/spec and transfer its contracts through the crew swap implementation. | [dispatch:47](../../bin/cli.mjs#L47); [bin/crew.mjs:160](../../bin/crew.mjs#L160) |
| `trantor prune` | Remove dead crew-pane/window tracking rows without spawning replacements. | [dispatch:48](../../bin/cli.mjs#L48); [bin/crew.mjs:157](../../bin/crew.mjs#L157) |
| `trantor restore` | Reopen opted-in orchestrators after reboot; enable/disable PROJECT controls the opt-in, and --dry-run previews restore. | [dispatch:49](../../bin/cli.mjs#L49); [bin/crew/restore.mjs:1](../../bin/crew/restore.mjs#L1) |
| `trantor hub` | Without a recognized management verb, run the foreground hub (auth defaults to warn here). list prints routing; set PROJECT URL pins it; unset PROJECT removes a pin; timeouts [--since 1h] reads timeout diagnostics. | [dispatch:50](../../bin/cli.mjs#L50); [bin/cli.mjs:50](../../bin/cli.mjs#L50) |
| `trantor project` | Show project identity and hub provenance, or record an ID in .trantor/project.json. permissions NAME [ask/bypass] reads or changes the harness permission mode. | [dispatch:88](../../bin/cli.mjs#L88); [bin/cli.mjs:88](../../bin/cli.mjs#L88) |
| `trantor catchup` | Read board and recent Git history; optionally use available Scrooge to synthesize a project brief. | [dispatch:134](../../bin/cli.mjs#L134); [bin/catchup.mjs:2](../../bin/catchup.mjs#L2) |
| `trantor agents` | Read a session's subagent manifest from transcripts: tasks, returns and file survival. Accepts session ID, --since epochMs and --json. | [dispatch:135](../../bin/cli.mjs#L135); [bin/agents.mjs:2](../../bin/agents.mjs#L2) |
| `trantor gate` | go/nogo ID decides a conflicting edit gate. | [dispatch:136](../../bin/cli.mjs#L136); [bin/gate.mjs:13](../../bin/gate.mjs#L13) |
| `trantor gates` | List open project verification claims; --all includes resolved ones and --json changes formatting. | [dispatch:137](../../bin/cli.mjs#L137); [bin/gates.mjs:2](../../bin/gates.mjs#L2) |
| `trantor backfill` | Turn previously uncarded Git history into grouped board records; supports --since and --dry-run. | [dispatch:138](../../bin/cli.mjs#L138); [bin/git-backfill.mjs:2](../../bin/git-backfill.mjs#L2) |
| `trantor sweep` | Preview doing/testing cards idle beyond --older (default 30m); --yes moves selected stale work. | [dispatch:139](../../bin/cli.mjs#L139); [bin/sweep.mjs:2](../../bin/sweep.mjs#L2) |
| `trantor reconcile` | Ask Scrooge to classify stuck cards against Git and project memory; preview verdicts, then --yes applies board changes. | [dispatch:140](../../bin/cli.mjs#L140); [bin/reconcile.mjs:2](../../bin/reconcile.mjs#L2) |
| `trantor init-hooks` | Install a Git post-commit hook to run backfill; --uninstall removes the integration. | [dispatch:141](../../bin/cli.mjs#L141); [bin/init-hooks.mjs:2](../../bin/init-hooks.mjs#L2) |
| `trantor new` | Create or adopt a project checkout, seed PRD/CLAUDE.md and hooks, post its brief and first card, and select ask/bypass permissions. Supports --from, --brief, --dir and --adopt. `--start <kickoff file>` (a new project only, never an existing folder or a known name) also starts its orchestrator in Trantor with the file as first prompt; the kickoff may name input files, as absolute paths, for the new orchestrator to copy, so no second start is needed. Run from an agent's shell it always asks before acting and prints no pane handle. | [dispatch:142](../../bin/cli.mjs#L142); [bin/new.mjs:2](../../bin/new.mjs#L2) |
| `trantor genesis-kickoff` | Select the internal wake prompt from the checkout's brief and signed project board: blank-project work or brief-led kickoff. | [dispatch:143](../../bin/cli.mjs#L143); [bin/genesis-kickoff.mjs:2](../../bin/genesis-kickoff.mjs#L2) |
| `trantor balances` | Collect configured provider balances and detected CLI usage; normally publish snapshots to hubs. --no-push suppresses publication; --require-push requires project-hub acceptance. | [dispatch:144](../../bin/cli.mjs#L144); [bin/balances.mjs:35](../../bin/balances.mjs#L35) |
| `trantor balance` | Alias of `trantor balances`; accepts the same arguments and has the same effects. | [dispatch:144](../../bin/cli.mjs#L144); [bin/cli.mjs:144](../../bin/cli.mjs#L144) |
| `trantor credits` | Alias of `trantor balances`; accepts the same arguments and has the same effects. | [dispatch:144](../../bin/cli.mjs#L144); [bin/cli.mjs:144](../../bin/cli.mjs#L144) |
| `trantor capacity` | Read provider budgets/resets, burn, machines and seats from /capacity. If unavailable, reports local-only balance evidence. Supports versioned snapshots. | [dispatch:145](../../bin/cli.mjs#L145); [bin/capacity.mjs:2](../../bin/capacity.mjs#L2) |
| `trantor recost` | Recompute subagent notional costs from local transcripts and reseed board records; --dry-run previews the repair. | [dispatch:146](../../bin/cli.mjs#L146); [bin/recost.mjs:2](../../bin/recost.mjs#L2) |
| `trantor handoff` | Write a session handoff, open a successor conversation and close the current session after takeover. | [dispatch:147](../../bin/cli.mjs#L147); [bin/baton.mjs:2](../../bin/baton.mjs#L2) |
| `trantor takeover` | Move an existing terminal conversation through inventory, idle gate, graceful end, adoption and hosted opening; supports --force, --session and --dry-run. | [dispatch:148](../../bin/cli.mjs#L148); [bin/takeover.mjs:2](../../bin/takeover.mjs#L2) |
| `trantor claim` | Claim the pending handoff and print successor context. Supports --agent, --session, --transcript and --json; --recap verifies provider transcript evidence. | [dispatch](../../bin/cli.mjs); [bin/claim.mjs](../../bin/claim.mjs) |
| `trantor drill [--keep \| --mac]` | Run the end-to-end seams in a scratch project. `--keep` preserves it. `--mac` runs the [desktop candidate checks](release-and-deploy.md#exercise-the-candidate-before-signing) in a private home. | [bin/drill-surface.mjs](../../bin/drill-surface.mjs), [bin/drill-mac.mjs](../../bin/drill-mac.mjs) |
| `trantor summarize` | Generate card narratives from their threads and write them through /task/update; --dry previews, with project/limit/all selectors. | [dispatch:150](../../bin/cli.mjs#L150); [bin/summarize.mjs:2](../../bin/summarize.mjs#L2) |
| `trantor policy` | show hub autonomy levels/links; set PROJECT 1-4 changes level; link A B --reason records cross-project authorization; unlink removes it; check returns whether projects are linked or identical. | [dispatch:151](../../bin/cli.mjs#L151); [bin/policy.mjs:36](../../bin/policy.mjs#L36) |
| `trantor proposals` | List pending permission proposals (--all includes all states); approve, deny or revoke ID records an operator decision. deny requires --note. | [dispatch:152](../../bin/cli.mjs#L152); [bin/proposals.mjs:47](../../bin/proposals.mjs#L47) |
| `trantor proposal` | Alias of `trantor proposals`; accepts the same arguments and has the same effects. | [dispatch:152](../../bin/cli.mjs#L152); [bin/cli.mjs:152](../../bin/cli.mjs#L152) |
| `trantor inbox` | Peek this session's unread signed bus inbox; --all includes history; --consume advances delivery state; --json emits raw data. | [dispatch:153](../../bin/cli.mjs#L153); [bin/inbox.mjs:2](../../bin/inbox.mjs#L2) |
| `trantor duty` | up/down/status manages fleet duty and, on supported macOS hosts, the wake-nudge and balance collector companions; the wrapper forwards the duty options. | [dispatch:154](../../bin/cli.mjs#L154); [bin/wake-nudge.mjs:242](../../bin/wake-nudge.mjs#L242) |
| `trantor state` | show SEAT CARD renders working memory; validate checks/migrates schema; reset SEAT CARD --force removes derived state; gc previews old terminal-card sidecars and --apply removes them. | [dispatch:159](../../bin/cli.mjs#L159); [bin/state.mjs:4](../../bin/state.mjs#L4) |
| `trantor helper` | run --project NAME --label LABEL -- COMMAND opens a visible helper; list --project shows helpers; stop PANE closes one. | [dispatch:160](../../bin/cli.mjs#L160); [bin/helper.mjs:13](../../bin/helper.mjs#L13) |
| `trantor run` | Run one heavy command on the machine named by `--machine`, else the [default machine](config-files.md#default-machine-for-new-seats), else here; falls back to here only before anything started there, with the reason, and never for a named machine. The checkout's present files that git does not ignore are synced with rsync, environment files never. `--get PATH` (repeatable) brings results back, `--timeout 90s/30m/2h` limits the run (30m), `--env NAME` passes one variable by name, `--json` prints one result object on stdout and the command's output on stderr. The exit code is the command's own; 124 means the time limit, 130 Ctrl+C, 255 no answer from the machine any more, 2 wrong arguments, and 1 a named result that a successful command did not leave. See [run heavy jobs there](../guide/add-a-machine.md#run-heavy-jobs-there). | [bin/run.mjs](../../bin/run.mjs); [lib/run/runner.mjs](../../lib/run/runner.mjs) |
| `trantor term-run` | Run a command in a Terminal.app window (which holds the Accessibility/Screen Recording grants), capture its output, report its exit code, and close the window; macOS-only (exits 2 elsewhere). | [dispatch:245](../../bin/cli.mjs#L245); [bin/term-run.mjs:1](../../bin/term-run.mjs#L1) |
| `trantor extensions` | Lists the MCP servers, skills, plugins and marketplaces installed for Claude Code, Codex, Kimi Code and opencode on this machine (`--json`, `--project DIR`, `--health`), never printing secret values; `plugin enable|disable|install NAME@MKT` and `mcp add|remove|login NAME --harness claude --scope S` change them through Claude Code's own commands. | [bin/extensions.mjs](../../bin/extensions.mjs); [lib/extensions.mjs](../../lib/extensions.mjs) |
| `trantor seats` | status/list/ls reports declared local project seats; add/remove (rm) edits declarations; adopt imports pinned projects; up restores missing seats; login install/uninstall/status controls reboot recovery. | [dispatch:161](../../bin/cli.mjs#L161); [bin/seats.mjs:207](../../bin/seats.mjs#L207) |
| `trantor seat` | Alias of `trantor seats`; accepts the same arguments and has the same effects. | [dispatch:161](../../bin/cli.mjs#L161); [bin/cli.mjs:161](../../bin/cli.mjs#L161) |
| `trantor seat-why` | Explain a seat's local failure/liveness evidence without requiring a reachable hub; takes AGENT, optional --project and --json. | [dispatch:162](../../bin/cli.mjs#L162); [bin/seat-why.mjs:2](../../bin/seat-why.mjs#L2) |
| `trantor why` | Alias of `trantor seat-why`; accepts the same arguments and has the same effects. | [dispatch:162](../../bin/cli.mjs#L162); [bin/cli.mjs:162](../../bin/cli.mjs#L162) |
| `trantor seat-record` | Derive a project's seat record from cards, events and runner logs; --reset SEAT records forgiveness so earlier failures stop counting. | [dispatch:163](../../bin/cli.mjs#L163); [bin/seat-record.mjs:2](../../bin/seat-record.mjs#L2) |
| `trantor fitness` | Read up to 1,000 attempt records from the hub and aggregate model fitness; supports --project and --json. | [dispatch:164](../../bin/cli.mjs#L164); [bin/fitness.mjs:5](../../bin/fitness.mjs#L5) |
| `trantor telemetry` | ship resends this seat's turn log from its start; --all processes every telemetry JSONL. Reports stored/duplicates/dropped and fails when shipping fails. | [dispatch:165](../../bin/cli.mjs#L165); [bin/cli.mjs:165](../../bin/cli.mjs#L165) |
| `trantor orchestrate` | up starts a per-project mission runner with a periodic pulse (--every); down stops it; status reports it. | [dispatch:204](../../bin/cli.mjs#L204); [bin/orchestrate.mjs:2](../../bin/orchestrate.mjs#L2) |
| `trantor app` | status compares installed/latest; install/update downloads a release DMG (update relaunches). screenshot captures the UI; window manages size/focus/fullscreen; navigate, click, read, type and key control the running app over its socket. | [dispatch:205](../../bin/cli.mjs#L205); [bin/app.mjs:25](../../bin/app.mjs#L25) |
| `trantor patrol` | Report machine-wide crew resources; --reap removes dead tracking/stale artifacts, not live processes. | [dispatch:206](../../bin/cli.mjs#L206); [bin/patrol.mjs:2](../../bin/patrol.mjs#L2) |
| `trantor disk` | Report disk usage. Use `--clean` to reclaim eligible artifacts or `install` to schedule hourly launchd or systemd cleanup. | [dispatch:207](../../bin/cli.mjs#L207); [bin/disk.mjs:2](../../bin/disk.mjs#L2) |
| `trantor retire` | Preview unused orchestrator panes; --yes retires eligible ones. In-flight work or contracts keep a pane open regardless of age. | [dispatch:208](../../bin/cli.mjs#L208); [bin/retire.mjs:2](../../bin/retire.mjs#L2) |
| `trantor identity` | show [NAME] prints public identity; rotate [NAME] writes a newly generated human keypair to its local key file (default name human). Rotation is a local identity mutation, not automatic remote reenrollment. | [dispatch:209](../../bin/cli.mjs#L209); [bin/cli.mjs:209](../../bin/cli.mjs#L209) |
| `trantor invite` | --name NAME --scope PROJECT:ROLE asks the resolved hub for an owner-signed invite with a one-day TTL; prints an enroll token. NAME is required by the CLI but not included in the posted payload. | [dispatch:235](../../bin/cli.mjs#L235); [bin/cli.mjs:235](../../bin/cli.mjs#L235) |
| `trantor pair` | Mint a single-use companion pairing link (default approver across projects, ten minutes); --role owner, --sim, --tailnet and --json change scope/delivery/format. | [dispatch:254](../../bin/cli.mjs#L254); [bin/pair.mjs:2](../../bin/pair.mjs#L2) |
| `trantor enroll` | TOKEN creates/loads the human identity and signs enrollment. This branch reads the global url from ~/.agent-bus/config.json, otherwise localhost:4477; it does not call the project hub resolver. | [dispatch:255](../../bin/cli.mjs#L255); [bin/cli.mjs:255](../../bin/cli.mjs#L255) |
| `trantor enroll-service` | Linux with systemd: `install --group GROUP --projects A,B [--seats NAME,NAME]` runs the [enrolment service](../guide/add-a-machine.md#run-seats-under-an-ordinary-account) as the account that holds the owner key, so seats can run in another account without one. `status` exits 1 when it does not answer. `uninstall` removes it. install and uninstall need root. | [dispatch](../../bin/cli.mjs); [bin/enroll-service.mjs](../../bin/enroll-service.mjs); [lib/enroll-broker/service.mjs](../../lib/enroll-broker/service.mjs) |
| `trantor ui` | On macOS open /Applications/Trantor.app if installed; otherwise print the app-install instruction. | [dispatch:271](../../bin/cli.mjs#L271); [bin/cli.mjs:271](../../bin/cli.mjs#L271) |
| `trantor version` | Print the npm package version. | [dispatch:280](../../bin/cli.mjs#L280); [bin/cli.mjs:280](../../bin/cli.mjs#L280) |
| `trantor -v` | Alias of `trantor version`; accepts the same arguments and has the same effects. | [dispatch:280](../../bin/cli.mjs#L280); [bin/cli.mjs:280](../../bin/cli.mjs#L280) |
| `trantor --version` | Alias of `trantor version`; accepts the same arguments and has the same effects. | [dispatch:280](../../bin/cli.mjs#L280); [bin/cli.mjs:280](../../bin/cli.mjs#L280) |

## Shared worktree files

Seats link the main checkout’s `.env`, `.env.*`, and `node_modules` by default, at the root and in directories containing tracked project files (including `desktop`). Use `trantor config set sharedFiles clone` for independent copies, `off` to disable, or `link` for the default. The setting is registered in the shared config schema used by the CLI and desktop Settings; `trantor config unset sharedFiles` restores the default. A project can override the machine setting with `sharedFiles` (`link`, `clone`, or `off`) in its existing `.trantor/worktree.json`; an explicit project value wins.

A new `node_modules` link requires byte-identical `pnpm-lock.yaml` and/or `package-lock.json` in that directory in both checkouts. If either checkout has a lockfile the other lacks, any lockfile differs, or neither lockfile exists, linking is skipped and the reason is logged. Env links are unaffected. Existing seat paths are preserved even if locks subsequently change.

Clones preserve dependency symlinks, including pnpm’s relative store links; links to external packages still require those packages. Existing seat paths, including dangling symlinks, are kept on reuse; changing the setting affects only missing paths. Tracked files and env templates are skipped. Shared paths are excluded through Git’s local `info/exclude`; no env files or dependencies are committed. Explicit `provision` entries take precedence. In link mode, edits through a link also change the main checkout’s file.

## Source/help differences

`app` has window/input/read controls beyond the four actions shown by top-level help; its own parser lists them. Run `trantor disk install` again to replace a weekly or daily job with the hourly schedule. Sources: [bin/app.mjs:73](../../bin/app.mjs#L73), [lib/disk.mjs:748](../../lib/disk.mjs#L748), [bin/cli.mjs:345](../../bin/cli.mjs#L345).

`down` has a help parser and targeted teardown options in this revision. Crew operating rules may prohibit probing it, and older installed versions may behave differently; the inventory above was generated by reading source and did not invoke teardown. Source: [bin/crew/state.mjs:90](../../bin/crew/state.mjs#L90).

`hub` only intercepts `list`, `set`, `unset` and `timeouts`; other arguments reach hub startup. `enroll` uses the global config URL directly, while most project-aware commands use the shared resolver. Sources: [bin/cli.mjs:50](../../bin/cli.mjs#L50), [bin/cli.mjs:255](../../bin/cli.mjs#L255). See [configuration](config-files.md) for resolver precedence and [tests](tests.md) for the command-coverage check.

### Disk retention

Run `trantor disk --dry-run` first. Inspect the paths, owners and sizes before running `trantor disk --clean` or installing the hourly job. Scheduled cleanup uses the same policy. The legacy `--daily` and `--weekly` flags still work.

Declare build roots in the machine's `~/.agent-bus/config.json` under the owning project. Only declare directories dedicated to disposable builds. Each immediate child directory counts as one build. The newest directories by modification time stay. Files directly in the root stay too.

```json
{
  "diskProjects": {
    "demo": {
      "buildFolders": [{ "path": "/Users/example/demo-builds", "keepNewest": 3 }],
      "simulatorIds": []
    }
  }
}
```

Use absolute, non-overlapping real paths below your home directory and a positive integer for `keepNewest`. Only listed simulator UUIDs that are shut down and unavailable qualify. The cleaner skips dirty or unreadable repositories, nested repositories, active builds and live worktrees. Trantor cargo targets, finished scratch worktrees registered to the Trantor checkout, and seat outputs expire after two days. The runner also checks its own outputs at turn end. Below 100 GB free the cleaner doubles the default directory scan budget and reclaims the largest eligible outputs first. It never removes a seat worktree, regardless of age or free space.

Each scheduled run records folder sizes in `disk-growth.json` in the bus directory. Once a daily baseline exists, increases over 20 GB per day go to the live seat or the project's live orchestrator. Below 50 GB free the cleaner sends a desktop notification and alerts live orchestrators with the fastest growing folders. Before a growth measurement exists it lists the largest measured folders. Alerts repeat every six hours while space stays low.

### Idle seats

The default idle window is two hours. Configure `seatRetirement.idleHours` in machine config or set it to zero to disable retirement. An active turn, an owed request, an exhaustion or budget hold, and the project's keep list protect a seat. A testing or blocked card alone does not hold a runner. Doing cards have a six-hour grace period.

Before stopping, the runner checks its inbox and records any changes on a unique `park/` branch. Its card note and feed message include the exact recovery command. Use `trantor up <seat>` to start the runner again. To recover saved edits in the seat worktree, run `git stash apply --index <park-branch>`. This restores the staging area and untracked files as well as tracked edits. The park branch remains available.
