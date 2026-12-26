# Add a machine

A machine is a computer that runs seats: a laptop, a desktop in your office, or a server. Each computer needs its own agent CLIs and provider sign-ins. Trantor's hub holds the shared board and messages; the selected computer holds its checkout, worktrees and runner processes.

## Invite an ordinary account

Connect both computers to Tailscale, then on the computer running Trantor:

```sh
trantor machine list --tailnet --json
trantor machine invite --device <device-id> --name "Office computer"
```

Paste the printed `curl … | sudo sh` line into Terminal on the chosen computer. It enables Remote Login on macOS (through launchd, without granting Terminal Full Disk Access), or the installed OpenSSH service on Linux with systemd. It creates an ordinary account called `agents`, with an unusable password, and installs a new SSH public key for this one route. The private key stays on the inviting computer.

If you already made a standard account, use `--account <name>`. The script checks the account before changing anything and refuses administrator or sudo-enabled accounts. It preserves that account's password, rights and existing authorized keys. An existing `agents` account is not adopted implicitly. If Remote Login is restricted to selected users on macOS, only the chosen account is added. On Linux, a validated `Match User` block admits only this account through existing AllowUsers/AllowGroups restrictions; other accounts keep their prior policy. Earlier matching rules and explicit Deny rules are not overridden and may require administrator review.

The invited computer is checked against its network interface addresses (`ifconfig` on macOS, `ip -o addr` on Linux); setup does not need a working Tailscale command under sudo. If an existing standard account has never logged in and has no home folder, macOS creates it with `createhomedir` for that account only. Linux stops and asks an administrator to create the account's configured home folder with the correct ownership before retrying.

On macOS, setup also checks that port 22 answers on the invited address after enabling SSH. If it does not, the error directs you to turn on Remote Login in System Settings, allow the account, and run the invitation again. A completed account is retained for that retry.

To inspect the script without starting an invitation, run `trantor machine script [--account <existing-user>] --json`. It returns the same script with placeholders for the machine address, invitation origin, public key and answer secret.

The account setup can be run again. Repeating a download keeps the unused callback credential valid; it does not make a second account or add the same public key again. Each invocation gets at most 15 minutes. Ctrl+C cancels it. A successful callback closes the listener permanently. After setup, the machine check describes remaining installations, hub setup and sign-ins; joining does not install those tools or authenticate to providers.

With `--json`, stdout contains one JSON object per state: `waiting` (including `command` and `expiresAt`), `joined`, then `checked` with the full check report, or `failed`/`expired`. `checked` means the check ran, not that every step passed. A machine without Trantor yet has a provisional `joined-…` routing ID; the response names it. Local errors after the machine answers keep its SSH identity for recovery.

Keys, pinned host public keys and the route's SSH config live under `~/.agent-bus/machine-ssh/<id>/` (or the configured bus directory), with private permissions. Trantor's machine CLI, remote start/stop/swap, deny-list sync and remote jobs pass that config explicitly to SSH. Unmanaged routes keep their existing arguments and SSH configuration. The operator's `~/.ssh/config` and `~/.ssh/known_hosts` are not edited. A later host-key change remains an error. To use a managed route outside these callers, supply `ssh -F <managed-config-path> <account>@<address>` explicitly. Desktop terminal/code SSH callers do not yet select this managed config.

Removing a joined machine deletes its local key, host pin and config entry and prints a command to run yourself on the remote computer. For an account Trantor created, that command verifies its root-owned account record before deleting it. For an explicitly adopted account, it removes one matching invitation public-key line and the boot service; it retains the account and installed tools. Removal also refreshes the shared Git SSH config and removes the Git remote setup added for that machine. When the last managed machine is removed, it clears the project `core.sshCommand` setup added. Only recorded settings whose values still match are removed; normal remotes and your edits are preserved. The shared config remains usable for other hosts. Removal runs nothing remotely and stops no seats.

### Invitation trust and limits

The listener binds one local Tailscale address, never a wildcard or loopback address, and accepts connections only from the selected device's recorded Tailscale IPs. Requests have bounded headers, bodies, connections, rates and lifetimes. No proxy header can substitute for the socket's source address. The fetch code contains 256 random bits and is allowed to appear in the paste command and shell history. It only fetches the script; a different secret inside the script authenticates the callback. The callback secret reaches curl through stdin, not process arguments or sudo's command log. The full script is parsed as one function and called at the end; a truncated download before that call performs no setup.

HTTP here relies on Tailscale's encrypted device connection and your tailnet's device ownership/access policy. This is not a public Internet installer, an independent TLS identity proof, or protection from a compromised invited device, local root, the inviting account, a malicious local shell/curl/proxy setup, or a compromised Tailscale control plane. A process already running on the invited device can fetch its invitation and obtain the callback secret, supplying that device's claimed host keys. Anyone controlling the inviting account can use the SSH private key. Agents sharing the remote account can read each other's files. Ordinary-account separation does not sandbox those agents from each other or replace system permissions.

The root script writes SSH files as the target UID rather than following user-controlled paths as root. It records created accounts in a private root-owned directory. If account creation fails, cleanup verifies the system-assigned GeneratedUID on macOS or the unique creation tag and account record on Linux before removing only the account created in that run. It never deletes an adopted account or one with a changed identity. Unrecoverable interruptions or failed cleanup can still leave a partial account or lock directory; review that state before removing a stale lock or adopting the account with `--account`.

### macOS evidence job

The manually dispatched **machine join macOS root drill** workflow runs the real script with sudo on a disposable macOS runner, verifies new and pre-existing standard accounts (including one without a home folder) over SSH, and repeats setup. Network routing uses fixture interface addresses, and the Tailscale command deliberately fails to verify that setup does not depend on it. It publishes a text report, never account keys or callback credentials. It then runs the complete SSH setup with real downloads, verifies the account boot supervisor without a GUI login, checks a second run changes nothing, and exercises the removal line. This is not a reboot test and cannot establish behavior before FileVault unlock.

The report states whether the new account has a login keychain and whether documented credential paths exist. It performs no provider sign-in. Claude documents a `~/.claude/.credentials.json` fallback when macOS Keychain rejects writes; Codex supports `cli_auth_credentials_store = "file"` at `~/.codex/auth.json`; Kimi documents `~/.kimi-code/credentials/`. These are documented storage choices, not results of a successful sign-in in this job. See [Claude authentication](https://code.claude.com/docs/en/authentication#credential-management), [Codex credential storage](https://developers.openai.com/codex/auth/), and [Kimi data locations](https://www.kimi.com/code/docs/en/kimi-code-cli/configuration/data-locations.html). Actual provider sign-in persistence and a real unattended reboot remain separate operator checks.

## Install through the managed route

After the invitation answers, run this on the inviting computer using the saved routing ID:

```sh
trantor machine setup <routing-id> --project <project> --json
```

After installing Trantor, setup reads the machine’s routing ID and saves it before enrolling the account. The JSON stream ends with `{ok, steps, label, report}`. Each subsequent JSON state names that label; retries can still use the original `joined-<id>` label for the same invitation. A routing ID already owned by another saved machine stops setup. Single-step retries also resolve the ID.

Repeat `--project` for each project to copy. Each needs a local committed checkout, Git author name/email, and a hub address reachable from the new computer. A loopback hub pin is refused before setup changes anything.

Setup downloads pinned Node 22.24.0 from nodejs.org, verifies its official archive checksum, transfers a package of this Trantor CLI version, and installs herdr, Claude Code, Codex and Kimi under the account's home. Shell startup files expose the home-local tools to login and non-login Bash/Zsh sessions. Kimi uses the [official npm package](https://www.kimi.com/code/docs/en/kimi-code-cli/guides/getting-started).

The first root invitation also prepares boot startup: macOS uses a root-owned system LaunchDaemon whose `UserName` is the ordinary account; Linux enables lingering and setup installs a systemd user unit. The macOS job waits quietly until the home-local supervisor exists. The supervisor runs herdr, the resource guardian and a heartbeat for every requested project, restarting failed children with a growing pause capped at one minute. It does not need a GUI login. Logs and status are under `~/.agent-bus/machine-*`. Removal stops the boot service and restores Linux lingering when this invitation enabled it.

For each named project, setup writes the hub pin and creates `~/development/<project>` without an origin. A push of the local commit fills the copy; later pushes use Git's `receive.denyCurrentBranch=updateInstead`, which refuses to overwrite dirty work. The source checkout gets a `trantor-<id>` remote and a `core.sshCommand` of `ssh -F <bus-directory>/machine-ssh/config`. This shared OpenSSH file includes each managed machine’s config, passes other hosts to your existing SSH config, and works across Node and Trantor updates. Your SSH config stays untouched. A pre-existing custom `core.sshCommand` requires explicit reconciliation. The remote has the same Git author name and email as the source checkout.

The account is marked `enrollBy: "caller"`. The inviting computer authorizes its project heartbeat through caller enrollment; it does not copy an owner key or provider credentials. Sign in to each provider separately. Setup's final result uses `checkMachine`; installed agent tools can pass setup while that report still says provider sign-in is missing or unknown.

JSON output has one line per state change: `running`, `ok` (with `changed` when the step reports it), or `failed` (with `reason` and `next`). Every step has a time limit. A lost SSH connection is retried once; repeating the command keeps completed installations. To repeat one step and the final check:

```sh
trantor machine setup <routing-id> --project <project> --step kimi --json
```

Step IDs are `node`, `path`, `trantor`, `herdr`, `claude`, `codex`, `kimi`, `config`, `projects`, `enroll`, `services`, and `check`. The real unattended reboot and provider sign-ins remain operator checks.

## Prepare an unmanaged computer

1. Connect both computers to the same Tailscale network. Enable SSH on the computer that will run seats (Remote Login on macOS).
2. Install Node, the current Trantor CLI, and herdr there. Verify `node --version`, `trantor --version`, and `herdr --version` in an SSH session. Install and sign in to the agent CLI you want to use there too. Both computers need the Trantor release that provides `trantor machine`.
3. From the computer running the desktop app, connect once with `ssh your-login@device-name`. Verify the host key and configure your SSH key or Tailscale SSH access so future connections work without a password prompt. Put custom ports and keys in your SSH config.
4. Clone the project into the remote computer's configured projects folder (normally `~/development`). Keep its project ID the same. A project can record its ID with `trantor project <project>`.
5. Pin the project to the same hub with `trantor hub set <project> <hub-url>`. Use a URL reachable from both computers, rather than a loopback address. Run `trantor connect` from the remote checkout to wire its agent tools.
6. For an invite-only hub, the remote computer needs an authorized human key that can enroll its seats. If it has none, run `trantor invite --name office-computer --scope <project>:owner` on your authorized computer. On the remote computer, set `url` in `~/.agent-bus/config.json` to that hub (enrollment reads the global URL), run `trantor enroll <token>`, then set `ownerIdentity` to `human` in that config. Preserve its other config fields. The invite grants ownership only for the named project; the runners enroll with their own project write keys.

On Linux you can keep that human key away from the agents: see [run seats under an ordinary account](#run-seats-under-an-ordinary-account).

## Run seats under an ordinary account

A seat that starts for the first time needs an invite from the hub. Normally Trantor makes it with the owner key in the same account. Every agent in that account can read this key, and with it approve its own requests, change the rules or invite new owners.

On a Linux machine with systemd, two accounts keep them apart. One holds the owner key and runs the enrolment service. The other runs the seats and has no owner key. It reaches the service over a Unix socket and gets nothing from it but invites for seats.

1. Create the account for the seats and a group for the socket. Add only the seats' account to the group:

   ```sh
   sudo groupadd trantor-seats
   sudo useradd --create-home --groups trantor-seats seats
   ```

2. In the account that holds the owner key, set `ownerIdentity` and the hub in `~/.agent-bus/config.json`, then install the service. Name every project; there is no "all":

   ```sh
   sudo trantor enroll-service install --group trantor-seats --projects <project>,<other-project>
   ```

   If `sudo` doesn't find `trantor` or `node`, use `sudo env "PATH=$PATH" trantor …`. Seats with a name of your own (`trantor up --as reviewer …`) need `--seats reviewer` as well. To change the projects or names, run the install again. Install Node and Trantor where only root or this account can write. The installer checks Node, the whole Trantor package and its dependencies, and names the path if another account or group could change it.

3. In the seats' account, set up Trantor, the agent CLIs and the checkouts as above, but no owner key. Then point it to the service:

   ```sh
   trantor config set enrollSocket /run/trantor-enroll/enroll.sock
   ```

4. Check it with `trantor enroll-service status` in the first account and `trantor doctor` in the second. If the seats ran in the first account before, stop them there.

### What the service gives out

An invite for one seat name in one listed project. It is for an agent, may read and write in that project, lasts five minutes and works once. The service refuses people, other roles, other projects, names that aren't `<seat>:<project>`, the duty seat and the names of orchestrators. It takes at most 5 requests for a name and 40 in total in 10 minutes, and 40 and 300 in a day. The caller has to sign with the key it wants to enrol. The owner key never leaves the service, and neither it nor an invite is written to the log.

A name that is in use stays with its key. Only when the service itself let in the old key, for example because a seat lost its key file, does a new key take over the name, and the old key ends. Such an invite lasts 30 seconds. If the name belongs to a seat on another machine, or to one that enrolled before the service was there, the owner has to hand it over: `trantor invite --name codex:<project> --scope <project>:write --replace`.

If the service or the hub is away, the seat starts and says that it isn't enrolled, as it does without an owner key.

### What it doesn't protect against

- **Seats of the same account.** They share its files, so one can read the key of another, act as that seat, or replace its key. Seats that must not trust each other need separate machines.
- **Who is calling.** Node can't ask the kernel for the user behind a connection. The folder `/run/trantor-enroll` (0750) and the socket (0660) decide it: every account in the group can use the service, and all of them count as one. Root can too.
- **A token passed on.** The hub ties an invite to the name, not to the key. Another program in the group could spend it, but gets no more than it could have asked for.
- **A name that moves at the wrong moment.** If the owner gives a name to another machine within the 30 seconds of a replacement invite, that invite can still end the new key.
- **A seat that calls itself an orchestrator.** The hub believes what a session says about its kind when it registers. A key that never ran a seat can then do what an orchestrator may, such as choosing how a card is checked. It still can't approve anything, change the rules or invite.
- **A flood of requests.** An agent in the group can use up the limit or keep all 32 connections busy, so that no other new seat gets in for a while. Enrolled seats aren't affected.
- **A hub on the same machine that lets everyone in.** With `RELAY_ENROLL=tofu` on a loopback address, any local account enrols without an invite. Use `RELAY_ENROLL=invite`.

Remove it with `sudo trantor enroll-service uninstall`. Enrolled seats stay enrolled.

## Keep an idle machine visible

On the remote computer, run `trantor machine heartbeat install --project <project>` to send signed health readings to that project's hub every 30 seconds, even with no seats. The service tries the host's project key first. If the key is missing or refused, it tries the configured owner or discovers local human identities when no owner is set. One service runs per account. Reinstall to change the project. Setting `healthHeartbeat` to `false` pauses reporting.

The macOS LaunchAgent runs while you are logged in. Linux uses a systemd user service (a system service for root). For a user service to run after logout, enable lingering with `loginctl enable-linger "$(id -un)"`.

Check `trantor machine heartbeat status` for the last successful beat, the current error, and the log location. The next successful beat clears the error. On macOS, launchd writes errors to `~/.agent-bus/machine-heartbeat.log`. On Linux, status shows the journal command. `trantor doctor` warns when the service is missing, stopped, or failing to publish. Remove it with `trantor machine heartbeat uninstall`.

## Add and name it

Open **Settings → Machines → Add a machine**.

1. **Pick a computer.** The list shows macOS and Linux computers on Tailscale, their systems, and whether they are online. Computers already added appear last and cannot be selected. An offline computer says **Turn it on first**. After you select a computer, its name, projects and account choice appear. Its name is filled in; change it if you like. Only the current project is checked at first. Check any other open projects you want to copy there.
2. **Paste one line.** Choose **Create an account for agents**, or **Use an account that exists** and enter its short name. Choose **Get the line**, copy it, then paste it into Terminal on that computer. The window lists what the line changes, including the Trantor machine service that starts agent terminals with the computer. **Read the script** shows a read-only preview with placeholders for the address, key and reply secret. Trantor waits for the computer to answer and continues by itself. The line expires after 15 minutes; **New line** replaces an expired invitation. **Cancel invitation** removes the old line from the window; after cancellation, choose **New line** to start again.
3. **Trantor sets it up.** Each tool, project copy, access check and startup service has a progress row. Closing the window leaves setup running; the machine's card shows the same steps. **Try again** retries the failed step and runs a final check. If an early failure left later steps unstarted, **Continue unfinished steps** starts the next one.
4. **Agents.** Claude, Codex and Kimi show their sign-in status. **Sign in** opens a Trantor terminal connected to the invited account on that computer. Follow the provider's instructions, then choose **Close terminal and check**. An unknown sign-in status is shown as **Sign-in not confirmed**; it is not reported as signed in.
5. **Test.** Choose one included project and an installed agent. The test starts an agent there, asks it to make a commit on its own branch, then stops it. The card says **Ready** only after Trantor receives both the commit and confirmation that the test agent stopped. **Later** leaves an unfinished card at **Needs you** when no task is running. Reopen it with **Continue setup**.

Setup progress lasts while the app is running. Keep Trantor open while it works. Closing a sign-in terminal ends that sign-in command; it does not end the machine's setup. Provider sign-ins remain on the remote computer.

For a computer you have already prepared manually, the CLI's existing check-and-add path remains available:

```sh
trantor machine list --tailnet --json
trantor machine add --name "Office computer" --ssh worker@studio --json
trantor machine list --json
```

That command verifies the SSH route and tools before saving it. It does not run the invitation or installation flow.

## Start a seat there

Open **Add a seat → Machine**, choose the saved name, then choose an agent. **Default machine** is chosen for you, with the machine's name behind it when one is set. A seat that can't start there starts on this machine, and a line under the seats says why. **This machine** always means the computer the app runs on. A machine you choose by name never falls back. The picker requires a configured SSH route and a fresh health report. When no runner has reported yet, Trantor samples health over SSH and sends that real sample to the hub; this makes the first seat possible. A failed probe leaves the machine unavailable with a reason.

Trantor starts the seat in the remote project's checkout through herdr and verifies that it joined the hub on the selected machine. The seat's location caption uses your saved name. Its agent must be installed, enabled and signed in on that computer. Starting remotely does not copy a checkout or credentials.

From the CLI, use the routing ID printed by `machine list`:

```sh
trantor up codex --machine <routing-id> --json
```

To start new seats there without naming it each time, set it as the [default machine](../reference/config-files.md#default-machine-for-new-seats).

**Swap agent** shows the machine as fixed and keeps the replacement there. Moving a seat and its worktree to a different computer is not part of swapping.

Running seats send health reports every 30 seconds by default. An explicit `healthHeartbeat: false` in that computer's config opts out of the periodic reports. Reports older than 90 seconds require another successful SSH health probe for placement.

## Run heavy jobs there

`trantor run` runs one command on another machine with the files you have right now, uncommitted and new ones included:

```sh
trantor run -- npm test
trantor run --get playwright-report --timeout 1h -- npx playwright test
```

It goes to the [default machine](../reference/config-files.md#default-machine-for-new-seats), or to the one you name with `--machine <routing-id>`. `--machine here` keeps it on this one. You see the output live, the exit code is the command's own, and Ctrl+C ends the job there with everything it started. The same happens when the connection breaks or the time limit is over (30 minutes unless you set `--timeout`).

If the default machine doesn't answer or is short of memory, the command runs here and one line says why. That only happens before anything has started there. A machine you name never falls back.

- **Files.** Git decides what travels: every file in the checkout that git doesn't ignore. Environment files such as `.env` never travel, even if git tracks them. Pass a single variable with `--env NAME`. The folder there has no git history, so a command that asks git for something needs `--machine here`.
- **Packages.** With a lockfile for pnpm, npm or yarn, packages are installed on the first run and again when the lockfile or the Node version changes. `node_modules` and caches stay for the next run.
- **Results.** `--get <path>` brings a file or folder back to the same place here, also after a failure. After a failed command you only get files that this run wrote. If a command succeeds but a named result is missing, the exit code is 1.
- **Two runs at once.** Runs of the same checkout take turns, because they share one folder. Different checkouts run side by side, as many as the machine has [heavy job slots](harness.md).
- **Old folders.** They sit in `runs` in the other machine's bus folder. The next run removes those that nobody used for 14 days.

The other machine needs rsync and Node. Its Trantor version doesn't matter, because the part that runs the job is copied with your files. How much free memory it needs is the setting `runMinFreeMb` (2048). A Mac doesn't report its free memory in a usable way, so there the check is skipped.

## Remove it

In Settings → Machines, choose **Remove** beside its name and confirm. This deletes the saved route on the computer running the app; it neither stops remote seats nor deletes their work. Stop seats first if you no longer need them. Remote controls require the route, so add it again to regain access.

For a machine added with an invitation, the dialog then shows a cleanup line. **Copy** it and paste it into Terminal on that computer. It deletes the account Trantor created for agents; if the account already existed, it removes only Trantor’s key and services. Nothing runs there automatically. The line stays available until you close the dialog. Machines without invitation setup have no cleanup line.

```sh
trantor machine remove <routing-id> --json
```

## Machine reference

The local `config.json` stores `machines.<routing-id>` with `name` and `ssh`. The routing ID is read from the remote computer's configured `machineLabel`, or its existing host ID. The operator's name is separate so naming a computer does not change a running seat's identity or break existing SSH routes. Old entries containing only `ssh` remain usable and display their routing ID until replaced with a named entry. Names are local to this app's machine registry.

## Check setup without changing it

Run `trantor machine check --ssh your-login@device --project your-project --json` before adding a computer. Repeat `--project` for more checkouts, up to 20. Omit `--json` for a readable list.

The report has `steps` in this order: `reachable`, `hostKey`, `login`, `os`, `node`, `trantor`, `herdr`, `hub`, `heartbeat`, `agents`, `projects`. Each has an `id`, `state`, short `detail`, and one-sentence `next` action. States are `ok`, `missing`, `failed`, `waiting`, and `unknown`. A failed step leaves later steps waiting. A missing installation can still leave other independent facts visible. `ok: true` means the check returned a report; inspect the step states to see what needs attention.

The check never accepts a new host key, changes a file, installs a tool, or signs in to a provider. A new key must be verified and saved separately; a changed or revoked key fails and cannot be skipped. The login step names the user tried and says whether the destination omitted a user. The SSH port comes from SSH config, or defaults to 22.

The remote inventory runs in plain `sh`, so it can report missing Node. There are at most two SSH connections, each capped at 30 seconds, with a 10-second connection timeout. The second checks hub reachability from the remote computer. Replies are capped and decoded as data. Health fields are selected explicitly, and URLs containing credentials, query strings, fragments or paths are not reported or requested.

An older Trantor is compatible if `trantor machine self` works: its step stays `ok`, names both versions, and suggests updating. An unreadable version is `unknown`; a broken or unsupported `machine self` is `failed`. Older installations without the extra setup metadata report hub and requested checkout status as `unknown` until updated. The heartbeat status uses its recent successful beat, not just the existence of a service file. Agent entries distinguish installed from missing and signed in from signed out. Claude and Codex use their read-only authentication status commands; only a boolean is returned. Unsupported or unreadable sign-in status, including Kimi and OpenCode, is `unknown`.

`machine add` uses the same report for SSH, OS, tools and health before saving the name. Hub, heartbeat, agent and checkout gaps are setup guidance and do not prevent saving an otherwise usable machine. Checking never saves the machine.

## Test a machine end to end

After adding a machine, prove it can run a seat before trusting it with real cards:

```sh
trantor machine test <label> --project <name> --agent claude|codex|kimi --json
```

The command starts one fresh seat on that machine with `trantor up <agent> --machine <label> --await-contract` — no fixed name; the seat is called whatever `trantor up` claims, a name nobody held, so an old test seat can never be in the way — and sends it one small contract over the bus (make a single commit — a small file under `.agent-bus-out/` or an empty commit — and nothing else). Before the contract goes out, the command finds the seat's worktree on that machine with `git worktree list --porcelain` and reads the commit the branch starts from; the contract is verified when the branch has gained exactly that one commit, read from git over the saved SSH route. It never takes the seat's word for it. The whole run is capped at 10 minutes; the seat is stopped with `trantor down` on success, on failure, and on the time limit. Starts, SSH and stops all run asynchronously, so Ctrl+C, SIGTERM or a closed pipe cancels promptly: the start in flight is ended, whatever seat came up is stopped, and the verdict lands within seconds — well inside the app's 60-second kill window. What could not be confirmed by then (for example a stop no longer observable in time) is said plainly in the last line as `stopped: false` with the next step, never left unsaid.

Each state is one JSON line — `starting`, `working`, `stopping` — and the last line carries the verdict:

```json
{"ok":true,"commit":"9e71c…","branch":"seat/codex-7","stopped":true,"reason":"","next":""}
```

`stopped` is `true` only when the seat has left the bus and its process on that machine is gone. A run refuses to start — before anything moves — when the label is not in the registry, the project or agent is unknown, or the machine does not answer. On success the branch and worktree of the test are removed, unless something beyond the test commit is on them. Every failure names one plain reason (`machine does not answer`, `no checkout`, `signed out`, `did not commit in time`) with one next step.
