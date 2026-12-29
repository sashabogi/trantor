import { serviceSpec } from "./service-catalog.mjs";
import { spawnSync, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { load } from "./identity.mjs";
import { labelPid, reloadLaunchAgent } from "./launchd.mjs";
import { nodeResolverSnippet } from "./launch-node.mjs";
import { busDir, readConfig, resolveHub, resolveProject } from "./project.mjs";
import { sfetchJson } from "./signed-fetch.mjs";

export const RELAY_LABEL = serviceSpec("relay").label;
export const RELAY_SERVICE = serviceSpec("relay").units[0];
const ROOT = fileURLToPath(new URL("../", import.meta.url));

// #15982: a seat worktree carries its own bin/relay.mjs, so `trantor relay install` run from one
// would pin ~/.agent-bus/worktrees/<project>/<seat>/bin/relay.mjs — a path that vanishes when the
// seat is pruned. The launcher must exec the INSTALLED CLI: when the module's root is a worktree,
// resolve `trantor` (or the npm global package) and pin its bin/relay.mjs instead.
function seatWorktreesRoot(env = process.env) {
  return join(env.AGENT_BUS_DIR || env.RELAY_DATA_DIR || join(env.HOME || homedir(), ".agent-bus"), "worktrees");
}

export function isSeatWorktreePath(dir, env = process.env) {
  try {
    const root = seatWorktreesRoot(env);
    const target = resolve(String(dir));
    const real = (p) => { try { return realpathSync(p); } catch { return p; } };
    return target.startsWith(root + sep) || real(target).startsWith(real(root) + sep);
  } catch { return false; }
}

export function resolveInstalledTrantorRoot({
  env = process.env,
  command = (cmd) => {
    try { return execFileSync("/bin/sh", ["-c", cmd], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000, env }).trim(); }
    catch { return ""; }
  },
} = {}) {
  const bin = command("command -v trantor");
  if (bin) {
    try {
      const real = realpathSync(bin);
      const root = dirname(dirname(real));
      if (existsSync(join(root, "bin", "relay.mjs"))) return root;
    } catch {}
  }
  const global = command("npm root -g");
  if (global) {
    const root = join(global, "trantor");
    if (existsSync(join(root, "bin", "relay.mjs"))) return root;
  }
  return "";
}

export function installedRelayScript(env = process.env, root = ROOT, command) {
  if (!isSeatWorktreePath(root, env)) return join(root, "bin", "relay.mjs");
  const installed = resolveInstalledTrantorRoot({ env, command });
  return installed ? join(installed, "bin", "relay.mjs") : join(root, "bin", "relay.mjs");
}
const shellQuote = value => `'${String(value).replaceAll("'", `'\\''`)}'`;
const xml = value => String(value).replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[char]);
const systemd = value => `"${String(value).replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
const systemdPath = value => String(value).replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll(" ", "\\x20");

export const relayStatusPath = (bus = busDir()) => join(bus, "relay-crew.json");

export function readRelayStatus(bus = busDir()) {
  try { return JSON.parse(readFileSync(relayStatusPath(bus), "utf8")); }
  catch { return {}; }
}

export function writeRelayStatus(bus, patch) {
  try {
    mkdirSync(bus, { recursive: true });
    const file = relayStatusPath(bus);
    const next = { ...readRelayStatus(bus), ...patch };
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch { return false; }
}

export function relayLauncher({ bus, home = homedir(), path = process.env.PATH || "/usr/bin:/bin", cwd, project, hub, script }) {
  const target = script || installedRelayScript();
  const env = { HOME: home, AGENT_BUS_DIR: bus, PATH: path, RELAY_PROJECT: project, RELAY_URL: hub };
  return `#!/bin/bash\n${Object.entries(env).map(([key, value]) => `export ${key}=${shellQuote(value)}`).join("\n")}\ncd ${shellQuote(cwd)} || exit 1\n${nodeResolverSnippet()}\nexec "$NODE_BIN" ${shellQuote(target)} run\n`;
}

function template(name, values) {
  let text = readFileSync(join(ROOT, "deploy", name), "utf8");
  for (const [key, value] of Object.entries(values)) text = text.replaceAll(`__${key}__`, value);
  return text;
}

export function relayPlist({ launcher, cwd, log }) {
  return template("com.trantor.relay.plist", {
    LABEL: RELAY_LABEL, LAUNCHER: xml(launcher), CWD: xml(cwd), LOG: xml(log),
  });
}

export function relaySystemdUnit({ launcher, cwd, log, home, bus, target }) {
  return template("trantor-relay.service", {
    LAUNCHER: systemd(launcher), CWD: systemdPath(cwd), LOG: systemdPath(log), HOME: systemd(home), BUS: systemd(bus), TARGET: target,
  });
}

function paths(options) {
  const home = options.home || homedir();
  const bus = options.bus || busDir();
  const platform = options.platform || process.platform;
  const uid = options.uid ?? process.getuid?.() ?? -1;
  const system = platform === "linux" && uid === 0;
  const unit = platform === "darwin"
    ? (options.unitPath || process.env.TRANTOR_RELAY_UNIT || join(home, "Library", "LaunchAgents", `${RELAY_LABEL}.plist`))
    : (options.unitPath || process.env.TRANTOR_RELAY_UNIT || (system ? join("/etc/systemd/system", RELAY_SERVICE) : join(home, ".config", "systemd", "user", RELAY_SERVICE)));
  return { home, bus, platform, uid, system, unit, launcher: join(bus, "relay-launch.sh"), log: join(bus, platform === "darwin" ? "relay-launchd.log" : "relay-systemd.log") };
}

function commandResult(runner, command, args) {
  const result = runner(command, args, { encoding: "utf8", timeout: 15_000, stdio: ["ignore", "pipe", "pipe"] });
  return { status: Number.isInteger(result.status) ? result.status : 1, stdout: String(result.stdout || ""), stderr: String(result.stderr || ""), error: result.error };
}

function requireCommand(runner, command, args) {
  const result = commandResult(runner, command, args);
  if (result.status !== 0 || result.error) throw new Error(`${command} ${args.join(" ")} failed: ${result.error?.message || result.stderr || result.stdout || `exit ${result.status}`}`);
  return result;
}

export function installRelay(options = {}) {
  const config = options.config || readConfig();
  if (config.relay?.crew !== true) throw new Error('relay is disabled: set "relay.crew": true in ~/.agent-bus/config.json first');
  const p = paths(options);
  const cwd = options.cwd || process.cwd();
  const project = options.project || resolveProject(cwd);
  const hub = options.hub || resolveHub(project);
  const runner = options.runner || spawnSync;
  mkdirSync(p.bus, { recursive: true });
  mkdirSync(dirname(p.unit), { recursive: true });
  writeFileSync(p.launcher, relayLauncher({ bus: p.bus, home: p.home, path: options.path, cwd, project, hub, script: options.script }), { mode: 0o700 });
  if (p.platform === "darwin") {
    writeFileSync(p.unit, relayPlist({ launcher: p.launcher, cwd, log: p.log }), { mode: 0o600 });
    const reload = options.reload || reloadLaunchAgent;
    const result = reload({ label: RELAY_LABEL, plist: p.unit, domain: `gui/${p.uid}` });
    if (!result.ok) throw new Error(result.error);
    return { ...p, project, hub, pid: result.pid || 0, running: result.pid > 0 };
  }
  if (p.platform !== "linux") throw new Error(`relay keepalive is unsupported on ${p.platform}`);
  const target = p.system ? "multi-user.target" : "default.target";
  writeFileSync(p.unit, relaySystemdUnit({ launcher: p.launcher, cwd, log: p.log, home: p.home, bus: p.bus, target }), { mode: 0o600 });
  const prefix = p.system ? [] : ["--user"];
  if (!p.system) requireCommand(runner, "loginctl", ["enable-linger", options.user || process.env.USER || ""]);
  requireCommand(runner, "systemctl", [...prefix, "daemon-reload"]);
  requireCommand(runner, "systemctl", [...prefix, "enable", "--now", RELAY_SERVICE]);
  return { ...p, project, hub, running: true, pid: 0 };
}

export function uninstallRelay(options = {}) {
  const p = paths(options);
  const runner = options.runner || spawnSync;
  if (p.platform === "darwin") {
    const launchctl = options.launchctl || ((args) => commandResult(runner, "launchctl", args));
    launchctl(["bootout", `gui/${p.uid}/${RELAY_LABEL}`]);
  } else if (p.platform === "linux") {
    const prefix = p.system ? [] : ["--user"];
    commandResult(runner, "systemctl", [...prefix, "disable", "--now", RELAY_SERVICE]);
    commandResult(runner, "systemctl", [...prefix, "daemon-reload"]);
  }
  rmSync(p.unit, { force: true });
  rmSync(p.launcher, { force: true });
  return p;
}

export function inspectRelayService(options = {}) {
  const p = paths(options);
  const installed = existsSync(p.unit);
  const runner = options.runner || spawnSync;
  let pid = 0;
  let running = false;
  if (p.platform === "darwin") {
    const launchctl = options.launchctl || ((args) => commandResult(runner, "launchctl", args));
    pid = labelPid(launchctl(["list"]).stdout, RELAY_LABEL);
    running = pid > 0;
  } else if (p.platform === "linux") {
    const prefix = p.system ? [] : ["--user"];
    const result = commandResult(runner, "systemctl", [...prefix, "show", RELAY_SERVICE, "--property=ActiveState,MainPID"]);
    const active = /^ActiveState=active$/m.test(result.stdout);
    pid = Number(/^MainPID=(\d+)$/m.exec(result.stdout)?.[1]) || 0;
    running = active && pid > 0;
  }
  return { ...p, installed, running, pid };
}

async function probeSigner(hub, session) {
  const identity = load(session);
  if (!identity) return { enrolled: false, error: "key unavailable" };
  try {
    const response = await sfetchJson(`${hub}/keys/usage`, { method: "GET", identity, signal: AbortSignal.timeout(5000) });
    return { enrolled: response.ok, status: response.status, error: response.ok ? "" : `hub HTTP ${response.status}` };
  } catch (error) { return { enrolled: false, error: error.message }; }
}

export async function relayStatus(options = {}) {
  const config = options.config || readConfig();
  const project = options.project || resolveProject(options.cwd || process.cwd());
  const hub = options.hub || resolveHub(project);
  const service = inspectRelayService(options);
  const journal = readRelayStatus(service.bus);
  const signer = journal.session ? await (options.probeSigner || probeSigner)(hub, journal.session) : { enrolled: null, error: "relay has not started" };
  return {
    enabled: config.relay?.crew === true,
    machine: journal.machine || "",
    session: journal.session || "",
    signerEnrolled: signer.enrolled,
    signerError: signer.error || "",
    rosterPublishedAt: Number(journal.rosterPublishedAt) || 0,
    startedAt: Number(journal.startedAt) || 0,
    lastError: journal.lastError || "",
    project,
    hub,
    ...service,
  };
}

const rosterTime = ts => ts ? new Date(ts).toISOString() : "never";
export function relayStatusText(status) {
  const signer = status.session ? `${status.session} (${status.signerEnrolled ? "enrolled" : `NOT enrolled${status.signerError ? `: ${status.signerError}` : ""}`})` : "not started";
  return [
    `relay: ${status.enabled ? "enabled" : "disabled"}`,
    `service: ${status.running ? `running (pid ${status.pid})` : "not running"}; ${status.installed ? `installed at ${status.unit}` : "not installed"}`,
    `signer: ${signer}`,
    `roster: ${rosterTime(status.rosterPublishedAt)}${status.machine ? ` (${status.machine})` : ""}`,
    ...(status.lastError ? [`last error: ${status.lastError}`] : []),
  ].join("\n");
}

export function relayDoctorRow(status) {
  const signer = status.session ? `${status.session} ${status.signerEnrolled ? "enrolled" : "NOT enrolled"}` : "not started";
  const message = `phone relay: ${status.enabled ? "enabled" : "disabled"}, ${status.running ? `running (pid ${status.pid})` : "not running"}, signer ${signer}, last roster ${rosterTime(status.rosterPublishedAt)}`;
  if (!status.enabled) return { level: "note", message };
  if (status.running && status.signerEnrolled && status.rosterPublishedAt) return { level: "ok", message };
  return { level: "warn", message, fix: status.installed ? `trantor relay status   then inspect ${status.log}` : "trantor relay install" };
}
