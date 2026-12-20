# Always-on orchestration for Capture (#16736)

**Design for operator review.** Keep the MacBook project session in charge while it can
serve work. After five minutes without a healthy session, let the hub grant the
project to the always-on Mac mini, with the Linux hub host as the second standby.
The mini can dispatch a ticket to a Linux seat. The iPhone should show both roles.

The pilot would cover one explicitly selected project in `ask` mode and one approved
ticket at a time. The proposed five-minute delay matches the current presence window
and tolerates several missed heartbeats. No project has been enabled by this design.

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

The contract reports that the always-on macOS mini is on the tailnet, enrolled on the
hub with a healthy machine heartbeat and CLI 0.18.224. Earlier read-only research
found Codex signed in on the Linux login account and no Claude CLI on its PATH. Neither
observation establishes unattended readiness. No remote login, credentials, builds,
signing, phone delivery or live takeover were tested in this review.

## One project, one decision maker

Use the hub's transactional store as the sole authority. Key a durable lease by
organization and canonical project. Store the holder's enrolled key, session, machine ID,
process instance, generation, last renewal, expiry and policy version. Retain the
generation across release and restart. Bind each request to the authenticated instance.
Neither a machine name, an `orch` badge, an open window nor recent mail proves ownership.

| Transition | Proposed rule on the hub clock |
| --- | --- |
| Ready | The project's MacBook session has first priority. Each holder's supervisor renews every 60 seconds only while its session can poll and accept work. During a long turn require a responsive runner within its turn deadline. A machine heartbeat or an idle MCP process alone cannot renew. |
| Missing | Keep the lease until five minutes after the last accepted renewal. Show the countdown and queue approved tickets during the gap. Reject late renewals at or after expiry. Start the pilot with a healthy MacBook holding the first lease. |
| Takeover | Under a row lock, choose the highest-priority ready candidate from fresh signed readiness reports. Prefer the mini, then the Linux host. If neither qualifies, leave the project unowned and retry. A returning mini need not displace a healthy Linux holder mid-ticket. |
| Hand-back | A ready MacBook requests return immediately. In one transaction invalidate the old generation, assign the next generation to the MacBook and record the handover. Never wait for an unreachable holder's acknowledgement. The former holder stops scheduling and goes idle. |

For example, if the MacBook last renewed at 09:00 and the phone approves at 09:02,
the ticket waits until 09:05. If the mini then gets generation 18 and the MacBook
returns at 09:07, generation 19 immediately rejects any delayed generation 18 command.
If both standbys request the expired lease together, only the preferred ready host wins.

**Enforce ownership at the write.** Lock and compare holder, instance, generation,
expiry and current permissions in the same transaction as each claim, assignment,
contract, retry, orchestration reply, gate decision and close. Increment the generation
on every grant or revocation. Apply this check to ordinary `/task/update`, `/send`,
automatic ask transitions and dispatch paths too. For opted-in projects require a
structured, authorized contract before a runner starts managed work. An old free-text
wake cannot substitute for it. Keep human approvals and scoped worker evidence on their
own authenticated paths. A queued snapshot save cannot enforce this boundary. Use
transactional records for the decision and its effects, then project the committed
result onto the board. Disable takeover where atomic checks are unavailable.

On loss of hub contact, stop issuing actions. A signed worker may retain local results.
A new holder first reads open attempts, asks, pending deliveries, artifact refs and
verification receipts. It adopts existing attempts, including work still running on
another machine. The project generation controls decisions. A separate attempt ID and
worker capability control execution. Before consuming an unstarted command, the adapter
must atomically confirm current authorization and claim its unique attempt. Reauthorize
pending commands under the new generation only after reconciliation. An already started
attempt can finish without a second launch. Keep external publication off in the pilot.

## Starting the standby

1. The operator opts in one existing, low-risk project after #16685 passes its drill.
   Pin the hub, project, allowed machine IDs in priority order, trusted repository,
   checkout root per host, provider, budget, allowed gates and service identities.
   New projects and unassigned intake stay outside this list. Keep deployment identifiers
   in private configuration.
2. Run a supervised listener on the mini under launchd and a fallback under systemd on
   Linux. Check hub and checkout identity, clean isolated workspace, fetch access,
   compatible CLI, headless provider login and available quota before advertising ready.
   Refresh readiness every minute and discard reports older than two minutes. The hub
   wakes the holder on release or a pending question. Rescan on startup, handover and
   every minute so a missed event costs at most a poll when healthy.
3. Adapt the runner behind `trantor orchestrate up --agent claude` or `--agent codex`
   to run in the foreground under that supervisor in the project's checkout. Prefer
   Claude Code on the mini if provisioned, otherwise an explicitly configured Codex
   login. Check Codex separately for Linux. Before rollout, give this mode its own
   per-host persona, worktree, pending state and signed session. Set `TRANTOR_ORCH` to the canonical project and register
   `orch` consistently through runner, hooks and MCP. Supply an operator-controlled
   `MISSION.md` limited to leased work. A pulse or approval can wake the listener,
   but only the holder starts an orchestration turn. The desktop start path must use
   the same lease protocol.
4. Pre-enroll a different project-scoped identity per host. Give the unprivileged service
   a noninteractive provider credential and repository read access. Use a separate
   scoped artifact writer for attempt refs. Keep owner enrollment, approval, hub admin,
   APNs and signing keys out of the model and worker environments. Isolate the Linux
   service from hub data and the privileged login account. Treat ticket content as
   untrusted input and limit tools, network, runtime and spend.

## From Approve to a verified result

**Release.** The ticket must reach the hub before the recording machine sleeps, or
come from another connected client. A local-only draft cannot wake a remote host.
Persist one work record keyed by project, Capture ticket ID and revision
digest, linked to the card, authorizing decision, policy version and required assets.
Carry the digest through both direct hand-off and intake filing. Commit the release
and wake intent with approval. A replay returns the existing record. The pilot requires
explicit approval. Later, AUTO may use the hub's validated Capture creation with explicit
`needsApproval: false`. A source label or missing flag is insufficient. Recheck the
approved scope on claim and before launch or close. Changed content requires a new
decision. Revocation cancels pending work and holds active results for review.

**Dispatch.** The holder checks dependencies, regressions, quota, file scope,
difficulty, size, exact integration base and a reproducible drill. Verify required
assets by digest through project-authorized storage before dispatch. A local
`.capture` path may exist only on the recording machine. Ask for missing facts.
Run dispatcher preflight and fresh advice, then require a candidate, admission and a
working machine adapter. Wire the [crew adapter](../../lib/dispatcher/harness/crew.mjs)
before enabling the pilot. Cached advice, a draft or rejected admission launches
nothing. Retry a timeout with the same decision
and idempotency key. Record attempt, contract, seat, machine, base and deadlines.
Maintain the card's assignment and notes from these records. Move to doing on signed
start and retain the attempt ID through blocked, testing and verification.
Reconcile an uncertain launch before any replacement. Never send a second manual contract.

**Conversation.** Persist unresolved messages against the project and card independently
of inbox retention. Resolve their responsible session from the lease on delivery. Keep
original message IDs, authors and recipients for audit. Record each answer once by
question ID and route replies through the hub even across a change of holder.

- A seat asks its orchestrator. Answer from evidence or use `relay_ask` with
  `to: "recorder"` for a missing fact. Only the holder may ask the recorder. Keep the
  seat held. Validate the recorder's `/capture/reply` against the current open question
  and retry UUID. Forward the answer to the seat with `re` pointing to its original ask.
  Require both a matching ask ID and a hub-authorized answer to resume the attempt.
  An unrelated message from the same session must leave the seat held.
- For a recorder's `/capture/ask` bump, read the card and answer the sender with
  `relay_send` and `re` set to the bump ID. Extend the original-recipient check only
  for a proven lease successor. A status answer leaves the card and any open question
  unchanged. Queue the bump even while no holder is available.

**Gate.** A worker commits and stops at testing. Preserve the reachable ref, commit,
artifact digest and logs. The holder runs the card drill independently on that exact
build, records the verifier, machine, result and verified SHA, then closes only if
the evidence and required reviews pass. A failing gate goes to failed. The mini can
run unattended Xcode checks once provisioned. Signing would require a separately
authorized signing service. Linux handles portable checks. Work needing the operator's
own screen, interactive login, personal device or local state stays blocked with an
explicit MacBook step. Hand-back resumes from the saved artifact. Approval grants no
extra merge, release or deployment rights.

## What the operator sees

Show the same hub record in the desktop project header, iPhone project view and CLI
status. For example, **In charge · Mac mini · renewed 22 s ago** and
**Working · codex-2 on linux-1 · #42**. Include the holder session, expiry, standby
readiness, last switch and reason, current gate and next required action in details.
Distinguish waiting for takeover, unowned, paused and unreachable. Label cached readings
with their age. Log each grant, transfer, rejection and override with its generation.

Extend hub APNs delivery from committed transitions, including SQL dispatcher outcomes.
Keep the existing intake, filing and approval flow. Group by ticket so an approval
confirmation cannot be mistaken for pickup.

| iPhone milestone | Trigger and destination |
| --- | --- |
| New ticket | Reuse the pending intake alert for projectless tickets. Alert on first direct project filing, including tickets awaiting approval. Correlate intake IDs to cards to avoid a second new alert on filing. Open intake or the ticket's approval view. |
| Picked up | On the first signed worker start for an attempt, show the actual seat and enrolled execution machine, e.g. **codex-2 on linux-1**. Ignore assignment, message reads and later changes to `workedBy`. Open the active attempt. |
| Done | On verified closure, open the card with the exact commit and drill evidence. Testing alone produces no completion alert. |
| Stuck | On a block, failure, missed pickup or progress deadline, show the reason and next action. Open the question, failing gate or missing prerequisite. Alert once per episode and clear it on recovery. |

Have the hub monitor deadlines even when no holder is online. Allow the takeover
window in the pickup deadline. Write each alert to a durable outbox in the same
transaction as the state transition. Deduplicate per recipient,
ticket revision and milestone, adding attempt for pickup and episode for stuck. Retry
transient failures with backoff, drop obsolete retries and separate collapse IDs by
milestone. Check read access, revocation and mutes again before sending. Private previews
say “Open Trantor” with identifying details behind authentication. Keep ticket prose,
screenshots and secrets out of alerts. Extend the opaque reference resolver and iOS tap
handler for these destinations. Refresh current state on tap. APNs acceptance alone
provides no evidence that the phone displayed an alert.

## Recovery and rollout

| Failure | Response |
| --- | --- |
| Hub partition or restart | No local election. Resume from durable generations and reconcile attempts and notifications before acting. Show last contact on clients. A hub outage can also delay pushes. |
| Mini unavailable, asleep or signed out | Show the failed readiness check. Give the Linux standby the next eligible grant if ready. If both fail, leave approved work queued and report stuck at the pickup deadline. |
| Worker lost, quota exhausted or gate stalled | Check the attempt and saved artifacts. Require confirmed termination or revocation of the old worker's authority before replacement. Surface the blocker and preserve the original evidence. |
| Missing asset, MacBook-only step or unresolved ambiguity | Keep the specific request visible. Resume after the required evidence, answer or operator action arrives. |
| Push rejected or device offline | Record the delivery error, retire invalid tokens and keep the timeline available on refresh. Never repeat work to regenerate an alert. |

1. **Shadow one project.** Obtain operator agreement on project, five-minute delay,
   allowed gates, pickup and progress deadlines and cost limits. Show predicted
   ownership without dispatch. Exercise simultaneous claims, stale writes, lost replies
   and hub restart with a test clock.
   Verify unattended logins, adapter launch receipts, asset access and phone routing
   with isolated fixtures.
2. **Pilot with the mini.** Close the MacBook, file a portable ticket and approve it
   from the iPhone. Observe one new alert, one mini grant after expiry, one Linux seat
   start with the right name and machine, and one verified done alert. Reopen the
   MacBook and check immediate return when its project session is ready.
3. **Exercise hand-back and fallback.** Repeat with the MacBook returning mid-attempt
   and a pending recorder question and bump. Confirm one answer each, one resumed
   attempt, rejected stale writes and no duplicate pickup. Repeat with the mini
   unavailable to prove Linux takeover. Force a MacBook-only gate and confirm a single
   stuck alert, then recover. Check private previews and muted devices.
4. **Expand by explicit opt-in.** Require the above evidence before enabling a second
   project or AUTO. To roll back, pause the project at the hub, revoke the generation,
   block pending launches, reconcile active attempts and transfer to the MacBook in
   manual mode. Retain approvals, conversations and receipts.

## Pilot configuration

Leave `TRANTOR_ORCHESTRATION_FILE` and the local project's `orchestrationFile` unset
to keep the feature off. For the pilot, supply the same private JSON file by absolute
path to the hub, primary session and standby service. Only a project with explicit
`enabled: true` participates. Restart
the processes after changing policy. This disabled example uses placeholders.

```json
{
  "projects": {
    "demo": {
      "enabled": false,
      "hub": "https://hub.example.org",
      "mode": "ask",
      "concurrency": 1,
      "hosts": [
        {
          "machine": "laptop",
          "session": "laptop:demo",
          "pubkey": "<primary public key, 64 hex digits>",
          "checkout": "/work/demo",
          "agent": "claude"
        },
        {
          "machine": "studio-mac",
          "session": "standby:demo",
          "pubkey": "<standby public key, 64 hex digits>",
          "checkout": "/srv/projects/demo",
          "agent": "claude"
        }
      ]
    }
  }
}
```

For primary launches and resumes through Trantor, the local bus `config.json` can
explicitly pin that path per project:

```json
{
  "projects": {
    "demo": { "orchestrationFile": "/private/trantor/orchestration.json" }
  }
}
```

The launcher reads this via `readProjectConfig` from `AGENT_BUS_DIR` (or
`RELAY_DATA_DIR`, otherwise `~/.agent-bus`). A nonempty
`TRANTOR_ORCHESTRATION_FILE` overrides the project setting; an empty generated pin
falls back to it. The selected path must be absolute. The launcher passes it to
both Claude and Codex and pins it in Codex's relay MCP environment on launch and
resume, including switches from a shell without the variable. Other projects get
no local opt-in from this entry. There is no policy-file discovery or reading of
Claude settings. The hub and standby service still need their explicit environment
setting; this local launch configuration does not change their policy checks.

Each host's `agent` is `claude` or `codex` and names the provider CLI its listener uses.
Use the configured machine label or host ID and the exact pre-enrolled project
session names. Order hosts by priority with the interactive primary first. Keep the
hub's Capture policy on ASK. The first lease requires an active primary. Its MCP
process checks the checkout, hub, session and machine and signs a lease request
every minute with its instance key. Use the session's relay tools for protected
writes, including `relay_dispatch`. A separate shell process lacks that instance key.
Read `GET /orchestrator/lease?project=demo` with an authorized identity for the current
holder. Keep the JSON hub's adjacent `.leases` file with its state and run one writer.
PostgreSQL hubs share the organization's lease rows.

### Standby service

The launchd template is [com.trantor.orchestrator-standby.plist](../../deploy/com.trantor.orchestrator-standby.plist).
Its placeholders identify the project, Node executable, Trantor installation root,
checkout, private policy file, CLI search path and log. Run it as a dedicated user
with a pre-enrolled project write key and a separate Claude Code login. The listener
checks the checkout and provider each minute. A missing login reports
`no provider login` locally and leaves the lease available. A Claude host is ready when
`claude auth status --json` reports `loggedIn: true`. A Codex host is ready when
`codex login status` exits successfully. The service has no
installation or enrollment step of its own.

The listener signs as its own instance. It polls for an approved Capture ticket on
lease renewal and gives the provider one bounded planning turn when needed. Claude runs with no tools.
Codex runs through `codex exec` in the read-only sandbox without user configuration,
rules, saved session, shell or plugin tools, and answers in the same JSON schema.
A fixed set of operations handles questions, work admission and independent gate
receipts. This service does not run the unrestricted crew shell. An existing attempt
takes precedence over dispatch. Unconfirmed admission is retried once with the same
key. A second timeout requires reconciliation.

The dispatch path requires a managed workspace card, current capacity and advice,
a qualified launch adapter with evidence and an independent verifier. A projected
board card alone cannot pass admission. Without these prerequisites the listener
reports a blocker. Keep the pilot off until they pass an isolated dispatch drill.
