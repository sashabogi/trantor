import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { launcherBody, plistBody, restoreScriptBody, restoreWired } from "../../bin/herdr-agent.mjs";

const herdr = "/opt/herdr";
// #14646: no `node:` argument exists to pass — the script must resolve node at exec time
// (`command -v node` against the PATH it exports, then the stable Homebrew/Intel symlinks).
// The old default pinned process.execPath: under Homebrew that is a versioned Cellar path
// that `brew upgrade node` deletes.
const script = restoreScriptBody({ herdr, cli: "/srv/example/trantor/bin/cli.mjs", log: "/tmp/trantor-herdr-restore.log" });
// #15497: the launch body lives in the named launcher; the plist execs only that launcher.
const plist = launcherBody(herdr, "/Users/example/Library/LaunchAgents/trantor-herdr-restore.sh");
assert.ok(plist.indexOf("trantor-herdr-restore.sh") < plist.indexOf("status: running"), "launcher starts restore watcher before server status check");
const herdrPlist = plistBody("/Users/example/.agent-bus/launchers/trantor-herdr");
assert.ok(herdrPlist.includes("<key>ProgramArguments</key><array><string>/Users/example/.agent-bus/launchers/trantor-herdr</string></array>"), herdrPlist);
assert.ok(!herdrPlist.includes("/bin/bash"), "the plist never names /bin/bash");
assert.ok(script.includes("TRANTOR_RESTORE_WAIT_SECONDS:-60"));
assert.ok(script.includes("trantor-herdr-restore-$BOOT_KEY.done"));
assert.ok(script.includes("\"$NODE_BIN\" \"$TRANTOR_CLI\" restore >> \"$RESTORE_LOG\" 2>&1"));
assert.match(script, /NODE_BIN="\$\{TRANTOR_NODE_BIN:-\$\(command -v node 2>\/dev\/null\)\}"/, "node resolves at exec time, from PATH");
assert.ok(!/Cellar\/node/.test(script), "no versioned Homebrew Cellar node path is baked in");
assert.equal(restoreWired(plist, script), true);
assert.equal(restoreWired(plist, ""), false);

const root = mkdtempSync(join(tmpdir(), "herdr-login-restore-"));
try {
  const fakeHerdr = join(root, "herdr");
  const fakeCli = join(root, "cli.mjs");
  const restoreLog = join(root, "restore.log");
  const markerDir = join(root, "markers");
  mkdirSync(markerDir);
  writeFileSync(fakeHerdr, "#!/bin/sh\nif [ \"$HERDR_FAKE_RUNNING\" = 1 ]; then echo 'status: running'; exit 0; fi\necho 'status: stopped'; exit 1\n");
  chmodSync(fakeHerdr, 0o755);
  writeFileSync(fakeCli, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(join(root, "restore-calls.log"))}, 'called\\n');\n`);
  const generated = join(root, "restore.sh");
  // no `node:` argument: the script finds node itself, at exec time, through PATH
  writeFileSync(generated, restoreScriptBody({ herdr: fakeHerdr, cli: fakeCli, log: restoreLog }));
  chmodSync(generated, 0o755);
  const env = { ...process.env, TRANTOR_RESTORE_MARKER_DIR: markerDir, TRANTOR_RESTORE_BOOT_KEY: "123", TRANTOR_RESTORE_WAIT_SECONDS: "2", TRANTOR_RESTORE_SLEEP_SECONDS: "0", TRANTOR_RESTORE_LOG: restoreLog };
  const first = spawnSync("/bin/bash", [generated], { encoding: "utf8", env: { ...env, HERDR_FAKE_RUNNING: "1" } });
  assert.equal(first.status, 0, first.stderr);
  const second = spawnSync("/bin/bash", [generated], { encoding: "utf8", env: { ...env, HERDR_FAKE_RUNNING: "1" } });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(readFileSync(join(root, "restore-calls.log"), "utf8"), "called\n", "boot marker suppresses KeepAlive duplicate");

  const downLog = join(root, "down.log");
  const down = spawnSync("/bin/bash", [generated], { encoding: "utf8", env: { ...env, TRANTOR_RESTORE_BOOT_KEY: "456", TRANTOR_RESTORE_LOG: downLog, HERDR_FAKE_RUNNING: "0" } });
  assert.equal(down.status, 0, down.stderr);
  assert.equal(readFileSync(join(root, "restore-calls.log"), "utf8"), "called\n", "herdr down never invokes restore");
  assert.match(readFileSync(downLog, "utf8"), /restore skipped/);
} finally {
  rmSync(root, { recursive: true, force: true });
}

// #13914: launchd hands the restore script a bare environment, and herdr's installer puts it in
// ~/.local/bin, which the script's default PATH never named, so `trantor restore` died on "needs
// herdr" at every boot. Run it the way launchd does: no inherited PATH, herdr outside the defaults.
const launchdRoot = mkdtempSync(join(tmpdir(), "herdr-launchd-path-"));
try {
  const localBin = join(launchdRoot, ".local", "bin");
  mkdirSync(localBin, { recursive: true });
  const fakeHerdr = join(localBin, "herdr");
  writeFileSync(fakeHerdr, "#!/bin/sh\necho 'status: running'\n", { mode: 0o755 });
  const found = join(launchdRoot, "found.txt");
  const fakeCli = join(launchdRoot, "cli.mjs");
  writeFileSync(fakeCli, `import { execFileSync } from 'node:child_process'; import { writeFileSync } from 'node:fs';
let at = ''; try { at = execFileSync('/bin/sh', ['-c', 'command -v herdr'], { encoding: 'utf8' }).trim(); } catch {}
writeFileSync(${JSON.stringify(found)}, at);\n`);
  const generated = join(launchdRoot, "restore.sh");
  writeFileSync(generated, restoreScriptBody({ herdr: fakeHerdr, cli: fakeCli, log: join(launchdRoot, "restore.log") }), { mode: 0o755 });
  const run = spawnSync("/bin/bash", [generated], { encoding: "utf8", env: {
    HOME: launchdRoot, TRANTOR_NODE_BIN: process.execPath, TRANTOR_RESTORE_MARKER_DIR: launchdRoot,
    TRANTOR_RESTORE_BOOT_KEY: "789", TRANTOR_RESTORE_WAIT_SECONDS: "2", TRANTOR_RESTORE_SLEEP_SECONDS: "0" } });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(found, "utf8"), fakeHerdr, "trantor restore finds herdr by name under launchd's PATH");
  const unpatched = script.replace(/^case "\$HERDR_BIN".*$/m, "");
  assert.equal(restoreWired(plist, unpatched), false, "a script that never puts herdr on PATH reads unwired");
  console.log("herdr restore under launchd PATH: 2 passed");
} finally {
  rmSync(launchdRoot, { recursive: true, force: true });
}

const installRoot = mkdtempSync(join(tmpdir(), "herdr-install-running-"));
try {
  const fakebin = join(installRoot, "bin");
  const fakeHerdr = join(fakebin, "herdr");
  const fakeLaunchctl = join(fakebin, "launchctl");
  const launchctlCalls = join(installRoot, "launchctl-calls.log");
  mkdirSync(fakebin, { recursive: true });
  writeFileSync(fakeHerdr, "#!/bin/sh\nif [ \"$HERDR_FAKE_RUNNING\" = 1 ]; then echo 'status: running'; exit 0; fi\necho 'status: stopped'; exit 1\n", { mode: 0o755 });
  writeFileSync(fakeLaunchctl, `#!/bin/sh\nprintf '%s\\n' "$*" >> ${JSON.stringify(launchctlCalls)}\n`, { mode: 0o755 });
  writeFileSync(join(fakebin, "codesign"), "#!/bin/sh\necho 'Identifier=com.trantor.herdr' >&2\necho 'TeamIdentifier=TEAM' >&2\necho 'Authority=Developer ID Application: Test' >&2\n", { mode: 0o755 });
  const cli = fileURLToPath(new URL("../../bin/herdr-agent.mjs", import.meta.url));
  const installCli = running => {
    writeFileSync(launchctlCalls, "");
    return spawnSync(process.execPath, [cli, "install"], {
      encoding: "utf8", timeout: 10000,
      env: { ...process.env, HOME: installRoot, PATH: `${fakebin}:${process.env.PATH}`,
        TRANTOR_HERDR_BIN: fakeHerdr, TRANTOR_LAUNCHCTL_BIN: fakeLaunchctl, HERDR_FAKE_RUNNING: running ? "1" : "0" },
    });
  };
  const running = installCli(true);
  assert.equal(running.status, 0, running.stderr);
  assert.equal(readFileSync(launchctlCalls, "utf8"), "", "a running herdr is never booted out or bootstrapped");
  assert.match(running.stdout, /left the server and every pane alive/);
  assert.match(running.stdout, /next login/);
  assert.ok(existsSync(join(installRoot, "Library", "LaunchAgents", "com.trantor.herdr.plist")));
  assert.ok(existsSync(join(installRoot, "Library", "LaunchAgents", "trantor-herdr-restore.sh")));

  const stopped = installCli(false);
  assert.equal(stopped.status, 0, stopped.stderr);
  const stoppedCalls = readFileSync(launchctlCalls, "utf8");
  assert.match(stoppedCalls, /bootout .*com\.trantor\.herdr/);
  assert.match(stoppedCalls, /bootstrap .*com\.trantor\.herdr\.plist/);
  console.log("herdr install running/stopped: 2 passed");
} finally {
  rmSync(installRoot, { recursive: true, force: true });
}
