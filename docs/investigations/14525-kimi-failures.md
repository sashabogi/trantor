# Kimi failure trace (#14525)

The netcup kimi-9 ledger has 372 turn rows: 241 api-error, 104 completed,
13 stalled, 10 blocked, 2 no-delivery, 1 cut, 1 asked. The waste outcomes
sum to 257/372 (69.1%); the reported 375 denominator is not this local snapshot.
All 241 api-error rows have real exit 1, effective exit 1, zero reported tokens,
and verdict `classified crashed because exit 1 with no known failure pattern`.
239 are redeliveries; cards 14237/14495/14365 account for 155/85/1 failures.
These rows predate stderr-tail telemetry and contain no stderr tail.

The retained Kimi wire records under the kimi-9 workdir contain 252 failed
`turn.ended` events, all with `APIProviderQuotaExhaustedError`, HTTP 429 and
an explicit weekly (7-day) usage-limit message. The CLI's generic
`Prompt turn ended with reason: failed` hides this evidence from the runner.
The shared kimi-code.log records MCP shutdowns but does not expose that quota
error. Those shutdowns alone do not establish the cause.

The runner maps the unrecognized exit to a bounded api-error park and retries
after 15 minutes. Exhausted would instead hold the wake for the quota reset.
This is a real provider quota rejection plus missing classification evidence,
not an empty-wake or token-budget-pause problem. A balance display of 100%
does not override the provider response. The live seat was not modified.

The fix reads the exact session's current `turn.ended` error after session-ID
capture, only on nonzero Kimi exits. It appends scalar provider error fields to
both classification inputs, with redaction. Old/future/sibling events, quoted
tool output and a later successful terminal event cannot supply failure evidence.
Missing evidence preserves the existing classification.

All 241 failed ledger rows match failed wire events within their runner windows.
Replay through the new reader changes 241/241 from crashed to exhausted:
bounded api-error retry decisions fall from 241 to 0. This is a classification
replay, not a claim that historical failures disappeared or that a live rollout
has run. Historical waste remains 257/372; 239 failed redeliveries are the
observed retry burden. Correct exhausted parking avoids the 15-minute retries,
but the number of future saved turns requires a live deployment measurement.

Validation: five targeted runner files pass (12 Node test entries, including
78 turn-usage assertions, 9 quota-tail assertions and 4 resume assertions).
The quota regression assertion fails against the base runner with actual
`crashed`, expected `exhausted`. Slop-gate passes. No server or container was
started, and kimi-9's live process and pane were not touched.
