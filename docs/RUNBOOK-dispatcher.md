# Dispatcher runbook

What the operator sees when the Dispatcher raises a pacing or limit alert, what each one
means, and what to do. The design lives in `docs/TDD-dispatcher.md` §7 and §7.1; this page
is the operating view of it.

## Where alerts appear

- **System notification.** One per episode. An episode opens when the hub's state first
  crosses a threshold and closes when the state clears. While the state holds, nothing
  is sent again.
- **Dashboard → project sidebar → Dispatcher → Pacing alerts.** Every open episode with how
  long it has held ("for 25m"), and the most recent cleared pace episode per account with
  how long it lasted. A notification the OS refused (switched off in Settings, or macOS
  permission missing) shows here as "notification not delivered". It is not retried each
  minute.

The ledger of episodes is kept on this machine (`tr.dispatcher.alerts` in local storage),
so restarting the app does not raise an episode that is already open again.

The app reads the hub's pacing state once a minute from `GET /dispatcher/pacing`. Until
the hub serves that route, the panel reads "No pacing or limit alerts." and nothing polls.

## Alert reference

### Adjust pace: an account runs out before its reset

**Raised when** the forecast (current burn to the reset plus planned ready-card spend)
runs out before the reset on three consecutive one-minute samples.
**Clears when** five consecutive samples are safe: not running out *and* at least 10%
headroom. A thin-headroom sample does not count toward clearing, so the alert does not
flap at the line.

**What already happens.** Lower-priority projects slow first. Running work is never
stopped or preempted by this alert, and priorities are never changed for you.

**What to do.**
1. Open Dashboard → Dispatcher and read the account's capacity row: remaining, held
   liability, and the reset.
2. Reorder projects or move a deadline in the priority list if the work that matters most
   is not at the top. The planner replans queued work on the new order.
3. Or top up the account, or raise its daily limit, if the spend is intended.
4. Doing nothing is a valid answer: queued low-priority work waits for the reset.

A fleet kill is your declared stop. While the fleet is killed, pace alerts are recorded
but not notified. If the kill lifts while the alert is still open, you get the one
notification then.

### 80% of daily limit with under $5 cash

**Raised when** today's spend reaches 80% of the account's daily limit and its known cash
balance is below $5. Unknown spend or unknown cash never raises it.
**Dedupe.** One per account per UTC day. If spend drops back under the line and crosses
it again the same day, that crossing is a new episode.

**What to do.** Top up the account, or lower its daily limit so the remaining cash lasts.
The notification names the reset in both forms (time until, and UTC wall time).

### Weekly limit proposal

**Raised** once per account per ISO week, after the Monday 09:00 UTC review of the seven
preceding complete UTC days.

| Kind | What it says | What to do |
|---|---|---|
| Proposal | A new daily limit, `min(cash/7, clamp(1.25 × P90, 0.75 × limit, 1.25 × limit))` | Accept or reject in Dispatcher. Acceptance takes effect the next UTC day after a fresh account check. No answer keeps the current limit. |
| Pause or top up | Cash covers under $0.25 a day | Top up, or pause the account. |
| Insufficient spend evidence | The days with missing or unbounded usage, and no number | Nothing to decide. Fix the missing usage source if it persists. Limits stay as they are. |

A proposal never spends money and never activates itself. A policy or account change
supersedes a pending proposal.

## Incident runbook

These are the §7 triggers. The immediate action is what the system does; the recovery is
what the operator confirms.

| Trigger | Immediate action | Recovery and evidence |
|---|---|---|
| Hub or store unavailable | New admission stops. Adapters stop on renewal loss at the lease boundary. Capacity and advice are local-only. | Restore the store; the hub rebuilds nonterminal attempts and the outbox and reconciles launch tokens and held windows before it leaves degraded mode. Cached advice is never rerun. |
| Heartbeat expiry or partition | Generation fenced, claims and budget quarantined, cancel sent, alert raised. | Authenticated stop proof, harvest and dirty artifact preserved, charges reconciled; only then release or replace. An unreachable host stays blocked. |
| 401, 403, 429 or outage | A correctly scoped breaker opens; no repeated normal calls. | Repair the account if needed, honor Retry-After; one bounded probe closes or reopens the breaker. |
| Spend crosses 150% or the daily limit | Attempt stopped and fenced, liabilities kept, a bounded top-up ask raised; new account work denied at the limit. | Approve or stop the ask in Dispatch controls with reconciled spend and fresh remaining. A larger lease commits before resume. Day rollover never discards old holds. |
| Wrong policy or poor decisions | Set the project to shadow; a severe budget or permission violation sets the fleet kill. | Activate the previous policy version with a reason; queued work is revalidated, unsafe queued work cancelled, running work reconciled under its original liabilities. Re-run failed drills before readmission. |
| Failed safety drill or canary | Promotion blocked; an enabled scope is disabled and alerted. | Fix under normal crew review, rerun the exact drill on the new SHA, attach evidence, reapprove. |
| Unknown or stale budget | Work deferred; the missing binding, source, price or reset is named. | Refresh or repair the mapping, or approve an explicit expiring shared allowance. Unknown never becomes unlimited. |
| Priority edit conflict or pacing exhaustion | The revision conflict or the affected spend is shown; active attempts stay intact. | Reload, confirm order and deadlines; the hub generates a new policy and snapshot and replans queued work. |

Rollback changes routing, not history: it never drops audit records, usage, leases or
acceptance evidence.
