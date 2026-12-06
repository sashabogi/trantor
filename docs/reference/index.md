# Trantor architecture and reference

This reference was checked against `f00ddb905f5a4524fbb92cc451e45f4f1fe401b5` for card #14811. Source links name the file and line at that revision. They describe repository behavior, not an inspection of the running service. The later update-timer instruction is identified separately in [release and deploy](release-and-deploy.md).

Trantor connects agent sessions through a Node hub: its routes cover messages, cards, reviews, capacity, dispatcher operations and session chat. The desktop client is React 19 inside Tauri 2; the CLI is a Node command dispatcher; agents receive relay tools through an MCP stdio server. Sources: [hub.mjs:153](../../hub.mjs#L153), [desktop/package.json:14](../../desktop/package.json#L14), [Cargo.toml:31](../../desktop/src-tauri/Cargo.toml#L31), [bin/cli.mjs:20](../../bin/cli.mjs#L20), [mcp.mjs:28](../../mcp.mjs#L28).

```mermaid
flowchart LR
  User[Operator] --> App[React + Tauri desktop]
  User --> CLI[Node CLI]
  User --> Phone[SwiftUI companion]
  CLI --> Runner[Crew runner per seat]
  Runner --> Agent[Agent CLI process]
  Agent --> MCP[MCP relay + hooks]
  App -->|local socket: panes and prompts| Herdr[herdr]
  CLI -->|orchestrator and crew panes| Herdr
  MCP -->|signed HTTP| Hub[Node hub on netcup]
  Runner -->|poll, presence, turn batches| Hub
  App <-->|signed HTTP and events| Hub
  Phone <-->|signed HTTP and events| Hub
  Hub --> PG[(PostgreSQL)]
  Runner --> WAL[Local turn JSONL]
  WAL -->|retry with cursor| Hub
  Hub --> Bridge[Evidence bridge]
  Bridge --> Dispatcher[Dispatcher planning and shadow comparison]
  Dispatcher --> PG
  CLI --> Advisor[Advisor]
  Advisor --> Scrooge[Scrooge inline routing]
```

The diagram's local execution and transport edges come from [bin/crew-runner.mjs:207](../../bin/crew-runner.mjs#L207), [bin/crew-runner.mjs:1816](../../bin/crew-runner.mjs#L1816), [desktop/src-tauri/src/herdr.rs:33](../../desktop/src-tauri/src/herdr.rs#L33), [desktop/src-tauri/src/hub.rs:34](../../desktop/src-tauri/src/hub.rs#L34), and [mcp.mjs:67](../../mcp.mjs#L67). Deployment and durable storage are implemented in [deploy/setup-netcup.sh:26](../../deploy/setup-netcup.sh#L26) and [hub/store.mjs:164](../../hub/store.mjs#L164). Evidence conversion and shadow evaluation are in [lib/dispatcher/evidence-bridge.mjs:309](../../lib/dispatcher/evidence-bridge.mjs#L309) and [lib/dispatcher/rollout.mjs:193](../../lib/dispatcher/rollout.mjs#L193); inline routing is in [bin/advise.mjs:141](../../bin/advise.mjs#L141). Phone transport is covered in [components](components.md).

Read these pages for the operational details:

- [Components](components.md): responsibilities, technologies and process boundaries.
- [Data flow](data-flow.md): a turn from runner to Postgres to UI; balances, presence, messages and evidence.
- [CLI](cli.md): every top-level dispatch spelling, including aliases and commands omitted from help.
- [Configuration and data files](config-files.md): hub URL selection, local state, identity and server configuration.
- [Release and deploy](release-and-deploy.md): npm tags, CI, desktop signing and netcup service updates.
- [Tests](tests.md): test locations, focused execution and documentation checks.

The dispatcher supports shadow evaluation and separately controlled admission. The checked-in policy has an empty project-mode map and roster; it does not establish which projects are currently in shadow on a deployed hub. Sources: [configs/dispatcher-policy.json:8](../../configs/dispatcher-policy.json#L8), [lib/dispatcher/rollout.mjs:193](../../lib/dispatcher/rollout.mjs#L193). Treat `docs/SYSTEM-CONTRACT.md` and the TDDs as design inputs; follow these source links when a design statement and implementation differ.
