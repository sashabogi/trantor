# Dispatcher checks

Run `trantor dispatch preflight` before admitting work. Inspect the planning view
with `trantor capacity --version 1 --json`, and request advice with `trantor advise`.
A versioned planning view includes its snapshot and policy version. If the hub is
unavailable, local-only advice must name the reason and must not issue a dispatch token.

Use `trantor dispatch --decision <id> --json` to submit an admitted decision.
Retry a timed-out submission with the same decision so it keeps its idempotency key.
Replan rejected cards with fresh advice.

For policy administration, `GET /dispatcher/rollout` reports rollout state and
`POST /dispatcher/policy/rollback` restores a previous policy. These operations
require the appropriate owner authorization. `node bin/migrate-dispatcher.mjs --help`
describes dispatcher database migration options.

`trantor canary check` validates the installed feature mappings. `trantor canary`
checks runtime health, including whether the commands and routes listed here are
present in the installation. See [CLI reference](cli.md) for the full command list.
