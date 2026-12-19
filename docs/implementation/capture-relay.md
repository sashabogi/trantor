# Hub Capture relay (#17308)

Slice 2 reconnaissance: the full upstream contract is now available at
crebral-capture `1fe06d3`, `docs/relay-contract.md`. Remaining work is ticket
answers/asks, request publication, answers/redirects and roster refresh. Both
reply classes get five tries under this card's explicit override. A delivered
reply whose result PUT fails must retain that result and retry only the PUT.
Hub routes already implement the UUID dedupe and conversation updates.
The contract also specifies `updated_at` as the completion-time fallback,
unchanged-status suppression, and rewriting the uploaded session's target to
the hand-off's chosen project. Live enablement remains with the orchestrator.

Slice 1 covers the scheduler, service heartbeat, claimed hand-offs, and status.
Replies, requests, roster and redirects belong to slice 2. The end-to-end drill
with every Mac app closed remains the orchestrator's responsibility.

`hub/routes/intake.mjs` owns intake validation, deduplication,
announcement and filing. `lib/capture/status.mjs` defines the recorder's status
document; `hub/capture-thread.mjs` filters private bus conversations. Reuse these
paths. The service manifest URL stays in the intake/card.
`hub/store.mjs` exposes a flush barrier that awaits pending persistence and
surfaces failures before a claimed hand-off is acknowledged to the service.

The adapter follows the Capture worker at `4b67d15`, specifically
`worker/src/handoffs.ts`, `worker/src/relay.ts` and `worker/src/index.ts`.
The companion `docs/relay-contract.md` has not landed yet. The dedicated mock
matches those worker routes and envelopes; deployment interoperability remains
the orchestrator's drill.

Configure `capture.serviceUrl` with `trantor config`, then restart the hub with
`CAPTURE_RELAY_KEY` in its environment. The service requires a key of at least 32
characters. The hub sends `Authorization: Bearer relay:<key>` and never logs
service response bodies or thrown request messages. Without the key, the pass
does nothing and logs its disabled state once.

Every 30 seconds, with an immediate first pass:

- PUT `/v1/relay/heartbeat` with `{name:"hub", version:<CLI version>}`.
- GET `/v1/handoffs?state=requested` and `?state=relaying`, claiming requested or
  stale work through POST `/v1/sessions/<id>/handoff/claim`. An acquired claim is
  retained in memory for retries within its five-minute lifetime. After a restart,
  the service's stale-claim rule controls takeover.
- Fetch the manifest, session, timeline, transcript and ticket text into memory.
  Validate the existing Capture schemas, citations, file sizes and checksums.
  Media stays in the service. Cards point to the session manifest URL.
- File through the existing project `/task` and `/send` handlers, or unassigned
  `/intake` and `/intake/announce` handlers. Their Capture keys dedupe retries.
  Await `store.flush()` before PUT `/v1/sessions/<id>/handoff/result` with
  `{state:"done", receipt:<handoff.json>, error:null}`.
- Read done hand-offs in one GET `/v1/handoffs?state=done`. Due sessions share one
  hub state snapshot and the existing status formatter. PUT each complete document
  under `{status:<document>}` to `/v1/sessions/<id>/handoff/status`.

Open-ticket status is refreshed every minute. Sessions whose tickets are all done
are refreshed every ten minutes while at least one is not live and was completed
within seven days. Fully live and older completed sessions are skipped. Failures
back off independently per session, from 30 seconds up to ten minutes. Calls have
a ten-second timeout; a tick skips while another runs.

Validation: `node test/capture/test-capture-relay.mjs` and
`node bin/slop-gate.mjs`. The dedicated suite includes a real hub child process,
restart deduplication, approval policy, injected JSON persistence failure, claim
takeover, cadence, timeout and independent retry tests. Its mock HTTP servers and
hub process are stopped before it exits. PostgreSQL and deployment checks remain
integration responsibilities.
