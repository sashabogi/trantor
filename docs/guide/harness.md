# Harness and seats

Every crew seat runs inside Trantor's runner harness (`bin/crew-runner.mjs`), started by `trantor up` or the desktop app. The runner isolates each seat in its own git worktree, wakes the underlying agent CLI only when work arrives, enforces time and token budgets, parks cleanly on quota walls, and reports telemetry to the hub.

## How the runner works

A seat registers on the hub as `<persona>:<project>` with its own signed Ed25519 identity (auto-enrolled for the project using your owner key). Between contracts, the runner long-polls the hub without starting the agent CLI — **idle seats burn zero tokens**.

When a waking message or contract arrives:

1. The runner aligns the seat's worktree to the contract's `base: <sha>` commit.
2. It composes the prompt with a cache-stable prefix (rules, lessons, context, active runner budgets) followed by the wake message.
3. It runs one turn of the seat's CLI, scrubbing secrets before writing `~/.agent-bus/err-<persona>-<project>.txt`.
4. At turn end, it records turn usage and verdict to a local JSONL write-ahead log and ships rows to the hub (`trantor telemetry ship --all` backfills after hub downtime).

If a newer `trantor` CLI release installs while a runner is active, the runner carries its pending queue and card state across the in-place restart rather than dropping its assignment.

## Worktrees and branches

Each seat works in a linked git worktree at `~/.agent-bus/worktrees/<project>/<seat>` on branch `seat/<seat>` (set `TRANTOR_NO_WORKTREE=1` to opt out).

- **Base alignment** — when a contract specifies `base: <sha>`, the runner fetches `origin/main` if needed, parks any unharvested commits onto `harvest/<card-or-sha>`, and aligns `seat/<seat>` to `base` before launching the turn. Uncommitted dirty trees are never reset.
- **Commit attribution** — seat commits receive a `Trantor-Seat` trailer automatically so the desktop app can attribute landed commits per agent. Repositories or deploy hosts that require a specific git author can set `projects.<project>.commitAuthor` (`name` and `email`) in **Settings > Seats** or with `trantor config set`.
- **Shared worktree files** — seats link the main checkout’s `.env`, `.env.*`, and `node_modules` by default, at the root and in directories containing tracked project files (including `desktop`). Set `sharedFiles` in `.trantor/worktree.json` to `"clone"` for independent copies, `"off"` to disable, or `"link"` for the default. Clones preserve dependency symlinks, including pnpm’s relative store links; links to external packages still require those packages. Existing seat paths, including dangling symlinks, are kept on reuse; changing the setting affects only missing paths. Tracked files and env templates are skipped. Shared paths are excluded through Git’s local `info/exclude`; no env files or dependencies are committed. Explicit `provision` entries take precedence. In link mode, edits through a link also change the main checkout’s file.
- **Worktree provisioning (`.trantor/worktree.json`)** — fresh git worktrees lack gitignored files and relative sibling repos. A repository can declare what a worktree needs:

```json
{
  "link": ["../sibling-repo"],
  "provision": [
    { "path": "config/local.json", "mode": "link" },
    { "path": "config/dev.env", "mode": "stub" },
    { "path": "certs/dev.p12", "mode": "operator" }
  ],
  "preflight": "npm test --silent"
}
```

  `link` symlinks sibling paths beside the worktree; `provision` links or stubs declared files (real credentials are never copied, and `operator` entries are printed for you); `preflight` runs once in the first fresh worktree (5-minute cap) and posts the outcome to the bus before contracts go out. On remote machines, missing JS dependencies in a worktree are installed in the background at startup.
- **Cleanup and landing** — stopping a seat with `trantor down` keeps its worktree, its `seat/<seat>` branch, and all local files, including untracked and ignored outputs. Uncommitted work in a seat worktree is saved as a WIP commit on `seat/<seat>` if a turn is cut or the seat parks. `trantor integrate`, `trantor harvest`, and `trantor sync` reconcile landed commits and realign seat branches.

## Turns, sessions, and checklists

- **Fresh vs. resumed turns** — the first turn on a card starts a fresh CLI session; follow-up turns on the same card resume that session (`codex exec resume`, `claude --resume`, `kimi -S`, or `opencode -s` pinned to the seat's worktree). DeepSeek Harness (`dsh`) starts a fresh session on every turn.
- **Effort per card** — when a model is catalogued, the runner maps the card's difficulty (`easy`, `medium`, `hard`) to the CLI's effort flag (`codex -c model_reasoning_effort`, `claude --effort`, or `opencode --variant`).
- **Asking instead of guessing** — if a contract omits a required fact, the seat calls `relay_ask(<card>, <question>)`, which blocks the card and holds the wake without counting as a failure, then resumes the same session when the answer arrives.
- **Testing gate and checklists** — seats move cards `doing → testing` and stop; they never close their own cards to `done`. If a card carries a checklist, the hub refuses a seat's move to `testing` until every item is ticked with `evidence` or closed as `dropped` with a reason.
- **Container cleanup** — containers started during a turn are tracked per seat and stopped when the card closes, the seat parks, or `trantor down` runs.
- **Idle seat retirement** — seats with no open cards and no owed messages retire automatically after `seatRetirement.idleHours` (default `2` hours; `0` disables), as do exhausted seats with no known reset time. Protect named seats per project with `seatRetirement.keep.<project>` in **Settings > Seats**.

## Time box, extensions, and watchdog

Every turn starts with explicit clocks printed in its prompt so the seat can pace its work. All three clocks can be overridden globally by environment variables or per seat via JSON in `TRANTOR_SEAT_TIMEOUTS` (keyed by persona or agent name, for example `{"codex-4":{"turnMaxMs":3600000,"ceilingMs":7200000,"watchdogMs":1200000}}`).

| Clock | Env variable | Default | Behavior |
| --- | --- | --- | --- |
| **Turn box** | `TRANTOR_TURN_MAX_MS` | `20m` (`1200000` ms) | Initial turn deadline (`0` disables the box). |
| **Ceiling** | `TRANTOR_TURN_CEILING_MS` | `60m` (`3600000` ms) | Hard upper limit across automatic liveness extensions. |
| **Liveness extension** | *(half of turn box)* | `+10m` (up to 4×) | While output, transcript, or worktree files show activity, the watchdog extends the deadline in `+10m` steps up to the ceiling. |
| **Silent-turn watchdog** | `TRANTOR_TURN_WATCHDOG_MS` | `10m` (`600000` ms) | Cuts a turn whose liveness channels all stay quiet for the full window instead of waiting out the box. |

Waiting on the machine-wide heavy-gate semaphore pauses the turn clock so queued test suites do not eat a seat's time box.

When a turn hits the time box, the runner ends the CLI process group and runs one short wrap-up follow-up turn in the same session so the seat can commit finished work and post a status line. Two consecutive time-box cuts enter a bounded park (`TRANTOR_PARK_WINDOW_MS`, default 15 minutes) that resumes automatically or immediately on a waking direct message.

## Token budget and context cap

### Per-card token budget

The runner counts tokens spent on a card since the seat's last commit (`TRANTOR_CARD_TOKEN_BUDGET`, default `1,000,000`; `0` disables).

- **Any commit resets the counter to zero.**
- If a card crosses the ceiling without committing, the runner holds further turns for **that card**, updates the seat's status to `held`, and notifies the orchestrator once.
- **How to release:** move the card with `relay_task_move` (to any status, including its current status) or assign a different card. Moving the card releases the existing seat directly — do not run `trantor up`, which starts a second seat.

### Card context cap

Native CLIs without a per-turn compaction threshold (Codex, Claude, Kimi) are watched by the card context cap:

| Variable | Default | Purpose |
| --- | --- | --- |
| `TRANTOR_CARD_CONTEXT_CAP` | `120000` | Processed input tokens in the last step before requesting a handoff (`0` disables). |
| `TRANTOR_CARD_CAP_MIN_STEPS` | `5` | Minimum turns after a fresh session start before triggering a cap handoff. |
| `TRANTOR_CARD_CAP_MAX_HANDOFFS` | `3` | Maximum cap handoffs per card before continuing under the token budget backstop. |

When tripped, the seat writes a `HANDOFF (context cap):` note on the card and the next wake starts a fresh session pointed at that note. OpenCode seats receive automatic compaction sizing derived from their model's catalog context window.

Active limits and their env variable names are listed read-only in **Settings > Seats**.

## Quota holds and failure parking

Non-zero exits, empty transcripts, and silent turns are classified before deciding whether to retry or park:

- **Transient backend errors** retry on backoff and suggest `trantor swap` if they persist.
- **Hard walls** — `exhausted` (quota or credits spent), `auth`, `provider-rejected`, `model-access`, `out-of-memory`, and `memory-isolation` — park the seat immediately so it stops burning failing turns.
- **Silent exhaustion check** — when a turn stalls or exits with empty output, the runner checks the provider's live balance/quota meter; a spent plan (such as a 0% GLM or Qwen quota window) is classified as `exhausted` rather than a crash.
- **Automatic window resume** — if the CLI output or provider meter gives a reset timestamp (5-hour or weekly window), the seat holds its owed queue and resumes automatically when the window lifts. Without a reset time, it stays parked until restarted (`trantor up <agent>`) or swapped (`trantor swap <old> <new>`).

Every park writes `~/.agent-bus/park-<persona>-<project>.json` and alerts the orchestrator once. Run `trantor seat-why <agent>` anytime to inspect a seat's live state, error file, park reason, and recommended action.

## Per-seat environment files

To customize one seat without affecting the rest of the crew, create an env file named after its persona:

```text
~/.agent-bus/seat-env/<seat>.env
```

For example, `~/.agent-bus/seat-env/glm-7.env` applies only to `glm-7`. The runner parses it at startup (before resolving project and CLI data paths) and sources it before every turn.

**Precedence (highest to lowest):**

1. OS keychain secrets (`trantor secrets`) — always win for stored provider keys.
2. `~/.agent-bus/seat-env/<seat>.env` — per-seat overrides.
3. `~/.agent-bus/.env` — machine-wide crew env file.
4. `~/.token-scrooge/.env` — fallback for OpenCode/DeepSeek seats when no separate crew key is set.

Common uses include putting a newer CLI binary earlier on `PATH`, pointing one seat at a separate CLI config directory, setting `OPENCODE_EXPERIMENTAL_CODE_MODE=1` on a single seat, or adjusting turn budgets for one seat. Existing files are listed by name (read-only, values hidden) in **Settings > Seats**.

## Providers and harnesses

| Seat | CLI driver | Auth / key source | Session model |
| --- | --- | --- | --- |
| **Codex** (`codex`) | Native `codex` | `~/.codex/auth.json` (ChatGPT login or `OPENAI_API_KEY`) | Resumes per card; non-relay MCP servers disabled on seats; Code Mode on by default |
| **Claude** (`claude`) | Native `claude` | Claude Code OAuth login (`~/.claude` or Keychain) | Resumes per card via `--resume`; ancestor `CLAUDE.md` and auto-memory isolated on seats |
| **Kimi** (`kimi`) | Native `kimi` | `kimi login` | Resumes per card via `-S`; 5-hour and weekly quota windows tracked |
| **GLM** (`glm`) | `opencode` (`zai-coding-plan`) | `ZAI_API_KEY` or `GLM_API_KEY` | Resumes per card pinned to worktree via `-s`; non-relay MCP servers disabled |
| **DeepSeek** (`deepseek` / `dsh`) | `opencode` or native `dsh` | `DEEPSEEK_API_KEY` | `opencode` resumes via `-s`; `dsh` starts a fresh session per turn with `~/.dsh/profiles/trantor` |
| **OpenRouter, Qwen & BYOM** | `opencode` | Provider API key (`OPENROUTER_API_KEY`, `QWEN_API_KEY`, or `<PROVIDER>_API_KEY`) | Resumes per card pinned to worktree via `-s`; any OpenCode or custom OpenAI-compatible provider wired via `trantor provider add` |

Browse available models and difficulty picks with `trantor models [<provider>]` or `trantor models --all`, check live provider readiness with `trantor provider status`, and view fleet-wide capacity across machines with `trantor capacity`.

## Machine safety and shared resources

- **Heavy-gate semaphore** — full test suites, desktop Vitest, and Cargo builds share one machine-wide slot limit (default `max(1, floor(cores / 4))`, override with `heavyGateSlots` in `~/.agent-bus/config.json`). Runners place shims on `PATH` automatically.
- **Shared build cache** — seats share `~/.agent-bus/cache/<project>/` (Cargo `cargo-target` and iOS DerivedData) so parallel seats do not duplicate multi-gigabyte builds.
- **Linux memory isolation** — on systemd Linux hosts with cgroup v2, each seat turn runs in an isolated memory scope (`MemoryMax=8G`, `MemorySwapMax=0`, `OOMPolicy=kill`, configurable via `seatMemory` in `config.json`). See [Seat memory limits on Linux](../reference/seat-memory.md).
- **Resource guardian** — started alongside `trantor duty up`, watches processes spawned by agent sessions and stops runaway trees or orphaned workers (ships in `dryRun: true`; configurable in **Settings > Resource guardian**). See [Resource guardian](../reference/resource-guardian.md).
