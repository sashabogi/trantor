# Configuration and data files

## Which file holds the hub URL?

Normally **`~/.agent-bus/config.json`**: `hubs[project]` pins a project and `url` is the global fallback. The Node resolver checks `RELAY_URL`, then the project pin, then `url`, then `http://127.0.0.1:4477`. `trantor hub list` prints that provenance; `hub set PROJECT URL` and `hub unset PROJECT` change pins. Sources: [lib/project.mjs:239](../../lib/project.mjs#L239), [lib/project.mjs:248](../../lib/project.mjs#L248), [bin/cli.mjs:50](../../bin/cli.mjs#L50).

The shared Node bus-directory resolver uses `AGENT_BUS_DIR`, then `RELAY_DATA_DIR`, then `~/.agent-bus`. This is not universal: the runner's log directory and several scratch files, the profile command and crew window tracking use the home-directory path directly. The desktop identity module honors `AGENT_BUS_DIR`, while its hub resolver also honors `RELAY_URL`. Sources: [lib/project.mjs:166](../../lib/project.mjs#L166), [bin/crew-runner.mjs:193](../../bin/crew-runner.mjs#L193), [bin/crew-runner.mjs:390](../../bin/crew-runner.mjs#L390), [bin/profile.mjs:20](../../bin/profile.mjs#L20), [bin/crew/core.mjs:119](../../bin/crew/core.mjs#L119), [desktop/src-tauri/src/identity.rs:16](../../desktop/src-tauri/src/identity.rs#L16).

The desktop retries an unreadable/partial configuration and retains its last successfully parsed value before falling back to loopback. The CLI's inline `enroll` branch is another exception: it reads only the global `url` from `~/.agent-bus/config.json`. Sources: [desktop/src-tauri/src/identity.rs:275](../../desktop/src-tauri/src/identity.rs#L275), [bin/cli.mjs:255](../../bin/cli.mjs#L255).

## Client configuration

Paths below use the normal home-directory layout. Consult the source column for override behavior.

| Location / field | Purpose and owner | Source |
| --- | --- | --- |
| `~/.agent-bus/config.json`: `url`, `hubs` | Client hub routing, edited by hub pin commands and config writers. | [lib/project.mjs:248](../../lib/project.mjs#L248) |
| `config.json`: `projectsRoot` | Local project folder; `TRANTOR_DEV_ROOT` overrides it, otherwise defaults to `~/development`. | [lib/project.mjs:113](../../lib/project.mjs#L113) |
| `config.json`: `seats` | Project → local directory and agent declarations, managed by `trantor seats`. This is configuration, separate from observed peer presence. | [lib/seats.mjs:12](../../lib/seats.mjs#L12) |
| `config.json`: `agents.default`, `agents.disabled` | Launch preferences used when selecting default/available agents. | [lib/agent-preferences.mjs:14](../../lib/agent-preferences.mjs#L14) |
| `config.json`: `resumeOnRestore`, `frozenProjects`, `dismissedSessions` | Restore opt-in and exclusions. `trantor restore enable/disable PROJECT` edits the opt-in. | [bin/crew/restore.mjs:44](../../bin/crew/restore.mjs#L44) |
| `config.json`: `ownerIdentity` | Desktop owner identity selection; explicit `TRANTOR_IDENTITY` or `RELAY_OWNER_IDENTITY` takes precedence. | [desktop/src-tauri/src/identity.rs:23](../../desktop/src-tauri/src/identity.rs#L23), [identity.rs:46](../../desktop/src-tauri/src/identity.rs#L46) |
| `config.json`: `enrollSocket` | Unix socket of the [enrolment service](../guide/add-a-machine.md#run-seats-under-an-ordinary-account). New seats of this account ask it for their invite; an owner key in the same account is not used for that. Unset, nothing changes. | [lib/enroll.mjs](../../lib/enroll.mjs) |
| `enroll-service.json` in the bus directory of the account that installed the service | Its settings: the name of the owner key, hub per project, extra seat names, group and socket. No key material. Written by `trantor enroll-service install`, removed by `uninstall`. | [lib/enroll-broker/service.mjs](../../lib/enroll-broker/service.mjs) |
| `/var/lib/trantor-enroll/issued.json` | Public keys the service let in, by seat name. It decides which names may get a new key. Kept by `uninstall`. | [lib/enroll-broker/ledger.mjs](../../lib/enroll-broker/ledger.mjs) |
| `config.json`: `lowBalance`, `lowQuotaPct` | Balance warning thresholds read by the hub's balance view. | [hub/routes/admin.mjs:436](../../hub/routes/admin.mjs#L436) |
| `config.json`: `seatMachine`, `projects[project].seatMachine` | Machine where `trantor up` starts new seats and `trantor run` runs heavy jobs; see [below](#default-machine-for-new-seats). | [lib/seat-placement.mjs](../../lib/seat-placement.mjs) |
| `config.json`: `runMinFreeMb` | Free memory in megabytes the default machine needs for `trantor run`; with less, the job runs here. 2048 when unset. | [lib/run/place.mjs](../../lib/run/place.mjs) |
| `config.json`: `live.open` | This Mac's Live opening preference: `self` (default) or `sign`. Live's enabled, retention and phone settings belong to the hub's store and `/live/settings`, not this file. | [Live guide](../guide/live.md) |
| `~/.agent-bus/live-status/<hub-hash>.json` | Last observed enabled status for agent brief hints, separate for each hub. Unknown means on; publishing always checks the hub again. | [lib/live-brief.mjs](../../lib/live-brief.mjs) |
| `config.json`: `healthHeartbeat` | Opts a runner into machine-health heartbeats when machine identity is valid. | [bin/crew-runner.mjs:1818](../../bin/crew-runner.mjs#L1818) |
| `config.json`: `dispatcherBridgeGrant` | Selects the evidence bridge's grant; `RELAY_DISPATCHER_BRIDGE_GRANT` overrides it. | [hub/store.mjs:472](../../hub/store.mjs#L472) |
| `~/.agent-bus/profile.json` | Declared plans/tier per provider, written by `trantor profile set`; consumed by the Advisor. It does not prove current provider quota. | [bin/profile.mjs:20](../../bin/profile.mjs#L20), [bin/profile.mjs:43](../../bin/profile.mjs#L43), [bin/advise.mjs:62](../../bin/advise.mjs#L62) |
| `~/.agent-bus/autonomy.json` | Local defaults and project overrides for harness/acts/baton dials. Default commit/push/deploy are false; reads enforce push requiring commit and deploy requiring push. | [lib/autonomy.mjs:8](../../lib/autonomy.mjs#L8), [lib/autonomy.mjs:44](../../lib/autonomy.mjs#L44) |
| `<checkout>/.trantor/project.json` | Committed stable project ID. Resolver precedence is explicit `RELAY_PROJECT`, seat-worktree path, marker, Git identity, then directory fallback. | [lib/project.mjs:47](../../lib/project.mjs#L47), [lib/project.mjs:86](../../lib/project.mjs#L86) |
| `~/.agent-bus/keys/<sanitized-name>.json` | Identity metadata and file-held key material or public-only stubs. macOS Keychain service `trantor-identity` holds migrated private keys. | [lib/identity.mjs:31](../../lib/identity.mjs#L31), [lib/identity.mjs:70](../../lib/identity.mjs#L70) |
| `~/.agent-bus/.env`, `secrets.json`, `secrets.file.json` | Fallback environment, names-only secret manifest and explicitly selected file backend. macOS provider secrets use Keychain service `trantor`; backend selection is platform/config dependent. | [lib/secrets.mjs:9](../../lib/secrets.mjs#L9), [lib/secrets.mjs:19](../../lib/secrets.mjs#L19) |

## Runtime records and external tools

| Location | Meaning | Source |
| --- | --- | --- |
| `~/.agent-bus/crew-windows.txt` | Tab-separated pane/window registry: project, kind, persona, handle, optional agent and model. Crew state code reads/writes it; a registry row alone is not liveness proof. | [bin/crew/core.mjs:119](../../bin/crew/core.mjs#L119), [bin/crew/state.mjs:11](../../bin/crew/state.mjs#L11) |
| `~/.agent-bus/orch-sessions.txt` | Tab-separated project and native conversation ID, used for cold-start orchestrator resolution. `orch-sessions.log` records changes with previous/new IDs and writer. | [lib/project.mjs:171](../../lib/project.mjs#L171), [lib/project.mjs:197](../../lib/project.mjs#L197) |
| `~/.agent-bus/worktrees/<project>/<seat>` | Seat Git worktree, with branch `seat/<seat>`. | [lib/seat-worktree.mjs:20](../../lib/seat-worktree.mjs#L20), [lib/seat-worktree.mjs:32](../../lib/seat-worktree.mjs#L32) |
| `~/.agent-bus/harvest-<project>.json` | Receipts linking a landed seat SHA to integration SHA/card; written by harvest and consumed by sync. | [lib/harvest.mjs:11](../../lib/harvest.mjs#L11), [lib/harvest.mjs:30](../../lib/harvest.mjs#L30) |
| `~/.agent-bus/logs/<persona>-<project>.jsonl` | Runner boot notes and turn records. `.shipped-<persona>-<project>` is the byte cursor; its `.down` sibling tracks a reporting outage. | [bin/crew-runner.mjs:207](../../bin/crew-runner.mjs#L207), [lib/telemetry-ship.mjs:38](../../lib/telemetry-ship.mjs#L38) |
| `err-<persona>-<project>.txt`, `pending-<persona>-<project>.json`, `park-<persona>-<project>.json` under the bus directory | Runner error output, deferred message state and parking evidence. | [bin/crew-runner.mjs:390](../../bin/crew-runner.mjs#L390), [bin/crew-runner.mjs:411](../../bin/crew-runner.mjs#L411) |
| `turn-<persona>-<project>.txt`, `envelope-…json`, `turnstamp-…json` | Turn prompt, structured output envelope and watchdog timing state. | [bin/crew-runner.mjs:956](../../bin/crew-runner.mjs#L956), [bin/crew-runner.mjs:1027](../../bin/crew-runner.mjs#L1027) |
| `~/.agent-bus/state/<project>/<sanitized-seat>--<card>.json` | Derived working-memory sidecar, with a sibling `.ops.jsonl` journal for replay/forensics. | [lib/state/store.mjs:32](../../lib/state/store.mjs#L32) |
| `~/.agent-bus/handoffs/` | Handoff artifacts shared by hooks and successor-session tooling. | [hooks/lib/handoff.mjs:32](../../hooks/lib/handoff.mjs#L32) |
| `~/.config/herdr/herdr.sock` | External herdr's local socket used by the desktop adapter. This checkout establishes that socket contract, not herdr's complete configuration schema. | [desktop/src-tauri/src/herdr.rs:29](../../desktop/src-tauri/src/herdr.rs#L29) |
| `~/Library/LaunchAgents/com.trantor.herdr.plist`, `trantor-herdr-restore.sh` | Generated herdr login service and restore script. Logs are `/tmp/trantor-herdr-server.log` and `/tmp/trantor-herdr-restore.log`. | [bin/herdr-agent.mjs:12](../../bin/herdr-agent.mjs#L12) |
| `~/.token-scrooge/` | Registry, call ledger, model cache and capabilities. Scrooge supports `SCROOGE_HOME` and optional `SCROOGE_ENV_FILE`. | [engine/bin/scrooge:42](../../engine/bin/scrooge#L42) |

## Hub/server configuration

The hub selects data using `RELAY_DATA_DIR` and `RELAY_STATE`; JSON mode uses `bus.json`. `RELAY_STORE=pg`/`postgres` selects Postgres. `RELAY_DATABASE_URL` or `POSTGRES_URL` can select it implicitly; generic `DATABASE_URL` is read only when the store is explicitly Postgres. `RELAY_ORG_ID` selects the organization. Source: [hub.mjs:35](../../hub.mjs#L35).

For Linux deployment, the installer writes bind address, enrollment settings, bootstrap token and storage configuration to the protected `hub.env` in the chosen config directory. It renders the service user, executable, checkout and data directory into the systemd unit. Sources: [Linux installer](../../deploy/install-linux-hub.sh), [service template](../../deploy/trantor-hub.service).

`configs/dispatcher-policy.json` and `configs/model-catalog.json` must accompany the hub package: startup checks they exist before importing dispatcher code. These are shipped inputs, while active dispatcher policies and evidence are managed by the durable service. Source: [hub/startup-config.mjs:4](../../hub/startup-config.mjs#L4), [lib/dispatcher/policy.mjs:22](../../lib/dispatcher/policy.mjs#L22), [lib/dispatcher/operations.mjs:119](../../lib/dispatcher/operations.mjs#L119).

Legacy lesson migration supplements discovered project names with the comma-separated `TRANTOR_LEGACY_PROJECTS` environment setting. No deployment-specific project names are built in. Source: [lib/lessons.mjs:10](../../lib/lessons.mjs#L10). See [release and deploy](release-and-deploy.md) for service lifecycle.

### Default machine for new seats

`trantor up` picks the machine in this order: `--machine`, `TRANTOR_UP_HERE=1` (this machine), a named seat that already lives here, `projects[project].seatMachine`, `seatMachine`, then this machine. The value is a routing ID from `trantor machine list`, or `here`. For example, `trantor config set seatMachine buildbox`.

When the machine surely started nothing, the seat starts here and one line on stderr says why. That covers a machine that does not answer or has no fresh health report, a project without a checkout there, an agent CLI that is missing or signed out there, and a Claude seat on a machine where the user is root, because Claude Code does not run unattended as root. Of several agents, only those that cannot start there start here.

When it is unclear whether a seat started there, nothing starts here and the error stays. The other machine reports the difference in two fields of its `trantor up --json` answer, `nothingStarted` and `notStarted`, so it needs a Trantor CLI that has them. A start with `--machine` never falls back.

### Crew seat retirement

Machine `config.json` accepts a `seatRetirement` setting, read when a runner starts:

```json
{
  "seatRetirement": {
    "idleHours": 2,
    "keep": { "trantor": ["codex-16"] }
  }
}
```

Idle seats retire after two hours by default; `idleHours: 0` disables idle retirement.
Exhausted seats retire after their known reset, or when no reset is known. Owed
messages, held questions, open cards (including testing gates), and pulse missions
hold retirement. An unreadable board or inbox also holds it. Every named keep seat
is retained, including the last seat in the list, without warning about its idle age.
Checks run at poll boundaries, so retirement can lag by one poll (up to 280 seconds).

Retirement writes `retired-<persona>-<project>.json` with the reason, session and
restart command, sends one status line, unregisters presence and exits the runner.
`trantor up <persona>` starts it again; its worktree and persona are retained.
`trantor doctor` shows the policy. Runners prune dead seat rows in their own project's
local `crew-windows.txt` every five minutes, after a five-minute startup grace,
using a successful process snapshot. Workspace and orchestrator rows remain intact.
