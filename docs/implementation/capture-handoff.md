# Capture hand-off (#16462)

Contract: Crebral Capture `docs/TDD.md`, section E, commit
`1eee29154caf73d7f8b6384b670d8845a959edb2`. Base reproduction at `836b121d`:
`node bin/cli.mjs capture-handoff --version --json` printed generic CLI help.
The base `/task` and `/send` routes had no capture-key retry support.

```
trantor capture-handoff --version --json
trantor capture-handoff --list --json
trantor capture-handoff <project> <bundle-path> --json
```

The command discovers local checkouts through Trantor's existing project config,
validates the pinned schemas and citations before mutation, and copies the bundle
to `<checkout>/.capture/<session-id>`. Dropped drafts, deleted shots, locks and
receipts are excluded. Retrying replaces the snapshot so deleted files do not linger.
`.capture/` is added once to the common Git directory's `info/exclude`, including
when the checkout is a linked worktree.

The source bundle owns `handoff.json` and `handoff.lock`. Receipts use the upstream
schema: project, tickets keyed by id with SHA-256 revision/card/state, and message
state/id. Each request is preceded by an atomic pending receipt, then followed by
an atomic done receipt. The lock publishes its owner atomically and refuses live
owners; retries reclaim dead local owners. A foreign-host or malformed lock requires
operator inspection. The command never changes the receipt's project or refiles an
edited submitted ticket.

Each `/task` note starts with `capture:<ticket-id>` and carries the complete draft,
bundle path and drill. Capture notes have a 256 KiB limit; oversized drafts are
reported before filing instead of silently truncated. `/send` carries
`key: capture:<session-id>` and `kind: delivery`, addressed to the registered project
orchestrator. The hub retains first card/message ids for 30 days in `projectMeta`,
which both JSON and Postgres stores persist independently of trimmed task/message
records and inbox delivery cursors. Capture-key lookups do not extend the window.

The CLI uses the current crew identity when RELAY_SESSION is set. App invocations
use an existing authorized human identity via `resolveProjectSigner`; no new identity
is enrolled. If no orchestrator is registered, cards remain in the receipt and the
message stays pending for retry. Exit codes are 0 complete, 2 partial, and 1 nothing
submitted. JSON output includes each ticket's card, revision and state, message state,
and errors.

Dedicated validation: `node test/capture/test-capture-handoff.mjs` exercises upstream
valid/invalid fixtures and the complete one-hour bundle, CLI entrypoints, standalone
long card notes, exclude/copy behavior, live locks, schema and symlink rejection,
retarget/edit refusal, message outages, linked worktrees, authenticated app calls,
and SIGKILL immediately after a card or an already-read message is filed. It also
restarts a test hub after removing its retained tasks/messages to exercise durable
key lookup. Test hubs and proxy servers are stopped in the suite's cleanup.
The orchestrator owns the full integration suite and the built-artifact drill.
