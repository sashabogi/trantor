# Add a machine

A machine is a computer that runs seats: a laptop, a desktop in your office, or a server. Each computer needs its own agent CLIs and provider sign-ins. Trantor's hub holds the shared board and messages; the selected computer holds its checkout, worktrees and runner processes.

## Prepare the computer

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

Open **Settings → Machines → Add a machine**. Select an online device from the tailnet list, then enter your own name, such as “Office Mac Studio.” Check the SSH destination; add your remote login name if needed. Choose **Check and add**.

Trantor makes a real SSH connection and checks Node, Trantor, herdr and a health sample. A failed check displays the error and saves nothing. An offline device cannot be selected. Refresh the list after connecting it to Tailscale.

The CLI provides the same setup:

```sh
trantor machine list --tailnet --json
trantor machine add --name "Office Mac Studio" --ssh alex@office-mac --json
trantor machine list --json
```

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

```sh
trantor machine remove <routing-id> --json
```

## Machine reference

The local `config.json` stores `machines.<routing-id>` with `name` and `ssh`. The routing ID is read from the remote computer's configured `machineLabel`, or its existing host ID. The operator's name is separate so naming a computer does not change a running seat's identity or break existing SSH routes. Old entries containing only `ssh` remain usable and display their routing ID until replaced with a named entry. Names are local to this app's machine registry.
