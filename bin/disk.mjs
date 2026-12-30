#!/usr/bin/env node
import { serviceSpec } from "../lib/service-catalog.mjs";
// --daily and --weekly are retained for existing launchers. The timer controls cadence.
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { runDisk, formatHuman, launchdPlist, diskLauncherBody } from "../lib/disk.mjs";
import { reloadLaunchAgent, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir } from "../lib/project.mjs";
import { reportScheduledDisk } from "../lib/disk-alerts.mjs";
import { diskJobStatus, installDiskTimer } from "../lib/disk-schedule.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

async function install() {
  if (platform() === "linux") {
    const system = userInfo().uid === 0;
    const dir = installDiskTimer({ scriptPath: join(ROOT, "bin", "disk.mjs"), system });
    console.log(`installed: ${dir}/trantor-disk.timer\nhourly, safe tier only. Logs: journalctl ${system ? "" : "--user "}-u trantor-disk.service`);
    if (!system) console.log(`For unattended runs after logout: loginctl enable-linger ${userInfo().username}`);
    return;
  }
  if (platform() !== "darwin") {
    console.error("trantor disk install: launchd is macOS-only; run `trantor disk --clean` from cron elsewhere");
    process.exit(1);
  }
  const agentDir = join(homedir(), "Library", "LaunchAgents");
  const plistPath = join(agentDir, serviceSpec("disk").label + ".plist");
  const logPath = join(homedir(), ".agent-bus", "disk-launchd.log");
  const bus = busDir();
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(dirname(logPath), { recursive: true });
  // #15497: the named launcher carries the resolver body; Login Items shows "trantor-disk".
  writeServiceLauncher({ bus, name: "trantor-disk", body: diskLauncherBody(join(ROOT, "bin", "disk.mjs")) });
  writeFileSync(plistPath, launchdPlist({ bus, logPath }));
  const uid = userInfo().uid;
  // #14661: reload through bootout-wait-bootstrap; if launchd still refuses, the legacy load -w is
  // the fallback — and a bootstrap that fails BOTH ways is an error, never a quiet "installed".
  const launchctl = (argv) => { const r = exec("launchctl", argv); return { status: r.status ?? 1, stdout: String(r.stdout || "") }; };
  const reloaded = reloadLaunchAgent({ label: "com.trantor.disk", plist: plistPath, domain: `gui/${uid}`, launchctl });
  if (!reloaded.ok && exec("launchctl", ["load", "-w", plistPath]).status !== 0) {
    console.error(`trantor disk install: launchctl refused ${plistPath} (bootstrap and load -w both failed) — the hourly job is NOT installed`);
    process.exit(1);
  }
  console.log(`installed: ${plistPath}\nruns hourly (safe tier only). Log: ${logPath}`);
}

function exec(file, args) {
  return spawnSync(file, args, { encoding: "utf8" });
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
  console.log(`trantor disk — where the space went, and the provably safe slice to reclaim

  trantor disk              report only (also prints exactly what the safe tier would delete)
  trantor disk --dry-run    the same report, explicit — never cleans
  trantor disk --clean      keep seat worktrees intact. Trim owned broken simulators, build
                            output (DerivedData, *.xcresult, target/) idle 2+ days, stale
                            scratch (.agent-bus-out/.scratch entries idle 2+ days) and build
                            dirs in seat worktrees with no live turn, a live seat's idle
                            .agent-bus-out build output with no process in it, seat opencode
                            sessions idle >14 days, stale Trantor cargo targets, trantor run
                            results idle >3 days (newest per project stays) and declared excess
                            builds.
  trantor disk --json       machine-readable report
  trantor disk install      hourly launchd job or Linux systemd timer
                            (system timer as root, user timer otherwise)
                            (reinstall to upgrade an older job)
  trantor disk job          is the scheduled job installed and loaded? (--json)

A machine whose account has no login session cannot keep the macOS LaunchAgent
loaded; its machine heartbeat runs this janitor once an hour instead. The
machine check says which way a machine cleans itself.

Linux also scans /tmp/opencode checkouts for stale .agent-bus-out entries.
Declare diskProjects.<project>.buildFolders with path and keepNewest in ~/.agent-bus/config.json.
Additional exact .agent-bus-out roots: diskScratchRoots in ~/.agent-bus/config.json.
Live processes protect their cwd, command paths and test HOME/TMPDIR.`);
  process.exit(0);
}
if (args[0] === "install" && !args.includes("--dry-run")) { await install(); process.exit(0); }
if (args[0] === "job") {
  const status = diskJobStatus({});
  if (args.includes("--json")) console.log(JSON.stringify(status, null, 2));
  else console.log(status.installed ? status.running ? `installed and running — ${status.detail}` : `installed but NOT running — ${status.detail}` : `NOT installed — ${status.detail}`);
  process.exit(0);
}

// Old agents invoke the same policy.
const periodic = ["--hourly", "--daily", "--weekly"].some(flag => args.includes(flag));
const dryRun = args.includes("--dry-run");
const passArgs = periodic && !dryRun ? [...args, "--clean"] : args;
const { report, results, json } = await runDisk({ args: passArgs });
if (json) {
  process.stdout.write(`${JSON.stringify({ report, results }, null, 2)}\n`);
} else {
  process.stdout.write(formatHuman(report));
  if (results.length) {
    console.log(`\ncleaned: ${results.filter((r) => r.ok).length}, failed: ${results.filter((r) => !r.ok).length}`);
    for (const r of results.filter((r) => !r.ok)) console.log(`  FAILED ${r.type} ${r.path || r.id || ""}: ${r.error}`);
  }
}
if (periodic && !dryRun) await reportScheduledDisk(report, results);
