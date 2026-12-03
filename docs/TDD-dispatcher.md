# TDD: Dispatcher

Card #14659. Design for review; no dispatcher rollout is authorized by this document.

Requirements: `docs/PRD-dispatcher.md` at
`d318bc4d5a5b74e74b3786c5e88d25a1e58f66bd` on `wave7`, accepted by the
operator on PRD card #14650 with the carried items recorded on #14659.
Implementation inventory checked at `2812c6e0` on `wave7`; discovery's accepted
legacy-view repair is `2d994552`. Author worktree contains the supplied base
`9a2e2bd766b3d8337d8db13a0daa796d120fa92a`.

## Research checkpoint

The implementation will retain collectors, a pure versioned planner, and a durable
executor as separate parts. Existing discovery, capacity, telemetry, fitness and
canary code remain the starting point, not disposable prototypes.

Source inspection established two incomplete requirements behind the PRD's
“built” labels. `lib/capacity.mjs` currently merges budgets by provider and reports
turn/token burn, not crew-seat dollar spend. `lib/fitness.mjs` currently counts
`completed`, `asked` and `blocked` as successes without independent acceptance.
Account-level admission and verified-outcome fitness therefore require explicit
build packages. The presence watchdog exists but uses a 60-second default; lease
renewal requires an attempt-bound adapter heartbeat at 30 seconds.

The completed design must specify persistent multi-window reservations, unknown
budget refusal, exclusive resources, confirmed execution stop before release,
accepted no-diff work, recovery probes, and policy promotion/rollback drills.
