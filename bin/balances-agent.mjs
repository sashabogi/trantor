#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stableNodeExec } from "../lib/launch-node.mjs";
import { reloadLaunchAgent, programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir, hostId, knownProjects, localProjectNames, readConfig, resolveProjectInfo } from "../lib/project.mjs";
import { clearCollectorFailed, COLLECTOR_MARKER, markCollectorFailed } from "../lib/collector-health.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { sessionContext, signedGet } from "../hooks/lib/api.mjs";
import { snapshotPayload } from "../lib/balances.mjs";
import { publishBudgetSnapshot } from "../lib/balance-publish.mjs";
import { createBudgetPublisher, machineHasWorkingSeat, probeBudgetSnapshot } from "../lib/budget-publisher.mjs";
import { createReleaseWatch } from "../lib/release-restart.mjs";

export const BALANCES_LABEL = "com.trantor.balances";
const SELF = fileURLToPath(import.meta.url);
const BALANCES_SCRIPT = join(dirname(SELF), "balances.mjs");
const xml = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

// #15497: launchd execs a NAMED launcher script (<bus>/launchers/trantor-balances) instead of
// `bash -c`, so macOS Login Items shows the collector by name, not a "bash" row. The resolver
// body lives in the script; #14646 still holds — node resolves at exec time against the PATH here.
export const BALANCES_LAUNCHER = "trantor-balances";
export const balancesLauncherBody = (script = SELF) => stableNodeExec(script, ["run"]);
export function balancesPlist({ bus, home = homedir(), path = process.env.PATH || "/usr/bin:/bin", context = sessionContext(),
  launcher = serviceLauncherPath(bus, BALANCES_LAUNCHER) }) {
  const env = { AGENT_BUS_DIR: bus, HOME: home, PATH: path, RELAY_SESSION: context.session, RELAY_PROJECT: context.project };
  if (context.hub) env.RELAY_URL = context.hub;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${BALANCES_LABEL}</string>
${programArgumentsXml(launcher)}
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([key, value]) => `<key>${key}</key><string>${xml(value)}</string>`).join("")}</dict>
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
<key>StandardOutPath</key><string>${xml(join(bus, "balances-launchd.log"))}</string>
<key>StandardErrorPath</key><string>${xml(join(bus, "balances-launchd.log"))}</string>
</dict></plist>
`;
}

// The projects this machine can sign for: pinned to a hub, checked out in the projects folder, or
// the working folder itself when a Trantor marker or seat worktree names it.
export function enrolledProjects(cwd = process.cwd(), env = process.env) {
  const names = new Set([...knownProjects(), ...localProjectNames(env)]);
  const here = resolveProjectInfo(cwd, env);
  if (here.via === "marker" || here.via === "worktree") names.add(here.project);
  return [...names].sort();
}

const flag = (argv, name) => { const at = argv.indexOf(name); return at >= 0 ? String(argv[at + 1] || "") : null; };

// #14753: an empty project signs as "<host>:" and the shared hub answers 401, so up refuses it.
// #15136: so does a folder name the hub never enrolled (the home folder signed for two days).
// `--duty <session>` is how `trantor duty up` installs: the duty seat's identity, whatever the folder.
export function installContext(argv = [], context = sessionContext(), env = process.env, { projects = enrolledProjects() } = {}) {
  const duty = flag(argv, "--duty");
  if (duty !== null) {
    const [agent, project] = duty.split(":");
    if (!agent || !project || duty.startsWith("-")) throw new Error("balances collector: --duty needs the duty seat's session (<agent>:<project>)");
    const hub = flag(argv, "--hub");
    const context = { session: duty, project };
    if (hub && !hub.startsWith("-")) context.hub = hub;
    return context;
  }
  const named = flag(argv, "--project");
  const project = named !== null ? named : context.project;
  const available = projects.length ? `enrolled projects: ${projects.join(", ")}` : "no enrolled project was found on this machine";
  if (!project || project.startsWith("-")) throw new Error(`balances collector needs a project identity: run \`up\` from a project checkout or pass --project <name> (${available})`);
  if (!projects.includes(project)) {
    const what = named !== null ? `--project "${project}"` : `this folder ("${project}")`;
    throw new Error(`balances collector: ${what} is not an enrolled Trantor project, and the hub answers 401 to a project it has never seen; pass --project <name> (${available})`);
  }
  const session = named !== null && !env.RELAY_SESSION ? `${context.session.split(":")[0]}:${project}` : context.session;
  return { session, project };
}

function errorDetail(result) {
  const detail = String(result.error?.message || result.stderr || result.stdout || `balances exited with status ${result.status ?? "unknown"}`).trim();
  return detail.slice(0, 1000);
}

export function runBalancesOnce({
  bus = busDir(),
  script = BALANCES_SCRIPT,
  runner = spawnSync,
  log = message => console.error(message),
} = {}) {
  mkdirSync(bus, { recursive: true });
  const marker = join(bus, COLLECTOR_MARKER);
  const failedBefore = existsSync(marker);
  const result = runner(process.execPath, [script, "--json", "--require-push"], {
    encoding: "utf8",
    env: process.env,
    timeout: 120000,
    maxBuffer: 4 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status === 0 && !result.error) {
    if (failedBefore) {
      rmSync(marker, { force: true });
      log(`${BALANCES_LABEL}: collector recovered`);
    }
    return 0;
  }
  if (!failedBefore) {
    writeFileSync(marker, `${errorDetail(result)}\n`, { mode: 0o600 });
    log(`${BALANCES_LABEL}: ${errorDetail(result)}`);
  }
  return Number.isInteger(result.status) && result.status !== 0 ? result.status : 1;
}

export function scheduledBudgetPublisher({
  bus = busDir(),
  script = BALANCES_SCRIPT,
  publish = publishBudgetSnapshot,
  machine = machineLabel(readConfig()) || hostId(),
  now = Date.now,
  get = signedGet,
  log = message => console.error(message),
} = {}) {
  return createBudgetPublisher({
    now,
    log,
    hasWorkingSeat: async () => {
      const response = await get("/peers", { timeoutMs: 2500 });
      return response.ok && machineHasWorkingSeat({ peers: response.json?.peers, machine, now: now() });
    },
    probe: async () => {
      const { loadProfile } = await import("./profile.mjs");
      const profile = loadProfile().providers || {};
      try {
        const balances = await probeBudgetSnapshot({ script });
        return snapshotPayload(balances, { machine: hostId(), profile, ts: now() });
      } catch (error) {
        return { ...snapshotPayload([], { machine: hostId(), profile, ts: now() }), probeError: error.message };
      }
    },
    // The marker dates the outage from its first failed publish; `trantor doctor` reads its age.
    publish: async snapshot => {
      try { await publish(snapshot, { required: true, now }); }
      catch (error) { markCollectorFailed(bus, error.message); throw error; }
      clearCollectorFailed(bus);
    },
  });
}

function launchctl(args) {
  return execFileSync("launchctl", args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
}

async function main() {
  const cmd = process.argv[2] || "status";
  const bus = busDir();
  const plist = join(homedir(), "Library", "LaunchAgents", `${BALANCES_LABEL}.plist`);
  const service = `gui/${process.getuid?.() ?? 0}/${BALANCES_LABEL}`;
  if (cmd === "run") {
    const tick = scheduledBudgetPublisher({ bus });
    // #15783: after each round, a newer installed version replaces this process.
    const watchRelease = createReleaseWatch({ label: BALANCES_LABEL, log: message => console.error(message) });
    await tick();
    watchRelease();
    setInterval(() => { void tick().then(watchRelease); }, 60_000);
  } else if (cmd === "once") {
    process.exitCode = runBalancesOnce({ bus });
  } else if (cmd === "up") {
    if (process.platform !== "darwin") throw new Error("balances collector requires launchd");
    const context = installContext(process.argv.slice(3));
    mkdirSync(bus, { recursive: true });
    mkdirSync(dirname(plist), { recursive: true });
    // #15497: named launcher so Login Items shows "trantor-balances"; a reinstall replaces it.
    writeServiceLauncher({ bus, name: BALANCES_LAUNCHER, body: balancesLauncherBody() });
    writeFileSync(plist, balancesPlist({ bus, context }), { mode: 0o600 });
    const reloaded = reloadLaunchAgent({ label: BALANCES_LABEL, plist, domain: `gui/${process.getuid?.() ?? 0}` });
    if (!reloaded.ok) throw new Error(reloaded.error);
    console.log(`${BALANCES_LABEL} installed${reloaded.pid ? ` (pid ${reloaded.pid})` : ""}; collecting every 10 minutes while seats work, 30 minutes when idle`);
  } else if (cmd === "down") {
    try { launchctl(["bootout", service]); } catch {}
    rmSync(plist, { force: true });
    clearCollectorFailed(bus);
    console.log(`${BALANCES_LABEL} stopped`);
  } else if (cmd === "status") {
    console.log(existsSync(plist) ? launchctl(["print", service]) : `${BALANCES_LABEL} not installed`);
  } else {
    throw new Error("usage: node bin/balances-agent.mjs up [--project <name>] [--duty <session> --hub <url>]|down|status|run|once");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === SELF) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
