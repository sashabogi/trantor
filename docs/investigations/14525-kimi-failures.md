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

WIP: recover the structured error from the exact session's current turn before
classification; verify old/future/sibling records cannot contaminate a turn.
