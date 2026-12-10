// #14661: reload a LaunchAgent robustly. `launchctl bootout` returns before launchd finishes
// tearing the job down, so the bootstrap that follows can hit "Bootstrap failed: 5" — the
// wake-nudge incident left the agent unregistered while its escaped process kept polling.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// #15497: macOS Login Items names a background item after its ProgramArguments[0], so a plist
// that starts /bin/bash shows as "bash". Each service gets a named executable launcher under
// <bus>/launchers/ and its plist runs only that file; every writer uses these helpers.

const xmlEscape = (value) => String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

/** The launcher script path for a named Trantor service: <bus>/launchers/<name> (trantor-duty, …). */
export function serviceLauncherPath(bus, name) {
  return join(String(bus), "launchers", name);
}

/** Write a service launcher: #!/bin/bash shebang, `body` (what the plist's bash -c used to run),
 *  mode 0755 so launchd execs it directly and BTM names the Login Items row after the file.
 *  `login` keeps a plist that ran `bash -lc` on a login shell (its PATH found `trantor` and node).
 *  Overwrites in place — a reinstall replaces, it never stacks duplicates. */
export function writeServiceLauncher({ bus, name, body, login = false }) {
  const path = serviceLauncherPath(bus, name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `#!/bin/bash${login ? " -l" : ""}\n${String(body).replace(/\s+$/, "")}\n`, { mode: 0o755 });
  chmodSync(path, 0o755);   // writeFileSync does not re-chmod an existing file on reinstall
  return path;
}

/** The ProgramArguments XML pointing a plist at its named launcher — the array is JUST the script
 *  path, never /bin/bash, or macOS shows the item as "bash". */
export function programArgumentsXml(launcherPath) {
  return `<key>ProgramArguments</key><array><string>${xmlEscape(launcherPath)}</string></array>`;
}

// Installers reload through here: bootout (a not-loaded job, "No such process" included, is the
// normal fresh install), a bounded wait for the label to leave `launchctl list`, bootstrap
// retried once against the same race — a bootstrap that still fails is an ERROR, never a
// silent success with the job unloaded.

// Synchronous sleep — the installers are execFileSync-synchronous end to end.
const sleepMs = (ms) => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

// `launchctl list` prints PID\tStatus\tLabel rows; the label counts as loaded only when a row's
// LAST field is the label exactly — a longer label ending in the same suffix must not match.
export function labelLoaded(text, label) {
  return String(text || "").split("\n").some((line) => {
    const cols = line.trim().split("\t");
    return cols.length >= 3 && cols[cols.length - 1] === label;
  });
}

// The job's pid from the same rows ("-" when loaded but not running); 0 when absent.
export function labelPid(text, label) {
  for (const line of String(text || "").split("\n")) {
    const cols = line.trim().split("\t");
    if (cols.length >= 3 && cols[cols.length - 1] === label) {
      const pid = Number(cols[0]);
      return Number.isInteger(pid) && pid > 0 ? pid : 0;
    }
  }
  return 0;
}

// The default launchctl: BY NAME so drills stub it on PATH (duty.mjs's convention), never throwing
// — a failed call is a status, and the reload logic decides what it means.
const defaultLaunchctl = (argv) => {
  try {
    const stdout = execFileSync("launchctl", argv, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
    return { status: 0, stdout: String(stdout || "") };
  } catch (e) { return { status: Number.isInteger(e.status) ? e.status : 1, stdout: String(e.stdout || "") }; }
};

// Reload {label, plist} in {domain} (e.g. "gui/501"). Returns { ok: true, pid } — pid 0 when the
// row shows "-" — or { ok: false, error }: the job is NOT loaded and the caller must say so.
export function reloadLaunchAgent({ label, plist, domain, launchctl = defaultLaunchctl, waitMs = 1500, pollMs = 100, attempts = 2 }) {
  if (!label || !plist || !domain) return { ok: false, error: "reloadLaunchAgent requires label, plist and domain" };
  launchctl(["bootout", `${domain}/${label}`]);   // "No such process" is the fresh-install case
  // Wait for the teardown to land: bootstrapping while launchd still holds the label is the race.
  for (let waited = 0; labelLoaded(launchctl(["list"]).stdout, label) && waited < waitMs;) {
    sleepMs(pollMs);
    waited += pollMs;
  }
  let last = null;
  for (let i = 0; i < Math.max(1, attempts); i++) {
    if (i) { sleepMs(pollMs); launchctl(["bootout", `${domain}/${label}`]); }
    last = launchctl(["bootstrap", domain, plist]);
    if (last.status === 0) return { ok: true, pid: labelPid(launchctl(["list"]).stdout, label) };
  }
  return { ok: false, error: `launchctl bootstrap ${domain} ${plist} failed with status ${last ? last.status : "unknown"} — the job is NOT loaded` };
}
