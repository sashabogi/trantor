# Release and deploy

The repository has separate delivery paths for the npm CLI/plugin, the desktop DMG and the Linux hub service. npm's package allowlist includes the hub, CLI, hooks, libraries, configuration and engine; desktop assets are installed from GitHub Releases. Sources: [package.json:19](../../package.json#L19), [bin/app.mjs:2](../../bin/app.mjs#L2). This page describes those paths; no release or remote deployment was performed for this documentation card.

## CLI/plugin release

1. Update the release version consistently in `package.json`, `.claude-plugin/plugin.json`, both metadata/plugin entries of `.claude-plugin/marketplace.json`, and `kimi.plugin.json`. The release workflow compares all these values and rejects a tag that disagrees or a version already published. Source: [.github/workflows/release.yml:66](../../.github/workflows/release.yml#L66).
2. Run the integration gates. CI runs on pushes and pull requests to main using macOS; it runs shared suite setup, desktop typecheck/build, the desktop release-build gate and Rust tests. Sources: [.github/workflows/ci.yml:5](../../.github/workflows/ci.yml#L5), [.github/workflows/ci.yml:30](../../.github/workflows/ci.yml#L30).
3. Publish by pushing a `v*` tag matching the npm version, or by manual dispatch of `release.yml`. Manual dispatch defaults to `dry_run=true`. A normal main-branch push does not match the release workflow's tag trigger. Source: [.github/workflows/release.yml:23](../../.github/workflows/release.yml#L23).
4. The release job runs shared setup/gates, validates versions, checks packaged command targets and previews the npm tarball. It publishes with `npm publish --provenance --access public` using OIDC (`id-token: write`) on tag pushes or explicit non-dry manual runs. Sources: [.github/workflows/release.yml:37](../../.github/workflows/release.yml#L37), [.github/workflows/release.yml:93](../../.github/workflows/release.yml#L93), [.github/workflows/release.yml:122](../../.github/workflows/release.yml#L122).

Shared setup currently selects Node 22, pnpm 11.18.0 and npm 11.19.0, installs root/desktop dependencies and graft, removes runner identity variables, then runs the full suite. These are workflow pins at the audited revision, not recommendations for newer tool versions. Source: [.github/actions/suite-setup/action.yml:11](../../.github/actions/suite-setup/action.yml#L11).

## Desktop build, signing and distribution

Keep the app version identical in [desktop/package.json](../../desktop/package.json) and [tauri.conf.json](../../desktop/src-tauri/tauri.conf.json). Tauri runs `npm run build` and embeds `desktop/dist`.

The desktop build captures the root `package.json` CLI version as its required minimum (`desktop/src-tauri/build.rs`); bumping the CLI release therefore also bumps the next app build’s compatibility floor. Publish that CLI version before distributing the app. The app’s **Update CLI** action installs that exact version, then refreshes the Trantor Claude marketplace and plugin, and re-probes compatibility. A `TRANTOR_ROOT` development override must be updated as a checkout instead.

### Exercise the candidate before signing

Run these commands from the repository root in a logged-in macOS desktop session. Commit the version bump and desktop changes first. The runner needs Swift, Accessibility access for its launching terminal, herdr with pane scroll support, and Claude Code with credentials available in a temporary home (for example `CLAUDE_CODE_OAUTH_TOKEN`). The Chat check makes a live model request. Only the release operator runs this drill.

```sh
npm --prefix desktop run candidate:mac
TRANTOR_DRILL_APP="$PWD/desktop/src-tauri/target/release/bundle/macos/Trantor.app" node bin/cli.mjs drill --mac
npm --prefix desktop run release:mac
```

Set `TRANTOR_DRILL_APP` to the actual app path for a custom Cargo target directory. Omit it for `/Applications/Trantor.app`. Both build commands stamp the Git commit into `Info.plist` before signing. Older unstamped apps can run the checks but cannot authorize a release. Set `APPLE_SIGNING_IDENTITY` to the full Developer ID identity for the release build.

The [runner](../../bin/drill-mac.mjs) starts a private hub, a private herdr server and the app in a temporary home under `.agent-bus-out/`. It checks both window restore cases, Terminal with inherited scrollback, Wide and Side native browser frames before and after close, and the selected Chat answer in Claude's tool result. A failed run prints its evidence directory. The Chat pane capture is private and may contain session text. Remove the printed directory after investigation.

The [release gate](../../bin/release-mac.mjs) reads `.agent-bus-out/drill-mac.json`. Every required check must pass on the same app version and full Git SHA less than two hours before release. Starting another run invalidates the previous result. For an emergency only, `TRANTOR_MAC_DRILL_OVERRIDE=1 npm --prefix desktop run release:mac` logs the bypass and reasons to stderr and `.agent-bus-out/mac-drill-overrides.jsonl`. Signing still requires the configured identity.

**When a desktop bug recurs, add a real-app check with the fix.** Register its name in `CHECKS` in [drill-mac-checks.mjs](../../bin/drill-mac-checks.mjs), exercise it in the runner, and cover its failure in [test-drill-mac.mjs](../../test/desktop/test-drill-mac.mjs). Confirm the broken candidate blocks release by name, then rebuild and rerun on the fix.

### Distribution

For iOS project generation, set `DEVELOPMENT_TEAM` to the Apple team ID in the environment read by [ios/project.yml](../../ios/project.yml). The separate [desktop-build-gate](../../bin/desktop-build-gate.mjs) checks Rust/JS Tauri major.minor version parity and runs release-mode Cargo checking.

The maintainer publication convention is an `app-v<version>` GitHub Release carrying the Tauri DMG from `desktop/src-tauri/target/release/bundle/dmg/`. The CLI's source gives `gh release create app-v<ver> …/Trantor_<ver>_aarch64.dmg` as the release-side step. Neither checked-in GitHub workflow automates this DMG publication: the release job publishes npm, and CI builds/checks desktop code. Sources: [bin/app.mjs:6](../../bin/app.mjs#L6), [.github/workflows/release.yml:122](../../.github/workflows/release.yml#L122), [.github/workflows/ci.yml:35](../../.github/workflows/ci.yml#L35).

**Notarization is a manual orchestrator release step.** The assigner confirmed on card #14811 that this procedure has been verified on every app release since 2.0.0. It runs outside the repository's CI automation and uses an `asc` credential stored in the maintainer's keychain, outside the repo. After the Developer ID signing build (`cd desktop && pnpm release:mac`, or `pnpm --dir desktop release:mac` from the repository root), run these steps in order. Replace `<dmg>` with the built DMG path and `<ver>` with its app version. The signing entry point is [desktop/package.json:11](../../desktop/package.json#L11); the manual steps and their expected result below are supplied by the orchestrator on card #14811.

1. Submit and wait: `asc notarization submit --file <dmg> --wait`.
2. Staple the ticket: `asc notarization staple --file <dmg> --confirm`. Its “artifact changed after stapling” message is harmless, as confirmed by the orchestrator.
3. Verify: `spctl -a -t open --context context:primary-signature -vv <dmg>`. The result **must say `Notarized Developer ID`** before publication.
4. Publish the notarized DMG: `gh release create app-v<ver> <dmg> --target main`.
5. Install the published release: `trantor app update`.

`trantor app install/update` selects the highest numeric version carrying a suitable DMG, preferring the CLI machine's architecture. The Rust update reader also compares versions numerically, skips draft releases and prefers an aarch64 asset. The in-app installer validates asset name and download origin, rejects running from a mounted/translocated bundle, downloads/mounts the DMG, replaces the running app bundle and relaunches it. Sources: [lib/app-release.mjs:18](../../lib/app-release.mjs#L18), [desktop/src-tauri/src/update.rs:129](../../desktop/src-tauri/src/update.rs#L129), [desktop/src-tauri/src/update.rs:18](../../desktop/src-tauri/src/update.rs#L18), [desktop/src-tauri/src/update.rs:166](../../desktop/src-tauri/src/update.rs#L166).

**Update-check timing and revision boundary:** at audited base `f00ddb90`, `useAppUpdate` checks on mount and every six hours. The assigner's answer on card #14811 reports an unpushed `410ba870` change to check **every 30 minutes and on focus, at most once per 10 minutes**. That is the requested newer timing, but it could not be verified from the available commit. Code location to verify when it lands: [desktop/src/v2/shell/useAppUpdate.ts:4](../../desktop/src/v2/shell/useAppUpdate.ts#L4). The timer only checks for releases; installation is a separate action through `app_update_install`. Source: [desktop/src-tauri/src/update.rs:100](../../desktop/src-tauri/src/update.rs#L100), [desktop/src-tauri/src/update.rs:166](../../desktop/src-tauri/src/update.rs#L166).

## Linux hub deployment

Copy the runtime checkout to the chosen install directory, then run
`deploy/install-linux-hub.sh --help` for configuration options. The install directory
defaults to `/srv/trantor`; set `TRANTOR_INSTALL_DIR` or pass `--install-dir` to change it.
The installer also accepts host, service user, data directory, configuration directory,
bind address, port and Node executable settings. Use `--render-dir` to inspect the
service unit and protected environment file without installing or starting services.
Source: [Linux installer](../../deploy/install-linux-hub.sh).

Installation requires root on Linux with systemd, Node/npm and openssl. The default
store is JSON; set `DATABASE_URL` to use an existing PostgreSQL database. Enrollment
uses enforced authentication and invites. The installer creates an initial bootstrap
token when none is supplied and preserves an existing `hub.env` on reinstall.
It renders the [service template](../../deploy/trantor-hub.service), installs runtime
dependencies, and enables and restarts the hub. Database provisioning and backup
scheduling are separate operations.

For an update, the release's runtime tree must remain coherent: `hub.mjs`, `hub/`, its imported libraries and required `configs/` travel together. The guarded restart first checks the hub directory/configuration, imports hub modules and runs `hub.mjs --smoke` using service environment values. It then reads `/health` and refuses a restart when persistence reports failure unless `--force` is explicitly supplied; an unreachable health endpoint prints a warning and proceeds. Only after those checks does it call `systemctl restart trantor-hub`. Source: [deploy/restart-hub.sh:5](../../deploy/restart-hub.sh#L5), [deploy/restart-hub.sh:31](../../deploy/restart-hub.sh#L31), [deploy/restart-hub.sh:48](../../deploy/restart-hub.sh#L48).

The restart helper's default environment file is the checkout's `deploy/hub.env`; `RELAY_ENV_FILE` overrides it, and `RELAY_HUB_URL` can override the health URL. Match those to the actual service rather than assuming the helper reads `/etc/trantor/hub.env` itself. Source: [deploy/restart-hub.sh:25](../../deploy/restart-hub.sh#L25).

Backups combine a `pg_dump` archive and hub data in a timestamped tarball under `/var/lib/trantor/backups`, retaining 30 days by default. Restore is destructive: it terminates database sessions, drops/recreates the database and replaces the data directory. Sources: [deploy/backup.sh:8](../../deploy/backup.sh#L8), [deploy/backup.sh:31](../../deploy/backup.sh#L31), [deploy/restore.sh:53](../../deploy/restore.sh#L53). See [tests](tests.md) for gates and [configuration](config-files.md) for source-of-truth locations.
