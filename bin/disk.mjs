#!/usr/bin/env node
// trantor disk — report where the disk went; --clean runs the safe tier ONLY;
// install wires a daily 09:00 launchd job; --daily (or the legacy --weekly) is what
// that job runs (safe clean, then exactly ONE summary message on the bus for the operator).
import { spawnSync } from "node:child_process";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { mkdirSync, writeFileSync } from "node:fs";
import { homedir, platform, userInfo } from "node:os";
import { runDisk, formatHuman, launchdPlist, diskLauncherBody, diskSummary } from "../lib/disk.mjs";
import { reloadLaunchAgent, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir } from "../lib/project.mjs";
import { installDiskTimer } from "../lib/disk-schedule.mjs";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

async function sendWeeklyMessage(text) {
  // One message, signed, into the operator's project lane — never a wall of warnings.
  try {
    const { resolveProject, resolveHubInfo } = await import(join(ROOT, "lib/project.mjs"));
    const { sfetchJson } = await import(join(ROOT, "lib/signed-fetch.mjs"));
    const { loadOrCreate } = await import(join(ROOT, "lib/identity.mjs"));
    const project = resolveProject(process.cwd());
    const url = resolveHubInfo(project).url;
    await sfetchJson(`${url}/send`, {
      payload: { from: "trantor-disk", to: "all", project, kind: "disk", text },
      identity: loadOrCreate("trantor-disk", "agent"),
    });
  } catch (e) {
    process.stderr.write(`disk janitor: bus message failed: ${e.message}\n`);
  }
}

async function install() {
  if (platform() === "linux") {
    const system = userInfo().uid === 0;
    const dir = installDiskTimer({ scriptPath: join(ROOT, "bin", "disk.mjs"), system });
    console.log(`installed: ${dir}/trantor-disk.timer\ndaily at 09:00 (+ up to 15m jitter), safe tier only. Logs: journalctl ${system ? "" : "--user "}-u trantor-disk.service`);
    if (!system) console.log(`For unattended runs after logout: loginctl enable-linger ${userInfo().username}`);
    return;
  }
  if (platform() !== "darwin") {
    console.error("trantor disk install: launchd is macOS-only; run `trantor disk --clean` from cron elsewhere");
    process.exit(1);
  }
  const agentDir = join(homedir(), "Library", "LaunchAgents");
  const plistPath = join(agentDir, "com.trantor.disk.plist");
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
    console.error(`trantor disk install: launchctl refused ${plistPath} (bootstrap and load -w both failed) — the daily job is NOT installed`);
    process.exit(1);
  }
  console.log(`installed: ${plistPath}\nruns every day at 09:00 (safe tier only); result lands as one bus message. Log: ${logPath}`);
}

function exec(file, args) {
  return spawnSync(file, args, { encoding: "utf8" });
}

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h") || args[0] === "help") {
  console.log(`trantor disk — where the space went, and the provably safe slice to reclaim

  trantor disk              report only (also prints exactly what the safe tier would delete)
  trantor disk --dry-run    the same report, explicit — never cleans
  trantor disk --clean      run the SAFE tier: unavailable simulators, whole seat worktrees
                            idle 7+ days with no uncommitted changes (branch kept), build
                            output (DerivedData, *.xcresult, target/) idle 3+ days, stale
                            scratch (.agent-bus-out/.scratch entries idle 2+ days) and build
                            dirs in seat worktrees with no live turn, opencode sessions idle
                            >14 days. Everything else stays. Every removal is printed first.
  trantor disk --json       machine-readable report
  trantor disk install      daily 09:00 launchd job or Linux systemd timer
                            (system timer as root, user timer otherwise)
                            (runs --daily: clean + one bus message)

Linux also scans /tmp/opencode checkouts for stale .agent-bus-out entries.
Additional exact .agent-bus-out roots: diskScratchRoots in ~/.agent-bus/config.json.
Live processes protect their cwd, command paths and test HOME/TMPDIR.`);
  process.exit(0);
}
if (args[0] === "install") { await install(); process.exit(0); }

// #12269: daily cadence (--daily; --weekly kept as the old plist's flag). --dry-run wins.
const periodic = args.includes("--weekly") || args.includes("--daily");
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
if (periodic) await sendWeeklyMessage(diskSummary(report, results));
