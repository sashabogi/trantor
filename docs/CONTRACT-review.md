# Contract: per-hunk review (Mixed mode)

Card #14621. Operator decision 2026-12-01: **all-or-nothing**. Approving hunks never lands
anything by itself; a seat's work lands only through `trantor integrate`, whole, once every hunk
of its current diff is approved. Code that contradicts this file is the bug.

## Terms

- **Review**: one per (project, seat). It covers the seat branch's diff against the merge base
  with the project's integration branch (the branch `trantor integrate` merges into).
- **Hunk id**: `sha256(path + "\n" + hunk body)`, where the body is the `+`/`-`/context lines
  only, without the `@@` line numbers. A hunk that moves but keeps its text keeps its id. A hunk
  whose text changes gets a new id.
- **Decision**: `approve`, `reject` (with a note) or `ask` (with a question). It's stored per hunk
  id, with who decided and when.

## Rules

1. **The hub owns the decisions.** The desktop and the CLI read and write them through the hub,
   never a local file, so the phone and a second Mac see the same review.
2. **A changed hunk loses its decision.** The review is recomputed from the seat's current tip.
   Decisions whose hunk id is no longer in the diff are dropped, and the new hunk shows pending.
3. **Reject and Ask go to the seat.** A reject sends the seat a contract message naming the card,
   file, hunk and note. An ask uses the ask primitive (`relay_ask`). Neither one merges, reverts
   or edits anything. The seat revises on its own branch, and rule 2 does the rest.
4. **Approved means every hunk is approved at one tip.** The review records `approvedTip` = the
   seat's tip sha at the moment the last pending hunk was approved. Any new seat commit clears it.
5. **Integrate respects the review.** For a project with Mixed review on, `trantor integrate`
   merges a seat only when the seat's current tip equals its `approvedTip`. Other seats are
   skipped with the reason printed ("codex-8: 2 of 5 hunks pending"). The merge and the harvest
   receipt are the ones integrate already does; there is no new git path and no partial apply.
6. **Stage, Unstage and Discard are git actions, not decisions.** Changing layout or mode never
   approves, applies or clears anything.

## Surface

- Hub: read a review (hunks with ids, decisions, `approvedTip`, pending count) and write one
  decision. Writes are signed like every other hub write. A write for a hunk id that isn't in the
  current diff returns 409 with the current review.
- Desktop: Mixed uses the Developer layout (artboard 30, D). Per hunk it shows Approve, Reject and
  Ask, plus "Next pending" across seats. Mixed stays disabled until the hub endpoints and the
  end-to-end test below exist.
- CLI: `trantor integrate` prints why each seat merged or was skipped.

## Gate

An end-to-end test drives a real seat worktree against a real hub: approve two of three hunks,
then integrate (nothing merges). Approve the third, then integrate (the branch merges and a
harvest receipt is written). Commit a change to one approved hunk, then confirm that hunk is
pending again and `approvedTip` is cleared.

## Drill

On the installed app: switch to Mixed, open a seat with pending hunks, approve all but one, then
run `trantor integrate` and see the seat skipped with its pending count. Approve the last hunk,
run integrate again and see it merge.
