# Hub Capture relay (#17308)

Slice 1 covers the scheduler, service heartbeat, claimed hand-offs, and status.
Replies, requests, roster and redirects belong to slice 2. The end-to-end drill
with every Mac app closed remains the orchestrator's responsibility.

Reconnaissance: `hub/routes/intake.mjs` owns intake validation, deduplication,
announcement and filing. `lib/capture/status.mjs` defines the recorder's status
document; `hub/capture-thread.mjs` filters private bus conversations. Reuse these
paths. Keep the service bundle URL in the intake/card instead of downloading it.
`hub/store.mjs` currently exposes fire-and-forget persistence: completion must
wait for durable storage before acknowledging a claimed hand-off to the service.

The upstream route contract is pending. Slice 1 may use an explicit mock adapter
with the existing hand-off and status shapes until that contract is supplied.
Do not treat a passing mock as proof of service interoperability or deployment.
