# Pinned Capture schemas

`bundle.v1.json` is a copy from the upstream Capture commit
`7e496496a10fd59f409ad9ad6838b84adcca6c11` (card #16649), adding the optional
session `heartbeat_t` field used by Capture 0.1.5.
Card #16685 adds three additive, optional pieces on top of that copy, mirrored
upstream by card #16665: session `project` (string, or null for an unassigned
session), a null `project` on the hand-off receipt (the bundle is bound to the hub
intake), and receipt ticket `intake` (the hub intake id).
Card #16918 adds optional session `recorded_by` (required name, optional email)
as agreed with Crebral Capture.
`ticket.v1.json` remains the copy from commit
`1eee29154caf73d7f8b6384b670d8845a959edb2` (card #16502).
Both files carry neutral `$id` and `title` values (`urn:capture:schemas:<name>.v1`),
changed in both repos by card #16685; no `$ref` uses those ids, and nothing else differs.
The runtime validates them with Ajv's JSON Schema 2020-12 implementation.
Upstream fixtures from `1eee291` live in `test/fixtures/capture/1eee291.tar.gz`.
`test/capture/test-capture-handoff.mjs` also derives a heartbeat session from
that older bundle to check schema compatibility and CLI handoff while retaining
coverage for bundles without a heartbeat.
