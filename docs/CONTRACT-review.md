# Contract: per-hunk review (Mixed mode)

Card #14621. Operator decision 2026-12-01: all-or-nothing. Approving hunks never lands anything by itself; a seat's work lands only through `trantor integrate`, whole, once every hunk of its current diff is approved. Code that contradicts this file is the bug.

## Terms
- Review: one per (project, seat). It covers the seat branch's diff against the merge base with the project's integration branch (the branch `trantor integrate` merges into).
- Hunk id: sha256(path + "\n" + hunk body), where the body is the +/-/context lines only, without the @@ line numbers. A hunk that moves but keeps its text keeps its id. A hunk whose text changes gets a new id.
- Decision: approve, reject (with a note) or ask (with a question). It's stored per hunk id, with who decided and when.

## Rules
1. The hub owns the decisions. The desktop and the CLI read and write them through the hub, never a local file.
2. A changed hunk loses its decision. The review is recomputed from the seat's current tip. Decisions whose hunk id is no longer in the diff are dropped, and the new hunk shows pending.
3. Reject and Ask go to the seat. A reject sends the seat a contract message naming the card, file, hunk and note. An ask uses the ask primitive. Neither one merges, reverts or edits anything.
4. Approved means every hunk is approved at one tip. The review records approvedTip = the seat's tip sha at the moment the last pending hunk was approved. Any new seat commit clears it.
5. Integrate respects the review. For a project with Mixed review on, `trantor integrate` merges a seat only when its current tip equals its approvedTip; other seats are skipped with the reason printed. No new git path, no partial apply. (NOT in #14628.)
6. Stage, Unstage and Discard are git actions, not decisions. Changing layout or mode never approves, applies or clears anything.

## Surface
- Hub: read a review (hunks with ids, decisions, approvedTip, pending count) and write one decision. Signed writes. A write for a hunk id not in the current diff returns 409 with the current review.
- Desktop: Mixed uses the Developer layout; disabled until the hub endpoints and the e2e test exist. (NOT in #14628.)

## Gate
An e2e test drives a real seat worktree against a real hub: approve 2 of 3, integrate merges nothing; approve the third, it merges with a harvest receipt; commit a change to an approved hunk, it goes pending and approvedTip clears. (#14628 covers the hub half: decisions, approvedTip, clearing, 409.)
