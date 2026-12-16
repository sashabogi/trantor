# Capture hand-off (#16462)

Contract: Crebral Capture `docs/TDD.md`, section E, commit `1eee291`.
Base reproduction at `836b121d`: `node bin/cli.mjs capture-handoff --version --json`
prints generic CLI help instead of schema capabilities. `/task` and `/send` have no
capture-key retry support.

Implementation uses the existing local project discovery and signed hub requests.
The hub retains capture-key receipts in `projectMeta`, which both JSON and Postgres
stores already persist, independently of trimmed tasks/messages and inbox reads.
The source bundle owns `handoff.json` and `handoff.lock`; copies exclude these,
dropped drafts, and deleted screenshots. SHA-256 revisions bind filed ticket bytes.

Validation: dedicated root tests use schemas/fixtures and the one-hour bundle from
the pinned upstream commit. The orchestrator owns the full integration suite.
