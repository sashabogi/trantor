# Pinned Capture schemas

`bundle.v1.json` is an unchanged copy from crebral-capture commit
`7e496496a10fd59f409ad9ad6838b84adcca6c11` (card #16649), adding the optional
session `heartbeat_t` field used by Capture 0.1.5.
`ticket.v1.json` remains the unchanged copy from commit
`1eee29154caf73d7f8b6384b670d8845a959edb2` (card #16502).
The runtime validates them with Ajv's JSON Schema 2020-12 implementation.
Upstream fixtures from `1eee291` live in `test/fixtures/capture/1eee291.tar.gz`.
`test/capture/test-capture-handoff.mjs` also derives a heartbeat session from
that older bundle to check schema compatibility and CLI handoff while retaining
coverage for bundles without a heartbeat.
