# Git control contract (per-mode landing policy)

Card #14728. Operator ruling 2026-12-04: the mode decides who may change the operator's checkout,
and Settings can override each mode. Today every mode shows the same source-control sidebar, and git
work lands on its own: the orchestrator merges seat branches into the operator's checkout, seats
commit, and `trantor integrate` runs. Code that contradicts this document is the bug.

## Terms

- **Operator's checkout**: the project directory the operator opened (`trantor` here, on `wave7`).
  The operator owns it.
- **Seat worktree**: a crew seat's own worktree. Seats always commit there, in every mode; that
  never touches the operator's checkout.
- **Integration worktree**: the orchestrator's own worktree, where it merges and gates seat work.
  It is not the operator's checkout.
- **Land**: any change to the operator's checkout's branch or working tree made by anyone but the
  operator: merge, commit, checkout, reset, pull, stash, or a push of that branch.

## Policy

| Action | Orchestrator | Mixed | Developer |
|---|---|---|---|
| Seat commits in its own worktree | auto | auto | auto |
| Orchestrator merges and gates in its integration worktree | auto | auto | auto |
| Land a seat's work in the operator's checkout | auto | only when every hunk is approved at the tip (docs/CONTRACT-review.md) | only on the operator's click |
| Push the operator's branch | per autonomy `push` | operator's click | operator's click |
| `trantor integrate` landing step | auto | gated by review | refuses with "Developer mode: land from the sidebar" |

Settings, Source control, holds one override per mode for each row except the first two. An override
can only make a mode stricter or looser on purpose, and is shown next to the mode switch while it is
in effect. The hub stores the effective policy per project: `GET/PUT /projects/:p/git-policy`
(`{ mode, overrides, effective, revision, updatedBy }`); the desktop writes the mode when it changes;
the CLI, runner and orchestrator read it. An unknown or unreachable policy means Developer (the
strictest), never auto.

## Enforcement

1. `lib/integrate.mjs` mergeSeat, and every CLI path that lands, checks the effective policy first.
   A refusal names the mode and the action that would land it.
2. The operator's checkout gets a Trantor-managed `reference-transaction` hook (git 2.28+). In the
   prepared state it aborts any ref update (fast-forward or merge commit, commit, reset, HEAD moving to
   another branch) when the policy is click-only and the actor carries an agent identity
   (`TRANTOR_AGENT_IDENTITY` or `RELAY_SESSION`, set by runners and the orchestrator's shell). It reads
   a local policy cache kept fresh from the hub; a missing or stale cache means strict, for agents
   only. The operator's own shell carries no agent identity and is never blocked. Working-tree-only
   changes are refused at the source (integrate, the orchestrator), not by the hook.
3. The orchestrator integrates in its integration worktree and lands only through the gated path,
   never with a raw `git merge` in the operator's checkout.

## Sidebar per mode

- **Orchestrator**: an activity view. Landed (collapsed rows, #14721), seats with live status
  (#14707), CI state. No staging controls.
- **Mixed**: review first. Seats with pending hunks and their counts at the top, then Landed.
- **Developer**: manual git. Stage and unstage per file and per hunk, commit (message box, amend),
  branch create and switch, fetch, pull, push, stash, a "Land seat" button per seat, and GitHub:
  create a PR, PR status and checks for the branch, open a failed check's log (via `gh`). Nothing
  runs without a click. Destructive actions (reset, force push, rebase) stay in the terminal.

## Drill

Installed app, Developer mode: a seat finishes and the orchestrator integrates it. The operator's
checkout does not change, and the seat's row offers "Land". Clicking Land merges it. Switching to
Orchestrator mode lands the next seat on its own. In Mixed mode a seat lands only after its last
hunk is approved.
