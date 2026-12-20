# Orchestrator switch (#17415)

`trantor switch <project> --agent claude|codex [--model <id>]` and desktop `handoff_now` with an agent use the same operation. Calls without agent/model retain the desktop's existing succession path. An omitted model uses the provider CLI default, even when that agent has a saved model.

A project PID lock excludes concurrent CLI/desktop switches. The operation waits up to the existing 17-minute boundary budget for idle, writes through the canonical handoff writer, and checks the boundary again. A turn that starts during writing requires another snapshot within the original budget. A boundary timeout leaves the predecessor running. Fresh model-authored handoffs are preserved verbatim; the Codex fallback uses public transcript messages.

The predecessor's known relay instances are permanently retired through `/instance/supersede` before it is stopped. Retirement rejects writes and lease renewal/reacquisition, including a pending lease request whose authentication preceded retirement. Ordinary handoff supersession keeps its existing temporary behavior.

The S1 open adapters start a fresh conversation; Codex's kickoff instructs it to run `trantor claim`. The operation observes S2's claim and transcript-verified recap on the exact handoff record, then saves the choice. Missing CLI, missing login, absent claim, or absent recap restores the previous agent/model on that same record. Failed claims lose their token before rollback. A rollback is reported as successful only after the restored agent recaps; rollback failure reports the handoff location and preserves it for recovery.

Progress is JSON lines on stdout and `orchestrator.switch` hub events: writing handoff, waiting for turn, stopping, starting the agent, recap confirmed, rolled back, or failed. Successful switch exits 0; confirmed rollback exits 2; other failures exit 1. The initial readiness/kickoff and claim/recap phases each use bounded waits. Tests can shorten boundary, recap and polling budgets with `TRANTOR_SWITCH_BOUNDARY_MS`, `TRANTOR_SWITCH_RECAP_MS`, and `TRANTOR_SWITCH_CADENCE_MS`.

Validation: the isolated switch suite covers CLI launches through stub herdr and stub providers, both directions, default/pinned model, all four rollback branches, same-record preservation, scoped progress, boundary races, serialization, and signed-instance retirement. The Rust succession suite covers targeted argument delegation alongside existing untargeted behavior. The orchestrator owns the full root suite and live Mac drill; no live agent switch was performed by this seat.
