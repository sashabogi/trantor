# Hub review API

Implements rules 1–4 of [CONTRACT-review.md](CONTRACT-review.md), with the snapshot clarification for #14628: the hub runs no git. A client next to the checkout publishes the current diff. A new commit invalidates the hub's approval when its snapshot arrives.

All endpoints use the hub's existing signature and project-scope checks. Writes require write scope; reads require read scope. Attribution comes from the signer. An optional `by` must match the signer (required when running a development hub with authentication off).

## Snapshot

`POST /review/snapshot` accepts `{project, seat, tip, base, hunks: [{id, path, body}]}`. `tip` and `base` are full commit hashes. `seat` accepts either the persona or `persona:project`; both resolve to the same review. The hub validates every hunk id as SHA-256 of `path + "\n" + body`; a mismatch returns 400 without changing the review. Bodies contain only added, removed and context lines.

`gitReviewSnapshot(repo, {project, seat, base, tip = "HEAD"})` from `lib/review-hunks.mjs` resolves the client's refs, finds their merge base, and reads the committed diff. The caller supplies the integration branch as `base`. Returned `base` is the merge-base hash. The helper uses three context lines and includes a trailing newline in each hunk body; headers and no-newline markers are excluded. Binary and metadata-only changes raise an explicit unsupported-change error so the client cannot silently publish an incomplete review. It never stages, commits or merges.

## Read

`GET /review?project=<project>&seat=<seat>` returns `{project, seat, tip, base, hunks, pendingCount, approvedTip}`. Each hunk adds `decision`, initially `null`, then `{action, by, at, note?, question?}`. `at` is epoch milliseconds. `pendingCount` counts hunks not approved, including rejected and questioned hunks. No published snapshot returns 404.

## Decision

`POST /review/decision` accepts `{project, seat, tip, id, decision}` where `decision` is `approve`, `reject`, or `ask`. Reject also requires `{card, note}`; Ask requires `{card, question}`. The card must belong to the reviewed project and seat. Reject sends a contract naming the card, path, hunk id/body and note. Ask sends through the same primitive as `/send`: it blocks the card, and a reply referencing that message resumes the card. An answer does not approve the hunk.

Successful writes return the current review directly. A decision with an outdated tip or absent hunk id returns `409 {error: "stale review", review}`. Decisions for unchanged hunk ids survive snapshots; absent ids are dropped. The final approval sets `approvedTip` to the snapshot's tip. A different tip clears it even when all hunk ids remain unchanged; an explicit approval at the new tip is required to set it again. A repeated identical snapshot preserves approval.

## Persistence and validation

Reviews live at `projectMeta[project].reviews = {version: 1, seats: {...}}`, using the existing JSON and Postgres project-metadata persistence. The idempotent boot migration adds this store to existing projects while preserving their other metadata; new projects initialize it on their first snapshot.

Run `node test/hub/test-review.mjs`. It creates a real git repository and seat worktree, exercises a signed real hub, restarts it to verify persistence, and stops both hub processes before removing the fixture. Full root-suite integration remains the orchestrator's gate.
