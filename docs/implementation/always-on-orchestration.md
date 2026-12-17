# Always-on orchestration for Capture (#16736)

**Design for operator review.** Keep the MacBook project session in charge while it can
serve work. After five minutes without a healthy session, let the hub grant the
project to the always-on Mac mini, with the Linux hub host as the second standby. The mini can still dispatch
a Linux ticket to a seat on the Linux host. The iPhone should show both roles separately.

The pilot would cover one explicitly selected project in `ask` mode and one approved
ticket at a time. Host order follows the updated contract. Timing and pilot limits are
proposals. No project has been enabled by this design.

## What exists today

Read-only source review at `6b4b0052d57957979cf4d511542d1a12abece949` on 17 December 2026
updated the 16 December research for #16736.

| Area | Verified in this checkout |
| --- | --- |
| Presence | [Hub presence](../../hub/orchestrator.mjs) ranks project peers by freshness. [MCP](../../mcp.mjs) registers every minute by default even when idle. The [hub](../../hub.mjs) defaults to five minutes online. These signals confer no exclusive ownership. |
| Start | [Approve](../../hub/routes/intake.mjs) records the approver and emits `capture.approved` once. The [desktop](../../desktop/src/v2/shell/capture.ts) checks local panes and can start the orchestrator on release, including explicit AUTO creations. Its deduplication lives in the window. |
| Execution | [Headless orchestration](../../bin/orchestrate.mjs) supplies a mission and pulse, but the [runner](../../bin/crew-runner.mjs) still registers as `agent`. The [hub store](../../hub/store.mjs) supplies no machine adapters to [dispatcher operations](../../lib/dispatcher/operations.mjs), which reject a missing adapter. |
| Continuity | [Crew questions](../../mcp.mjs) prefer the contract sender. [Recorder replies](../../hub/send-message.mjs) target the original asker and bump answers must match the original pair. [Capture hand-off](../../lib/capture/handoff.mjs) can cite a local bundle path. A different host needs its own access to required evidence. |
| Phone | The [notifier](../../hub/notifier.mjs) handles `intake.pending`, `intake.filed` and `capture.approved`. The [resolver](../../hub/routes/notifications.mjs) checks the signed recipient and read access. The [iOS tap switch](../../ios/App/Notifications.swift) here lacks dedicated routes for the proposed milestones. |

The operator reports that the always-on macOS mini is on the tailnet, enrolled on the
hub with a healthy machine heartbeat and CLI 0.18.224. Earlier read-only research
found Codex signed in on the Linux login account and no Claude CLI on its PATH. Neither
observation establishes unattended readiness. No remote login, credentials, builds,
signing, phone delivery or live takeover were tested in this review.
