# Hub Capture relay (#17308)

The hub implements all six passes from the capture service contract at `1fe06d3`,
`docs/relay-contract.md`, using its own route handlers instead of a CLI process.
The card explicitly changes three Mac behaviors: stale claims are recovered,
both kinds of reply get five tries, and status covers every service session
with an open ticket, without requiring a local bundle. The end-to-end drill
with every Mac app closed remains the orchestrator's deployment gate.

Configure `capture.serviceUrl` with `trantor config`, then start the hub with
`CAPTURE_RELAY_KEY` in its environment. Deployment supplies the protected key
file through that environment; the relay does not read a machine-specific path.
The service requires a key of at least 32 characters. The hub sends
`Authorization: Bearer relay:<key>` and never logs service response bodies or
thrown request messages. Without the key, it does nothing and logs that once.
Live configuration and the running hub were not changed by this card.

Every 30 seconds, with an immediate first tick, the hub attempts a heartbeat:
PUT `/v1/relay/heartbeat` with `{name:"hub", version:<CLI version>}`. A tick
skips while another runs. Each call has a ten-second timeout and cancellation.
The six passes then run in contract order:

1. **Hand-offs, every tick.** GET `/v1/handoffs?state=requested` and
   `?state=relaying`, then POST `/v1/sessions/<id>/handoff/claim`. A fresh claim
   owned by another relay is skipped; one at least five minutes old can be
   taken over. An acquired claim is retained in memory for retries during its
   lifetime. Fetch only the manifest, session, timeline, transcript and ticket
   text, validating schemas, citations, sizes and checksums. Rewrite the session
   project to the hand-off target and remove unsupported drafting statistics.
   Media stays in the service; cards contain the session manifest URL.
   Project hand-offs use `/task` and `/send`; unassigned hand-offs use `/intake`
   and `/intake/announce`. Existing `capture:<ticket>` and `capture:<session>`
   keys dedupe retries, and existing approval policy still applies.
   Await durable storage before PUT `/v1/sessions/<id>/handoff/result` with
   `{state:"done", receipt:<handoff.json>, error:null}`. A hub refusal, including
   a partial filing, publishes `{state:"failed", receipt:null, error:<message>}`
   only after persistence. Network, timeout and persistence errors leave the
   claim available for retry.
2. **Ticket answers and asks, every tick.** GET `/v1/handoff-replies?state=pending`.
   Read each session's hand-off receipt from the service, resolve its card with
   the existing status formatter, and invoke `/capture/reply` or `/capture/ask`.
   Inbox receipts still resolve after their tickets have been filed into a
   project. Pass the original UUID and display name; answers reference the
   current question. Unknown kinds retain the contract's answer behavior.
3. **Status, every minute.** GET `/v1/handoffs?state=done`. Due sessions share
   one hub snapshot and one batched status read through `captureStatuses`.
   PUT changed whole documents as `{status:<document>}` to
   `/v1/sessions/<id>/handoff/status`. Open tickets refresh every minute.
   All-done sessions refresh every ten minutes while a non-live ticket was
   completed less than seven days ago, using `done_at`, then `updated_at`.
   Fully live and older completed sessions are skipped. Arrays and keyed
   ticket objects are accepted. Unchanged status causes no PUT.
4. **Roster, at start and every ten minutes.** GET `/v1/people`, then replace
   the hub roster through `/people`. Remember the raw JSON only after a
   successful, durable push; unchanged text causes no write.
5. **Requests, every tick.** Read `/requests` (open and recently completed
   requests), then PUT each changed whole entry to `/v1/requests/<project%23card>`.
   Remember only successful writes, comparing documents independent of key order.
6. **Request answers and redirects, every tick.** GET
   `/v1/request-replies?state=pending`, then invoke `/requests/answer` or
   `/requests/redirect` with the original UUID. Redirects preserve the open
   question and may have an empty note. Other message kinds still require text.
   A redirect without a recipient remains pending.

Both reply passes wait for durable storage before acknowledging delivery.
A hub refusal counts one try; five tries produce `failed`. Persistence failure
keeps the reply pending without consuming a refusal attempt. Results are PUT to
`/v1/handoff-replies/<uuid>/result` or `/v1/request-replies/<uuid>/result` as
`{state:"delivered"|"failed", error:null|<message>}`. A failed result PUT retains
that result and retries only the PUT. Retry counts and cached results are in
memory, as in the upstream contract; after restart, hub UUID dedupe still
prevents duplicate messages. No CLI compatibility cooldown is needed because
the embedded adapter uses handlers shipped with this hub.

Failures back off independently per hand-off, reply, request or status session.
Status failures wait 60, 120, 240, 480, then 600 seconds; other failures start at
30 seconds and cap at ten minutes. A failed item does not stop its siblings.
`hub/store.mjs` supplies the persistence barrier. `lib/capture/status.mjs` and
`hub/capture-thread.mjs` retain the existing public conversation filtering.

A failed call is reported by its name and its kind, never by a message or a body
(`hub/capture-relay-failures.mjs`). The name is the method and the route as a
template, with `{id}`, `{key}` or `{file}` standing where an identifier was; the
kind is `HTTP <status>`, a network error with its code, how long the relay
waited for no answer, or, for a failure that is not an answer at all, the pass
and the error class. The first failure of a name and kind says how many tries
failed, since when and when the next try comes. While it keeps failing that is
said again at most once an hour, and one line says when the call works again
and for how long it had been failing. A try that comes more than a quarter of
an hour after it was due starts a new count, because whether the call worked in
between is not known. Stopping the hub says nothing.

Validation: `node test/capture/test-capture-relay.mjs`,
`node test/capture/test-capture-relay-log.mjs` and
`node bin/slop-gate.mjs`. The dedicated suite exercises every pass against HTTP
mocks, including a real hub child process, concurrent relays, restart dedupe,
five refusals, lost result responses, empty redirects, inbox filing, metadata
repair, stale-claim takeover, cadence, timeout, durable acknowledgement and
independent backoff. The orchestrator-ask crash with an absent `crewQuestion`
was reproduced on `d1999907` before adding its approved presence guard.
Mock servers and the child hub stop before the suite exits. PostgreSQL and
live deployment interoperability remain integration responsibilities.
