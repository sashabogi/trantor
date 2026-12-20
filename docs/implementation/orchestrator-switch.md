# Orchestrator switch (#17415)

Recon findings: S1 adapters launch Claude/Codex and preserve the durable machine/project identity. S2 claims persist the claimant and verify recap from its transcript. The canonical handoff writer preserves fresh model-authored handoffs. Desktop succession currently owns its own lifecycle; targeted handoffs will delegate to the switch CLI, leaving untargeted handoffs intact.

The switch needs project serialization, a bounded turn-boundary wait, canonical handoff writing, predecessor fencing, successor launch and kickoff, observed claim/recap, then preference persistence. Rollback must release the failed claim and reopen the previous agent on the same record. Existing instance supersession expires, so the switch must explicitly retire predecessor instances permanently.

Verification pending: isolated stub herdr/agent tests, Rust succession tests if this host can compile the desktop, and slop gate. The orchestrator owns the full root suite and live Mac drill.
