#!/usr/bin/env node
import { serviceSpec } from "../lib/service-catalog.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isMain } from "../lib/is-main.mjs";
import { stableNodeExec } from "../lib/launch-node.mjs";
import { reloadLaunchAgent, programArgumentsXml, serviceLauncherPath, writeServiceLauncher } from "../lib/launchd.mjs";
import { busDir, hostId, knownProjects, localProjectNames, readConfig, resolveHub, resolveProjectInfo } from "../lib/project.mjs";
import { load } from "../lib/identity.mjs";
import { sfetchJson } from "../lib/signed-fetch.mjs";
import { clearCollectorFailed, COLLECTOR_MARKER, markCollectorFailed } from "../lib/collector-health.mjs";
import { machineLabel } from "../lib/machine-label.mjs";
import { sessionContext, signedGet } from "../hooks/lib/api.mjs";
import { publishUsageEnabled } from "../hooks/lib/balance-check.mjs";
import { snapshotPayload } from "../lib/balances.mjs";
import { publishBudgetSnapshot } from "../lib/balance-publish.mjs";
import { createBudgetPublisher, machineHasWorkingSeat, probeBudgetSnapshot } from "../lib/budget-publisher.mjs";
import { createReleaseWatch } from "../lib/release-restart.mjs";

export const BALANCES_LABEL = serviceSpec("balances").label;
export const BALANCES_UNIT = serviceSpec("balances").units[0];
const SELF = fileURLToPath(import.meta.url);
const BALANCES_SCRIPT = join(dirname(SELF), "balances.mjs");
const xml = value => String(value).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);
const unitQuote = value => {
  if (/[\r\n\0]/.test(String(value))) throw new Error("invalid systemd value");
  return `"${String(value).replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
};

function defaultSystemdPath(home, rawPath = process.env.PATH) {
  const base = rawPath || "/usr/local/bin:/usr/bin:/bin";
  const localBin = join(home, ".local", "bin");
  const parts = base.split(":").filter(Boolean);
  return parts.includes(localBin) ? base : `${localBin}:${base}`;
}

function balancesEnv({ bus, home, path, context }) {
  const env = { AGENT_BUS_DIR: bus, HOME: home, PATH: path, RELAY_SESSION: context.session, RELAY_PROJECT: context.project };
  if (context.hub) env.RELAY_URL = context.hub;
  return env;
}

// #15497: launchd execs a NAMED launcher script (<bus>/launchers/trantor-balances) instead of
// `bash -c`, so macOS Login Items shows the collector by name, not a "bash" row. The resolver
// body lives in the script; #14646 still holds — node resolves at exec time against the PATH here.
export const BALANCES_LAUNCHER = "trantor-balances";
export const balancesLauncherBody = (script = SELF) => stableNodeExec(script, ["run"]);
export function balancesPlist({ bus, home = homedir(), path = process.env.PATH || "/usr/bin:/bin", context = sessionContext(),
  launcher = serviceLauncherPath(bus, BALANCES_LAUNCHER) }) {
  const env = balancesEnv({ bus, home, path, context });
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

export function balancesSystemdUnit({
  bus,
  home = homedir(),
  path,
  context = sessionContext(),
  launcher = serviceLauncherPath(bus, BALANCES_LAUNCHER),
  system = false,
}) {
  const env = balancesEnv({ bus, home, path: path || defaultSystemdPath(home), context });
  return `[Unit]
Description=Trantor provider balances collector
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/bin/bash ${unitQuote(launcher).replaceAll("$", "$$")}
${Object.entries(env).map(([key, value]) => `Environment=${unitQuote(`${key}=${value}`)}`).join("\n")}
Restart=always
RestartSec=30
KillMode=control-group

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

export function balancesServicePath({
  platform = process.platform,
  home = homedir(),
  uid = process.getuid?.() ?? 0,
  unitPath = process.env.TRANTOR_BALANCES_UNIT || "",
  unitDir = process.env.TRANTOR_BALANCES_UNIT_DIR || "",
} = {}) {
  if (platform === "darwin") return unitPath || join(home, "Library", "LaunchAgents", `${BALANCES_LABEL}.plist`);
  const system = uid === 0;
  return unitPath || join(unitDir || (system ? "/etc/systemd/system" : join(home, ".config", "systemd", "user")), BALANCES_UNIT);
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
    const result = { session: duty, project };
    if (hub && !hub.startsWith("-")) result.hub = hub;
    return result;
  }
  const named = flag(argv, "--project");
  const project = named !== null ? named : context.project;
  const available = projects.length ? `enrolled projects: ${projects.join(", ")}` : "no enrolled project was found on this machine";
  if (!project || project.startsWith("-")) throw new Error(`balances collector needs a project identity: run \`up\` from a project checkout or pass --project <name> (${available})`);
  if (!projects.includes(project)) {
    const what = named !== null ? `--project "${project}"` : `this folder ("${project}")`;
    throw new Error(`balances collector: ${what} is not an enrolled Trantor project, and the hub answers 401 to a project it has never seen; pass --project <name> (${available})`);
  }
  const explicitSession = flag(argv, "--session");
  const session = explicitSession && !explicitSession.startsWith("-")
    ? explicitSession
    : named !== null && !env.RELAY_SESSION ? `${context.session.split(":")[0]}:${project}` : context.session;
  const hub = flag(argv, "--hub");
  const result = { session, project };
  if (hub && !hub.startsWith("-")) result.hub = hub;
  return result;
}

async function probeEnrolled(hub, identity, { request = sfetchJson, timeoutMs = 3000 } = {}) {
  if (!hub || !identity?.pubkey) return "missing";
  try {
    const response = await request(`${hub.replace(/\/+$/, "")}/peer?session=${encodeURIComponent(identity.name)}`, {
      method: "GET",
      identity,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response) return "unreachable";
    return response.status === 401 || response.status === 403 ? "unenrolled" : "enrolled";
  } catch {
    return "unreachable";
  }
}

export async function resolveCollectorSession({
  session,
  project,
  hub = "",
  config = readConfig(),
  env = process.env,
  loadKey = load,
  probe = probeEnrolled,
} = {}) {
  const owner = String(env.RELAY_OWNER_IDENTITY || config?.ownerIdentity || "").trim();
  if (!owner || owner === session) return session;
  const ownerKey = loadKey(owner);
  if (!ownerKey) return session;
  const defaultKey = loadKey(session);
  if (!defaultKey) return owner;
  const targetHub = hub || resolveHub(project);
  const defaultState = await probe(targetHub, defaultKey);
  if (defaultState === "enrolled") return session;
  if (defaultState === "unenrolled") {
    const ownerState = await probe(targetHub, ownerKey);
    if (ownerState === "enrolled") return owner;
  }
  return session;
}

function hasExplicitSession(argv = [], env = process.env) {
  return flag(argv, "--duty") !== null || flag(argv, "--session") !== null || Boolean(String(env.RELAY_SESSION || "").trim());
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
  publishEnabled = () => publishUsageEnabled(join(bus, "config.json")),
  machine = machineLabel(readConfig()) || hostId(),
  now = Date.now,
  get = signedGet,
  log = message => console.error(message),
} = {}) {
  return createBudgetPublisher({
    now,
    log,
    hasWorkingSeat: async () => {
      let response = await get("/peers", { timeoutMs: 2500 });
      if (!response.ok && (response.status === 401 || response.status === 403)) {
        const owner = String(process.env.RELAY_OWNER_IDENTITY || readConfig()?.ownerIdentity || "").trim();
        if (owner && owner !== String(process.env.RELAY_SESSION || "").trim() && load(owner)) {
          response = await get("/peers", { timeoutMs: 2500, session: owner });
        }
      }
      return response.ok && machineHasWorkingSeat({ peers: response.json?.peers, machine, now: now() });
    },
    probe: async () => {
      if (!publishEnabled()) return null;
      const { loadProfile } = await import("./profile.mjs");
      const profile = loadProfile().providers || {};
      try {
        const balances = await probeBudgetSnapshot({ script });
        return snapshotPayload(balances, { machine, profile, ts: now() });
      } catch (error) {
        return { ...snapshotPayload([], { machine, profile, ts: now() }), probeError: error.message };
      }
    },
    // The marker dates the outage from its first failed publish; `trantor doctor` reads its age.
    publish: async snapshot => {
      if (!snapshot) { clearCollectorFailed(bus); return; }
      try { await publish(snapshot, { required: true, now }); }
      catch (error) { markCollectorFailed(bus, error.message); throw error; }
      clearCollectorFailed(bus);
    },
  });
}

function launchctl(args) {
  return execFileSync("launchctl", args, { encoding: "utf8", timeout: 8000, stdio: ["ignore", "pipe", "ignore"] });
}

function runSystemctl(runner, args) {
  const result = runner("systemctl", args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  return {
    status: Number.isInteger(result.status) ? result.status : 1,
    stdout: String(result.stdout || ""),
    stderr: String(result.stderr || ""),
    error: result.error,
  };
}

function requireSystemctl(runner, args) {
  const result = runSystemctl(runner, args);
  if (result.status !== 0 || result.error) {
    throw new Error(`systemctl ${args.join(" ")} failed: ${result.error?.message || result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`}`);
  }
  return result;
}

export function installBalancesService({
  context,
  platform = process.platform,
  bus = busDir(),
  home = homedir(),
  uid = process.getuid?.() ?? 0,
  path,
  script = SELF,
  unitPath,
  unitDir,
  reload = reloadLaunchAgent,
  runner = spawnSync,
} = {}) {
  if (!["darwin", "linux"].includes(platform)) throw new Error("balances collector requires launchd (macOS) or systemd (Linux)");
  const target = balancesServicePath({ platform, home, uid, unitPath, unitDir });
  mkdirSync(bus, { recursive: true });
  mkdirSync(dirname(target), { recursive: true });
  const launcher = writeServiceLauncher({ bus, name: BALANCES_LAUNCHER, body: balancesLauncherBody(script) });
  if (platform === "darwin") {
    writeFileSync(target, balancesPlist({ bus, home, path, context, launcher }), { mode: 0o600 });
    const reloaded = reload({ label: BALANCES_LABEL, plist: target, domain: `gui/${uid}` });
    if (!reloaded.ok) throw new Error(reloaded.error);
    return { platform, system: false, label: BALANCES_LABEL, unit: target, launcher, pid: reloaded.pid || 0 };
  }
  const system = uid === 0;
  const scope = system ? [] : ["--user"];
  writeFileSync(target, balancesSystemdUnit({ bus, home, path, context, launcher, system }), { mode: 0o600 });
  requireSystemctl(runner, [...scope, "daemon-reload"]);
  requireSystemctl(runner, [...scope, "enable", "--now", BALANCES_UNIT]);
  return { platform, system, label: BALANCES_UNIT, unit: target, launcher, pid: 0 };
}

export function uninstallBalancesService({
  platform = process.platform,
  bus = busDir(),
  home = homedir(),
  uid = process.getuid?.() ?? 0,
  unitPath,
  unitDir,
  runner = spawnSync,
} = {}) {
  const target = balancesServicePath({ platform, home, uid, unitPath, unitDir });
  if (platform === "darwin") {
    try { launchctl(["bootout", `gui/${uid}/${BALANCES_LABEL}`]); } catch {}
  } else if (platform === "linux") {
    const scope = uid === 0 ? [] : ["--user"];
    runSystemctl(runner, [...scope, "disable", "--now", BALANCES_UNIT]);
    runSystemctl(runner, [...scope, "daemon-reload"]);
  }
  rmSync(target, { force: true });
  clearCollectorFailed(bus);
  return { platform, label: platform === "linux" ? BALANCES_UNIT : BALANCES_LABEL, unit: target };
}

export function balancesServiceStatus({
  platform = process.platform,
  home = homedir(),
  uid = process.getuid?.() ?? 0,
  unitPath,
  unitDir,
  runner = spawnSync,
} = {}) {
  const target = balancesServicePath({ platform, home, uid, unitPath, unitDir });
  if (platform === "darwin") {
    return existsSync(target) ? launchctl(["print", `gui/${uid}/${BALANCES_LABEL}`]) : `${BALANCES_LABEL} not installed`;
  }
  if (platform !== "linux") return `${BALANCES_LABEL} unsupported on ${platform}`;
  if (!existsSync(target)) return `${BALANCES_UNIT} not installed`;
  const scope = uid === 0 ? [] : ["--user"];
  const result = runSystemctl(runner, [...scope, "show", BALANCES_UNIT, "--property=ActiveState,SubState,MainPID"]);
  const active = /^ActiveState=(.+)$/m.exec(result.stdout)?.[1]?.trim() || "unknown";
  const sub = /^SubState=(.+)$/m.exec(result.stdout)?.[1]?.trim() || "";
  const pid = Number(/^MainPID=(\d+)$/m.exec(result.stdout)?.[1]) || 0;
  return `${BALANCES_UNIT} (${active}${sub ? `/${sub}` : ""}${pid ? `, pid ${pid}` : ""}) at ${target}`;
}

async function main() {
  const cmd = process.argv[2] || "status";
  const bus = busDir();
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
    const argv = process.argv.slice(3);
    const context = installContext(argv);
    if (!hasExplicitSession(argv)) {
      context.session = await resolveCollectorSession({ session: context.session, project: context.project, hub: context.hub });
    }
    const installed = installBalancesService({ context, bus });
    if (installed.platform === "darwin") {
      console.log(`${BALANCES_LABEL} installed${installed.pid ? ` (pid ${installed.pid})` : ""}; collecting every 10 minutes while seats work, 30 minutes when idle`);
    } else {
      console.log(`${BALANCES_UNIT} installed (${installed.system ? "systemd system" : "systemd user"} service at ${installed.unit}); collecting every 10 minutes while seats work, 30 minutes when idle`);
      if (!installed.system) {
        let user = process.env.USER || "";
        try { user ||= userInfo().username; } catch {}
        console.log(`For unattended runs after logout: loginctl enable-linger ${user || "$(id -un)"}`);
      }
    }
  } else if (cmd === "down") {
    const removed = uninstallBalancesService({ bus });
    console.log(`${removed.label} stopped`);
  } else if (cmd === "status") {
    console.log(balancesServiceStatus());
  } else {
    throw new Error("usage: node bin/balances-agent.mjs up [--project <name>] [--duty <session> --hub <url>]|down|status|run|once");
  }
}

if (isMain(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
