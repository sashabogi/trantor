# Resource guardian

The guardian samples agent-owned processes every five seconds. It ships in **dry-run** mode:
incidents are recorded in the guardian's review log, with no signals and no bus messages. `trantor duty up`
installs the watcher alongside the duty services; `trantor doctor` shows its last sample,
mode, pending stops and sampling or delivery failures.

On macOS the watcher is a per-user launchd agent named `com.trantor.resource-guardian`.
On Linux it is `trantor-resource-guardian.service`: a user service for ordinary users, a
system service when installed by root. Both run `bin/resource-guardian.mjs run`.
After `npm i -g trantor` installs a newer version, the watcher restarts onto it by itself between
two samples, as do the wake-nudge daemon and the balances collector; no `launchctl kickstart` is needed.
On a Node without in-place exec they exit instead, and their KeepAlive / `Restart=always` relaunches them.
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
    "orphanBytes": 1073741824,
    "keep": ["limactl", "colima", "lima", "docker", "com.docker.backend",
      "qemu-system-aarch64", "vfkit", "ssh-agent", "gpg-agent", "postgres",
      "redis-server", "ollama", "tailscaled"],
    "treeBytes": 8589934592,
    "swapGrowthBytes": 2147483648,
    "swapWindowMs": 60000,
    "pressureMs": 30000,
    "pressureMinBytes": 1073741824,
    "stopIntervalMs": 30000,
    "psiSomeAvg10": 10,
    "graceMs": 10000,
    "idleOrphanMs": 3600000,
    "idleWindowMs": 600000,
    "idleCpuMs": 6000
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
Command names and command arguments never establish ownership. Executable and argument
metadata are used only to deny stops of protected programs. Only the executable basename,
the protection classification and, for a `node` or `python` script, its package or file name are
retained; arbitrary arguments are not persisted.

The first owner is persisted with PID and process start identity. Reparenting to init or
launchd preserves it; a reused PID does not. Unmarked work orphaned before the guardian
first observed it cannot be attributed and is left alone. The guardian excludes itself,
its ancestors and its sampler descendants from actions.

Agent programs (`claude`, `claude.exe`, `codex`, `kimi`, `opencode`), their runners and hosts
(crew/helper runners, herdr, the Trantor desktop app, duty/wake/guardian services), and all
ancestors of those programs are protected. Candidate trees start below these boundaries;
they never include a protected member. Protection is retained for that PID/start identity
even if its agent child exits or it is reparented. A protected process over the memory cap
produces one report per episode and is never signalled, even with enforcement enabled.
Unreadable interpreter arguments also prevent selection because a Node service cannot be
safely distinguished from a worker. The full ancestry is refreshed before every signal.

The `keep` list also denies stops by executable basename, even when a kept process exceeds
the cap. A keep match protects only that process and produces report-only episodes over the
cap; it never protects or permanently records its ancestors. A test runner invoking Docker
therefore remains eligible. Defaults cover `limactl`, `colima`, `lima`, `docker`, `com.docker.backend`,
`qemu-system-aarch64`, `vfkit`, `ssh-agent`, `gpg-agent`, `postgres`, `redis-server`, `ollama`,
and `tailscaled`. Configured names extend these defaults; they never establish ownership.

* A tree whose root is reparented to PID 1 is eligible only after ten minutes of process age
  **and** when summed RSS exceeds `orphanBytes` (1 GiB by default). Small long-lived daemons
  do not qualify merely because their normal parent is PID 1.
* Such a tree is also eligible, at any size, when a turn, gate or test run that started it is
  over (`TRANTOR_RUN_MARKS`).
* Neither orphan rule, nor the pressure rule on an orphan, takes what the turn end spares (see
  below). The memory cap still applies to it.
* A tree is eligible when summed resident memory exceeds 8 GiB, including a single large process.
* Pressure requires a live signal sustained for at least 30 seconds. On macOS this is the
  kernel warning or critical level from `kern.memorystatus_vm_pressure_level`. On Linux it
  is `/proc/pressure/memory` `some avg10` above 10% (configurable) or `MemAvailable` below
  5% of total memory. Missing measurements, a normal sample, or a sampling gap restart the
  hold; daemon downtime never counts toward it.
* Swap contributes only when it grows by more than 2 GiB within a rolling 60-second window.
  This growth signal also requires the 30-second hold. High but static swap never triggers
  the pressure rule; the former absolute `swapBytes` setting has no effect.
* Pressure stops require summed tree RSS of at least `pressureMinBytes` (1 GiB by default).
  Among trees meeting that minimum, eligible orphans come first, then the largest subtree. At
  most one new pressure stop starts every 30 seconds, with fresh measurements between
  selections and no new pressure stop while a tree is still stopping. The pressure cooldown
  applies in dry-run too, is checkpointed before TERM, and survives restarts. Neither timing
  setting can be lower than 30 seconds.

When sustained pressure has no tree meeting the minimum, nothing is stopped. One pressure
episode names the five largest process consumers, including protected and unowned processes.
Its state survives restart; repeated samples do not repeat the report. A normal pressure
sample rearms reporting. RSS is an estimate of reclaimable memory.

The independent memory-cap and orphan-age rules select every qualifying unprotected tree
on that cycle, regardless of pressure or its cooldown. All three orphaned over-cap workers
in the drill therefore receive TERM together, then KILL after the grace period if needed,
and produce one episode message for their owning session. A cycle selecting cap/orphan
trees does not also select an additional pressure-only tree; the next sample remeasures.

Enforcement sends TERM to individually verified PIDs, then KILL to survivors after the
grace period. Every signal rechecks the PID's start identity against its recorded owner.
It never uses process-group signals or command-pattern kills. A child escaping its parent
retains its recorded owner and remains eligible on later samples.

In dry run an episode is an observation that needs no action, so it never becomes a bus
message, an Inbox entry or a session wake (#15751). It is appended to
`resource-guardian-observations.jsonl` in the bus directory (the dry-run review log; rotated
to `.1` past 4 MiB) and to the service log. Each entry starts: **DRY RUN: nothing was
stopped. No action needed; the guardian is observing.** `trantor doctor` and
`node bin/resource-guardian.mjs status` summarize the last day of observations: count,
latest app, memory, owner and age.

Enforcing messages go to the owning session (with a wake) and the operator. They lead with
the app name, the memory and the one thing the reader can do; PIDs come last. A stop says to
add the executable basename to `resourceGuardian.keep` in config.json and restart the guardian
to keep it in future; a protected report says to quit the app yourself. Enforced stops report RSS recorded when targeting departed processes as an estimate;
this is not a claim about physical memory freed or swap reclamation. Repeated samples of
the same unresolved episode do not send more messages. Recovery rearms detection.
A durable outbox retries unavailable hub deliveries with stable operation IDs.

## What a turn end spares

A seat's turn end stops everything the turn started, with a few exceptions. The guardian spares
the same programs by the same rule (`lib/spared.mjs`):

* machine services: `colima`, `limactl`, `lima`, `dockerd`, `com.docker.backend`,
  `qemu-system-aarch64`, `vfkit`, `ssh-agent`, `gpg-agent`, `ollama`, `tailscaled`, `herdr`.
  The `docker` command line client is not a service.
* database servers: `postgres`, `redis-server`, `mysqld`, `mongod`.
* Trantor's helpers, such as `hub.mjs`, `handoff-now.mjs` and `summarize.mjs`.

Spared means started by the turn itself: the last run mark is the turn's own
(`TRANTOR_TURN_MARK`). The same program started by a test run inside the turn carries a further
mark and is stopped. A database server is spared only when the turn's mark can be read on it.
Postgres writes its workers' titles over their environment, so they follow their server.

## What the status counts and names

`trantor capacity` shows per machine how much is left over, and names the largest five by
program, size and owner. A `node` or `python` script is named by its package or file name:

* orphans of ended runs;
* database servers a finished run left, which are never stopped;
* idle orphans of an agent session: owner known from the session markers, older than
  `idleOrphanMs` (60 minutes) and with at most `idleCpuMs` (6 seconds) of processor time over
  `idleWindowMs` (10 minutes). They are counted and named, never stopped, because their session
  may still want them. Services and protected programs are left out. The count needs ten
  minutes of samples before it shows such an orphan.

## Known gaps

* On Linux, a service running under `systemd --user` becomes the parent of the orphans below it,
  instead of PID 1. The guardian does not see those as orphans.
* A program that writes over its own environment shows no run mark. This is verified for
  Postgres workers; Redis renames itself the same way but has not been checked. A Redis server
  a turn started may therefore still be stopped at the turn end.

## State and manual inspection

The bus directory contains `resource-guardian-state.json` (ownership, episodes, pending
stops and outbox), `resource-guardian-status.json` (last sample) and
`resource-guardian-observations.jsonl` (dry-run review log). Mac logs go to
`resource-guardian.log`; Linux logs go to the service journal. State files have mode 0600.

`node bin/resource-guardian.mjs status` reads local status. `once` performs a sample using
the configured mode; `run` monitors continuously. Do not run a second watcher beside the
installed service. `trantor duty down` removes/stops the watcher with the other duty services.

The focused drill is `node --test test/runner/test-resource-guardian.mjs`. It uses fake
process tables, a fake clock, injected signals and scratch service paths. It never sends
signals to live processes or installs a service in the operator's home. The live orphan
process drill is reserved for integration review with explicit enforcement enabled.
