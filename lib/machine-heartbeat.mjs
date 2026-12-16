import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { load, signRequest } from "./identity.mjs";
import { stableNodeExec } from "./launch-node.mjs";
import { programArgumentsXml, reloadLaunchAgent, serviceLauncherPath, writeServiceLauncher } from "./launchd.mjs";
import { defaultOs, healthPayload, HEALTH_BEAT_MS, HEALTH_STALE_MS } from "./machine-health.mjs";
import { machineLabel } from "./machine-label.mjs";
import { busDir, hostId, knownProjects, readConfig, resolveHub, resolveProjectInfo } from "./project.mjs";

const NAME = "trantor-machine-heartbeat";
const LABEL = "com.trantor.machine-heartbeat";
const UNIT = NAME + ".service";
const receipt = bus => join(bus, "machine-heartbeat.ok");

export async function sendHeartbeat(project, {
  config = readConfig(), host = hostId(), hub = resolveHub(project), key = load, request = fetch, os = defaultOs,
} = {}) {
  if (config.healthHeartbeat === false) return false;
  const url = new URL(hub.replace(/\/+$/, "") + "/machines/health");
  const body = JSON.stringify({ ...healthPayload(os, machineLabel(config) || host), project });
  // Invite-only hubs may know only the configured owner. Never enroll a seat or send unsigned.
  const names = new Set([`${host}:${project}`, config.ownerIdentity]);
  for (const name of names) {
    const identity = name && key(name);
    if (!identity) continue;
    const headers = signRequest(identity, { method: "POST", path: url.pathname, body });
    const response = await request(url, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { ...headers, "content-type": "application/json" },
    });
    if (response.ok && (await response.json()).ok) return true;
    if (response.status !== 401 && response.status !== 403) throw new Error(`heartbeat rejected (HTTP ${response.status})`);
  }
  throw new Error(`No accepted machine key for ${project}. Check enrollment and ownerIdentity.`);
}

export function runHeartbeat(project, { send = sendHeartbeat, bus = busDir(), schedule = setInterval, report = console.error } = {}) {
  let busy = false;
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      if (await send(project)) writeFileSync(receipt(bus), project, { mode: 0o600 });
    } catch (error) { report(error.message); }
    finally { busy = false; }
  }
  void tick();
  return schedule(tick, HEALTH_BEAT_MS);
}

function installProject() {
  const { project, via } = resolveProjectInfo();
  if (via !== "basename") return project;
  const pins = knownProjects();
  if (pins.length === 1) return pins[0];
  throw new Error("Run from a project checkout or pass --project <name>.");
}

function serviceFile(launcher, mac, system) {
  if (mac) return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
${programArgumentsXml(launcher)}
<key>RunAtLoad</key><true/>
<key>KeepAlive</key><true/>
<key>ThrottleInterval</key><integer>30</integer>
</dict></plist>
`;
  if (/[\r\n\0]/.test(launcher)) throw new Error("Invalid systemd launcher path");
  const path = JSON.stringify(launcher).replaceAll("%", "%%").replaceAll("$", "$$$$");
  return `[Unit]
Description=Trantor machine heartbeat
After=network-online.target

[Service]
ExecStart=/bin/bash ${path}
Restart=always
RestartSec=30

[Install]
WantedBy=${system ? "multi-user.target" : "default.target"}
`;
}

export function heartbeatService(action, {
  platform = process.platform, home = homedir(), bus = busDir(), uid = process.getuid?.(),
  project, runner = spawnSync, systemDir = "/etc/systemd/system",
} = {}) {
  const mac = platform === "darwin";
  if (!mac && platform !== "linux") throw new Error("Machine heartbeat requires launchd or systemd.");
  const system = !mac && uid === 0;
  const domain = `gui/${uid}`;
  const unit = mac ? join(home, "Library", "LaunchAgents", LABEL + ".plist")
    : join(system ? systemDir : join(home, ".config/systemd/user"), UNIT);
  const launcher = serviceLauncherPath(bus, NAME);
  const command = mac ? "launchctl" : "systemctl";
  const run = args => runner(command, mac || system ? args : ["--user", ...args], { timeout: 8000, encoding: "utf8" });
  function requireSuccess(args) {
    const result = run(args);
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.trim() || `${command} ${args.join(" ")} failed`);
  }
  const installed = existsSync(unit);
  if (action === "status") {
    if (!installed) return { unit, installed, running: false, state: "missing" };
    const probe = run(mac ? ["print", `${domain}/${LABEL}`] : ["is-active", UNIT]);
    const running = probe.status === 0 && (mac ? /state = running/.test(probe.stdout) : probe.stdout.trim() === "active");
    const last = statSync(receipt(bus), { throwIfNoEntry: false })?.mtimeMs;
    const fresh = last && Date.now() - last <= HEALTH_STALE_MS;
    return { unit, installed, running, lastSuccess: last ?? null, state: !running ? "stopped" : fresh ? "healthy" : "no recent successful beat" };
  }
  if (action === "uninstall") {
    if (mac) {
      if (run(["print", `${domain}/${LABEL}`]).status === 0) requireSuccess(["bootout", `${domain}/${LABEL}`]);
    } else if (installed) requireSuccess(["disable", "--now", UNIT]);
    for (const file of [unit, launcher, receipt(bus)]) rmSync(file, { force: true });
    if (!mac && installed) requireSuccess(["daemon-reload"]);
    return { unit, installed: false };
  }
  if (action !== "install") throw new Error("usage: trantor machine heartbeat install [--project <name>] | status | uninstall");
  project ||= installProject();
  if (readConfig({ AGENT_BUS_DIR: bus }, home).healthHeartbeat === false) throw new Error("healthHeartbeat is disabled in machine config.");
  const script = fileURLToPath(new URL("../bin/machine.mjs", import.meta.url));
  const env = { HOME: home, AGENT_BUS_DIR: bus, PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin" };
  const exports = Object.entries(env).map(([k, v]) => `export ${k}='${v.replaceAll("'", "'\\''")}'`);
  const body = [...exports, stableNodeExec(script, ["heartbeat", "run", project])].join("\n");
  mkdirSync(dirname(unit), { recursive: true });
  writeServiceLauncher({ bus, name: NAME, body });
  writeFileSync(unit, serviceFile(launcher, mac, system), { mode: 0o600 });
  rmSync(receipt(bus), { force: true });
  if (mac) {
    const result = reloadLaunchAgent({ domain, label: LABEL, plist: unit, launchctl: run });
    if (!result.ok) throw new Error(result.error);
  } else {
    requireSuccess(["daemon-reload"]);
    requireSuccess(["enable", UNIT]);
    requireSuccess(["restart", UNIT]);
  }
  return { unit, installed: true, project };
}
