#!/usr/bin/env node
import { serviceSpec } from "../lib/service-catalog.mjs";
// Keep herdr alive across reboot; Trantor restores opted-in orchestrators after its server returns.
// Server lifetime and conversation restore are separate: `trantor open` resumes the project session.
import { isMain } from "../lib/is-main.mjs";
import { existsSync, writeFileSync, unlinkSync, mkdirSync, chmodSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { HERDR_SIGN_IDENTIFIER, ensureHerdrSigned } from "../lib/herdr-signing.mjs";
import { nodeResolverSnippet } from "../lib/launch-node.mjs";
import { programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir } from "../lib/project.mjs";

const LABEL = serviceSpec("herdr").label;
const PLIST = join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
const LOG = "/tmp/trantor-herdr-server.log";
const RESTORE_LOG = "/tmp/trantor-herdr-restore.log";
const RESTORE_SCRIPT = join(homedir(), "Library", "LaunchAgents", "trantor-herdr-restore.sh");
// #15497: a NAMED executable launcher so macOS Login Items shows "trantor-herdr", not "bash".
const LAUNCHER = serviceLauncherPath(busDir(), "trantor-herdr");
const LAUNCHCTL = process.env.TRANTOR_LAUNCHCTL_BIN || "/bin/launchctl";
const D = "\x1b[2m", R = "\x1b[0m";

const shellQuote = value => `'${String(value).replaceAll("'", `'\\''`)}'`;

export function herdrBin() {
  if (process.env.TRANTOR_HERDR_BIN) return process.env.TRANTOR_HERDR_BIN;
  // launchd runs with a minimal PATH, so the absolute path has to be baked in at install time.
  for (const p of [join(homedir(), ".local/bin/herdr"), "/opt/homebrew/bin/herdr", "/usr/local/bin/herdr"]) {
    if (existsSync(p)) return p;
  }
  try {
    const found = execFileSync("/usr/bin/which", ["herdr"], { encoding: "utf8" }).trim();
    if (found) return found;
  } catch { /* not on PATH either */ }
  return "";
}

// #14646: node is resolved at EXEC time — `command -v node` against the PATH exported below,
// then the stable Homebrew/Intel symlinks. The old default pinned `process.execPath`, which under
// Homebrew is a versioned Cellar path that `brew upgrade node` deletes.
export function restoreScriptBody({ herdr = "herdr", cli = join(dirname(fileURLToPath(import.meta.url)), "cli.mjs"), log = RESTORE_LOG } = {}) {
  return `#!/bin/bash
PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin\${PATH:+:\$PATH}"
export PATH
HERDR_BIN=\${TRANTOR_HERDR_BIN:-${shellQuote(herdr)}}
# #13914: launchd's PATH has no ~/.local/bin, where herdr's installer puts it, and \`trantor restore\`
# calls herdr by name: without this line the boot restore died on "trantor restore needs herdr".
case "$HERDR_BIN" in */*) PATH="$(dirname "$HERDR_BIN"):$PATH"; export PATH ;; esac
TRANTOR_CLI=\${TRANTOR_CLI_PATH:-${shellQuote(cli)}}
RESTORE_LOG=\${TRANTOR_RESTORE_LOG:-${shellQuote(log)}}
${nodeResolverSnippet({ override: "TRANTOR_NODE_BIN" })}
MARKER_DIR=\${TRANTOR_RESTORE_MARKER_DIR:-/tmp}
BOOT_KEY=\${TRANTOR_RESTORE_BOOT_KEY:-$(/usr/sbin/sysctl -n kern.boottime 2>/dev/null | sed -E 's/.*sec = ([0-9]+).*/\\1/')}
WAIT_SECONDS=\${TRANTOR_RESTORE_WAIT_SECONDS:-60}
SLEEP_SECONDS=\${TRANTOR_RESTORE_SLEEP_SECONDS:-1}

if [[ ! "$BOOT_KEY" =~ ^[0-9]+$ ]]; then
  echo "$(date -u '+%FT%TZ') herdr restore skipped: could not determine boot time" >> "$RESTORE_LOG"
  exit 0
fi
MARKER="$MARKER_DIR/trantor-herdr-restore-$BOOT_KEY.done"
if [ -d "$MARKER" ]; then exit 0; fi

elapsed=0
while [ "$elapsed" -lt "$WAIT_SECONDS" ]; do
  if "$HERDR_BIN" status 2>/dev/null | grep -q 'status: running'; then
    if mkdir "$MARKER" 2>/dev/null; then
      echo "$(date -u '+%FT%TZ') herdr is running; restoring opted-in Trantor orchestrators" >> "$RESTORE_LOG"
      "$NODE_BIN" "$TRANTOR_CLI" restore >> "$RESTORE_LOG" 2>&1
      result=$?
      echo "$(date -u '+%FT%TZ') trantor restore exited $result" >> "$RESTORE_LOG"
    fi
    exit 0
  fi
  sleep "$SLEEP_SECONDS"
  elapsed=$((elapsed + 1))
done
echo "$(date -u '+%FT%TZ') herdr did not answer status within $WAIT_SECONDS seconds; restore skipped" >> "$RESTORE_LOG"
exit 0
`;
}

// What the plist's `bash -lc` ran (#15497). Idempotent: a second server exits 1 and KeepAlive
// would respawn it every 10s, so bail out unless the socket is free. One command per line so the
// doctor can read the `exec` line and check herdr still exists.
export function launcherBody(bin, restoreScript = RESTORE_SCRIPT) {
  return `/bin/bash ${shellQuote(restoreScript)} >/dev/null 2>&1 &
${shellQuote(bin)} status 2>/dev/null | grep -q 'status: running' && exit 0
exec ${shellQuote(bin)} server
`;
}

export function plistBody(launcher = LAUNCHER) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  ${programArgumentsXml(launcher)}
  <key>RunAtLoad</key><true/>
  <!-- Restart a server that DIED, never one that stopped cleanly (herdr server stop) or one that
       bailed because another was already up. -->
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>${LOG}</string>
  <key>StandardErrorPath</key><string>${LOG}</string>
</dict>
</plist>
`;
}

// Wired = the LAUNCHER runs the restore script before checking herdr (the plist only names the
// launcher now, so the wiring check reads the launcher, not the plist).
export function restoreWired(launcher, script) {
  return String(launcher || "").includes("trantor-herdr-restore.sh")
    && String(script || "").includes("restore >> \"$RESTORE_LOG\"")
    && String(script || "").includes("trantor-herdr-restore-$BOOT_KEY.done")
    // #13914: a script that never puts herdr on PATH cannot restore anything; report it unwired.
    && String(script || "").includes('PATH="$(dirname "$HERDR_BIN"):$PATH"');
}

function main() {
const cmd = process.argv[2] || "status";
const uid = process.getuid();

if (cmd === "refresh-restore") {
  if (!existsSync(PLIST)) throw new Error("no herdr login agent installed; install it when herdr is stopped: trantor herdr install");
  const bin = herdrBin();
  if (!bin) throw new Error("herdr binary not found");
  writeFileSync(RESTORE_SCRIPT, restoreScriptBody({ herdr: bin }));
  chmodSync(RESTORE_SCRIPT, 0o755);
  console.log("updated the restore script; running herdr and launchd were left untouched");
} else if (cmd === "install") {
  const bin = herdrBin();
  if (!bin) {
    console.error("herdr is not installed — get it first: curl -fsSL https://herdr.dev/install.sh | sh");
    process.exit(1);
  }
  // #14579: re-sign under a FIXED identifier so macOS TCC keeps matching the Screen Recording
  // grant across herdr updates (ad-hoc identifiers change on every release; herdr self-updates
  // outside Trantor, so the check is idempotent — already-signed is a no-op). Failure is non-fatal.
  const resign = ensureHerdrSigned(bin);
  if (resign.outcome === "resigned") {
    console.log(`herdr re-signed as ${HERDR_SIGN_IDENTIFIER} with ${resign.identity} — Screen Recording survives herdr updates`);
  } else if (resign.outcome === "already") {
    console.log(`herdr is already signed as ${HERDR_SIGN_IDENTIFIER} — Screen Recording survives herdr updates`);
  } else if (resign.outcome === "failed") {
    console.error(`warning: herdr was NOT re-signed — ${resign.reason}`);
  }
  mkdirSync(dirname(PLIST), { recursive: true });
  writeFileSync(RESTORE_SCRIPT, restoreScriptBody({ herdr: bin }));
  chmodSync(RESTORE_SCRIPT, 0o755);
  // #15497: the named launcher holds the idempotent launch body; the plist just points at it.
  const launcher = writeServiceLauncher({ bus: busDir(), name: "trantor-herdr", body: launcherBody(bin), login: true });
  writeFileSync(PLIST, plistBody(launcher));
  let running = false;
  try { running = /status:\s*running/.test(execFileSync(bin, ["status"], { encoding: "utf8" })); } catch { /* server down */ }
  if (running) {
    // #14774: this launchd job IS the running server; booting it out kills every restored pane.
    console.log("herdr is already running; left the server and every pane alive — the updated plist takes effect at next login");
  } else {
    // bootout first so a re-install replaces rather than stacks
    try { execFileSync(LAUNCHCTL, ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" }); } catch { /* not loaded */ }
    try {
      execFileSync(LAUNCHCTL, ["bootstrap", `gui/${uid}`, PLIST], { stdio: "ignore" });
    } catch (e) {
      console.error(`wrote ${PLIST} but launchctl bootstrap failed: ${e?.message || e}`);
      process.exit(1);
    }
  }
  console.log(`herdr's server now starts at login (${bin} server)`);
  console.log(`${D}plist: ${PLIST}   log: ${LOG}   restore log: ${RESTORE_LOG}${R}`);
} else if (cmd === "remove") {
  try { execFileSync(LAUNCHCTL, ["bootout", `gui/${uid}/${LABEL}`], { stdio: "ignore" }); } catch { /* not loaded */ }
  if (existsSync(PLIST)) { unlinkSync(PLIST); console.log("removed the herdr login agent"); }
  else console.log("no herdr login agent installed");
} else if (cmd === "status") {
  const installed = existsSync(PLIST);
  let loaded = false;
  try {
    loaded = execFileSync(LAUNCHCTL, ["list"], { encoding: "utf8" }).split("\n").some(l => l.includes(LABEL));
  } catch { /* launchctl unavailable */ }
  let running = false;
  try { running = /status:\s*running/.test(execFileSync(herdrBin() || "herdr", ["status"], { encoding: "utf8" })); } catch { /* server down */ }
  let wired = false;
  try { wired = restoreWired(readFileSync(LAUNCHER, "utf8"), readFileSync(RESTORE_SCRIPT, "utf8")); } catch { /* missing helper */ }
  console.log(`login agent: ${installed ? "installed" : "not installed"}${installed ? ` (${loaded ? "loaded" : "NOT loaded"})` : ""}`);
  console.log(`herdr server: ${running ? "running" : "not running"}`);
  console.log(`Trantor restore: ${wired ? "wired after herdr starts" : "not wired"}`);
  if (!installed) console.log(`${D}install it so panes survive a reboot: trantor herdr install${R}`);
} else {
  console.log("usage: trantor herdr install | refresh-restore | remove | status");
  process.exit(1);
}
}

if (isMain(import.meta.url)) main();
