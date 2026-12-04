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
  Ask, plus "Next pending" across seats. It publishes each seat's diff by running
  `trantor review publish` from the project checkout, the same snapshot code integrate uses.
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

## Hub API

Snapshot clarification for #14628: the hub runs no git. A client next to the checkout publishes the current diff. A new commit invalidates the hub's approval when its snapshot arrives.

All endpoints use the hub's existing signature and project-scope checks. Snapshots require write scope; decisions require approver scope (owner also qualifies); reads require read scope. Attribution comes from the signer. An optional `by` must match the signer (required when running a development hub with authentication off).

### Snapshot

`POST /review/snapshot` accepts `{project, seat, tip, base, hunks: [{id, path, body}]}`. `tip` and `base` are full commit hashes. `seat` accepts either the persona or `persona:project`; both resolve to the same review. The hub validates every hunk id as SHA-256 of `path + "\n" + body`; a mismatch returns 400 without changing the review. Bodies contain only added, removed and context lines.

`gitReviewSnapshot(repo, {project, seat, base, tip = "HEAD"})` from `lib/review-hunks.mjs` resolves the client's refs, finds their merge base, and reads the committed diff. The caller supplies the integration branch as `base`. Returned `base` is the merge-base hash. The helper uses three context lines and includes a trailing newline in each hunk body; headers and no-newline markers are excluded. Binary and metadata-only changes raise an explicit unsupported-change error so the client cannot silently publish an incomplete review. It never stages, commits or merges.

### Read

`GET /review?project=<project>&seat=<seat>` returns `{project, seat, tip, base, hunks, pendingCount, approvedTip, reapprove}`. Each hunk adds `decision`, initially `null`, then `{action, by, at, note?, question?}`. `at` is epoch milliseconds. `pendingCount` counts hunks not approved, including rejected and questioned hunks. No published snapshot returns 404.

### Decision

`POST /review/decision` accepts `{project, seat, tip, id, decision}` where `decision` is `approve`, `reject`, or `ask`. Reject also requires `{card, note}`; Ask requires `{card, question}`. The card must belong to the reviewed project and seat. Reject sends a contract naming the card, path, hunk id/body and note. Ask sends through the same primitive as `/send`: it blocks the card, and a reply referencing that message resumes the card. An answer does not approve the hunk.

Successful writes return the current review directly. A decision with an outdated tip or absent hunk id returns `409 {error: "stale review", review}`. Decisions for unchanged hunk ids survive snapshots; absent ids are dropped. The final approval sets `approvedTip` to the snapshot's tip. A different tip clears it even when all hunk ids remain unchanged; an explicit approval at the new tip is required to set it again. The response sets `reapprove: true` when `pendingCount === 0` and `approvedTip === null`. Approving any unchanged hunk at the current tip restores `approvedTip` and clears `reapprove`. A repeated identical snapshot preserves approval.

### Persistence and validation

Reviews live at `projectMeta[project].reviews = {version: 1, seats: {...}}`, using the existing JSON and Postgres project-metadata persistence. The idempotent boot migration adds this store to existing projects while preserving their other metadata; new projects initialize it on their first snapshot.

Run `node test/hub/test-review.mjs`. It creates a real git repository and seat worktree, exercises a signed real hub, restarts it to verify persistence, and stops both hub processes before removing the fixture. Full root-suite integration remains the orchestrator's gate.
