# Resource guardian

The guardian samples agent-owned processes every five seconds. It ships in **dry-run** mode:
incidents produce `would stop` lines and episode messages, with no signals. `trantor duty up`
installs the watcher alongside the duty services; `trantor doctor` shows its last sample,
mode, pending stops and sampling or delivery failures.

On macOS the watcher is a per-user launchd agent named `com.trantor.resource-guardian`.
On Linux it is `trantor-resource-guardian.service`: a user service for ordinary users, a
system service when installed by root. Both run `bin/resource-guardian.mjs run`.
The Mac sampler requires `python3` and uses libproc and `KERN_PROCARGS2`; the Linux sampler
uses `/proc` and `getconf`. No simulator, Docker container or GUI window is required.

## Configuration

Merge this section into `~/.agent-bus/config.json` (or `$AGENT_BUS_DIR/config.json`):

```json
{
  "resourceGuardian": {
    "dryRun": true,
    "sampleMs": 5000,
    "orphanMs": 600000,
    "treeBytes": 8589934592,
    "swapBytes": 8589934592,
    "graceMs": 10000
  }
}
```

Allow a day of dry-run observation before setting `dryRun` to the boolean `false` and
restarting with `trantor duty up`. Configuration is read at daemon startup. A string such
as `"false"` does **not** enable enforcement. All numeric thresholds must be positive.
The guardian uses the existing duty signing identity, configured project hubs and
`ownerIdentity` for the operator recipient. `resourceGuardian.operator` can explicitly
override the recipient. Missing routing is reported as a delivery failure; the outbox
is retained. `--hub` and `--duty` are passed through by `trantor duty up`.

## Ownership and rules

Ownership flows down the observed process ancestry before considering a process's own
environment marker. `TRANTOR_AGENT_IDENTITY` and the crew's `RELAY_SESSION` identify bus
sessions. Recognized `CLAUDE_CODE_*` markers also identify agent-started work; if no bus
session is available, the operator gets the episode with that limitation stated.
Only selected environment fields leave the sampler; tokens and unrelated variables do not.
Command names and command arguments never establish ownership.

The first owner is persisted with PID and process start identity. Reparenting to init or
launchd preserves it; a reused PID does not. Unmarked work orphaned before the guardian
first observed it cannot be attributed and is left alone. The guardian excludes itself,
its ancestors and its sampler descendants from actions.

* A tree whose root is reparented to PID 1 is eligible after ten minutes of process age.
* A tree is eligible when summed resident memory exceeds 8 GiB, including a single large process.
* Under memory pressure, the largest owned tree is selected first, with only one tree
  stopping at a time. The next sample remeasures pressure before selecting another.
  Pressure means swap above 8 GiB, macOS warning/critical pressure, or Linux available
  memory below 10% (the existing machine-health collector supplies memory and swap).

Enforcement sends TERM to individually verified PIDs, then KILL to survivors after the
grace period. Every signal rechecks the PID's start identity against its recorded owner.
It never uses process-group signals or command-pattern kills. A child escaping its parent
retains its recorded owner and remains eligible on later samples.

Episode messages name the processes, owner, reasons and memory. Dry-run reports targeted
RSS. Enforced stops report the last observed RSS of departed processes as an estimate;
this is not a claim about physical memory freed or swap reclamation. Repeated samples of
the same unresolved episode do not send more messages. Recovery rearms detection.
A durable outbox retries unavailable hub deliveries with stable operation IDs.

## State and manual inspection

The bus directory contains `resource-guardian-state.json` (ownership, episodes, pending
stops and outbox) and `resource-guardian-status.json` (last sample). Mac logs go to
`resource-guardian.log`; Linux logs go to the service journal. State files have mode 0600.

`node bin/resource-guardian.mjs status` reads local status. `once` performs a sample using
the configured mode; `run` monitors continuously. Do not run a second watcher beside the
installed service. `trantor duty down` removes/stops the watcher with the other duty services.

The focused drill is `node --test test/runner/test-resource-guardian.mjs`. It uses fake
process tables, a fake clock, injected signals and scratch service paths. It never sends
signals to live processes or installs a service in the operator's home. The live orphan
process drill is reserved for integration review with explicit enforcement enabled.
