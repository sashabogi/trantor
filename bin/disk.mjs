#!/usr/bin/env node
import * as fs from "node:fs";
import { DiskProgress, DiskScanYield } from "../lib/disk-progress.mjs";
import { serviceSpec } from "../lib/service-catalog.mjs";
// --daily and --weekly are retained for existing launchers. The timer controls cadence.
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { readDiskCache, writeDiskCache, refreshDiskCache, DISK_CACHE_MAX_AGE } from "../lib/disk-cache.mjs";
import { runDisk, formatHuman, launchdPlist, diskLauncherBody } from "../lib/disk.mjs";
import { reloadLaunchAgent, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir } from "../lib/project.mjs";
import { reportScheduledDisk } from "../lib/disk-alerts.mjs";
import { diskJobStatus, installDiskTimer } from "../lib/disk-schedule.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function cleanupPausedUntil() {
  try {
    const until = Number(fs.readFileSync(join(busDir(), 'disk-heartbeat-run.at'), 'utf8'));
    return until > Date.now() ? until : 0;
  } catch { return 0; }
}

async function install() {
  const paused = cleanupPausedUntil();
  if (paused) {
    console.log(`Automatic disk cleanup remains paused until ${new Date(paused).toISOString()}; timer installation skipped.`);
    return;
  }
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
                            reproducible scratch output (.agent-bus-out/.scratch) and build
                            dirs in seat worktrees with no live turn, a live seat's idle
                            .agent-bus-out build output with no process in it, seat opencode
                            sessions idle >14 days, stale Trantor cargo targets and declared excess
                            builds. Personal artifacts and run copies with unknown fetch status stay.
                            The first automatic cleanup notifies projects and waits 24 hours,
                            unless less than 3% of the disk is free.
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
const pausedUntil = cleanupPausedUntil();
if (pausedUntil && !dryRun && (periodic || args.includes('--pressure'))) {
  const result = { paused: true, pausedUntil: new Date(pausedUntil).toISOString(), results: [] };
  console.log(args.includes('--json') ? JSON.stringify(result) : `Automatic disk cleanup paused until ${result.pausedUntil}.`);
  process.exit(0);
}
const passArgs = periodic && !dryRun ? [...args, "--clean"] : args;
if (!periodic && !args.includes("--clean") && !args.includes("--refresh-cache")) {
  const cached = readDiskCache(homedir());
  if (!cached || cached.partial || Date.now() - Date.parse(cached.generated) > DISK_CACHE_MAX_AGE) refreshDiskCache(homedir());
  if (args.includes("--json")) console.log(JSON.stringify({ report: cached, results: [], cached: true, refreshing: !cached || cached.partial || Date.now() - Date.parse(cached.generated) > DISK_CACHE_MAX_AGE }));
  else if (cached) console.log(`Measured ${cached.generated}; sizes refresh in the background. Cleanup rechecks every folder.\n${formatHuman(cached)}`);
  else console.log("Measuring disk use in the background; run trantor disk again shortly. No files changed.");
  process.exit(0);
}
// Preview and guardian share checkpoints; only one process may advance them.
const scanLock = join(homedir(), ".agent-bus", "disk-scan.lock");
fs.mkdirSync(dirname(scanLock), { recursive: true });
try {
  const pid = Number(fs.readFileSync(scanLock, "utf8"));
  try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") fs.unlinkSync(scanLock); }
} catch {}
try { fs.writeFileSync(scanLock, String(process.pid), { flag: "wx", mode: 0o600 }); }
catch (error) {
  if (error.code !== "EEXIST") throw error;
  console.log("Disk measurement already running; completed folders remain available in trantor disk.");
  process.exit(0);
}
process.once("exit", () => { try { if (fs.readFileSync(scanLock, "utf8") === String(process.pid)) fs.unlinkSync(scanLock); } catch {} });
const checkpoint = new DiskProgress({ fs, home: homedir() });
if (checkpoint.state.complete) {
  fs.unlinkSync(checkpoint.path);
  checkpoint.reset();
}
let outcome;
try {
  outcome = await runDisk({ args: passArgs, automatic: periodic || args.includes("--pressure"), checkpoint });
  if (outcome.report.partial) checkpoint.save();
  else checkpoint.finish();
} catch (error) {
  if (!(error instanceof DiskScanYield)) throw error;
  const partial = checkpoint.partial();
  writeDiskCache(homedir(), partial);
  if (!args.includes("--refresh-cache")) console.log(args.includes("--json") ? JSON.stringify({ report: partial, results: [] }) : formatHuman(partial));
  process.exit(0);
}
const { report, results, json } = outcome;
writeDiskCache(homedir(), report);
if (args.includes("--refresh-cache")) process.exit(0);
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
