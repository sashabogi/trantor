import { serviceSpec } from "./service-catalog.mjs";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { humanCandidates, load, ownerlessAccount, signRequest } from "./identity.mjs";
import { projectSigner } from "./enroll.mjs";
import { stableNodeExec } from "./launch-node.mjs";
import { programArgumentsXml, reloadLaunchAgent, serviceLauncherPath, writeServiceLauncher } from "./launchd.mjs";
import { defaultOs, healthPayload, HEALTH_BEAT_MS, HEALTH_STALE_MS } from "./machine-health.mjs";
import { machineLabel } from "./machine-label.mjs";
import { busDir, hostId, knownProjects, readConfig, resolveHub, resolveProjectInfo } from "./project.mjs";
import { diskJobStatus } from "./disk-schedule.mjs";

import { readWorkCapacity, writeWorkCapacity } from "./work-capacity-cache.mjs";

const NAME = "trantor-machine-heartbeat";
const LABEL = serviceSpec("heartbeat").label;
const UNIT = serviceSpec("heartbeat").units[0];
const receipt = bus => join(bus, "machine-heartbeat.ok");
const failure = bus => join(bus, "machine-heartbeat.error");

function lastError(bus) {
  try { return readFileSync(failure(bus), "utf8"); }
  catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

// Defer scanning local human keys until the host key is absent or refused.
function* signingNames(host, project, owner, candidates) {
  const session = `${host}:${project}`;
  yield session;
  for (const name of owner ? [owner] : candidates()) if (name !== session) yield name;
}

export async function sendHeartbeat(project, {
  config = readConfig(), host = hostId(), hub = resolveHub(project), key = load, request = fetch, os = defaultOs,
  candidates = humanCandidates, signer = projectSigner, bus = busDir(), refresh = refreshWorkCapacity,
} = {}) {
  if (config.healthHeartbeat === false) return false;
  const url = new URL(hub.replace(/\/+$/, "") + "/machines/health");
  const body = JSON.stringify({ ...healthPayload(os, machineLabel(config) || host, Date.now, host, process.platform), project });
  const account = ownerlessAccount(config);
  for (const name of account ? [`crew:${project}`] : signingNames(host, project, config.ownerIdentity, candidates)) {
    const identity = account ? await signer(hub, project) : key(name);
    if (!identity) continue;
    const headers = signRequest(identity, { method: "POST", path: url.pathname, body });
    const response = await request(url, {
      method: "POST", body, redirect: "error", signal: AbortSignal.timeout(8000),
      headers: { ...headers, "content-type": "application/json" },
    });
    if (response.ok && (await response.json()).ok) {
      // A slow or absent capacity endpoint must not turn a successful health beat into a failure.
      try { await refresh({ project, hub, bus, identity, request }); } catch {}
      return true;
    }
    if (response.status !== 401 && response.status !== 403) throw new Error(`heartbeat rejected (HTTP ${response.status})`);
  }
  throw new Error(`No accepted machine key for ${project}. Check the hub pin and project enrollment.`);
}

export async function refreshWorkCapacity({ project, hub, bus, identity, request = fetch, now = Date.now() }) {
  const cached = readWorkCapacity(bus, project, hub);
  if (cached && now - cached.at < 3 * 60_000) return;
  const url = new URL(hub.replace(/\/+$/, "") + "/capacity");
  url.searchParams.set("project", project);
  const response = await request(url, { method: "GET", redirect: "error", signal: AbortSignal.timeout(8000),
    headers: signRequest(identity, { method: "GET", path: url.pathname + url.search }) });
  if (response.ok) writeWorkCapacity(bus, project, hub, await response.json(), now);
}

// #18948: a machine without a login session cannot keep the gui-domain disk LaunchAgent loaded;
// its heartbeat runs the janitor instead, at most once an hour. A receipt limits the cadence and
// lets the machine check explain how the machine cleans itself.
export function maybeDiskJanitor({ bus = busDir(), platform = process.platform, home = homedir(), uid = process.getuid?.(),
  spawnChild = spawn, now = Date.now, status = diskJobStatus, log = () => {}, receipt = join(bus, "disk-heartbeat-run.at") } = {}) {
  const job = status({ platform, home, uid });
  if (job.installed && job.running) return "installed";
  let last = 0;
  try { last = Number(readFileSync(receipt, "utf8")) || 0; } catch (error) { if (error.code !== "ENOENT") throw error; }
  if (now() - last < 60 * 60 * 1000) return "recent";
  const script = fileURLToPath(new URL("../bin/disk.mjs", import.meta.url));
  try {
    const child = spawnChild(process.execPath, [script, "--daily"], { env: { ...process.env, HOME: home, AGENT_BUS_DIR: bus }, detached: true, stdio: "ignore" });
    child?.unref?.();
    child?.once?.("error", error => log(`disk janitor: ${error.message}`));
  } catch (error) {
    log(`disk janitor: ${error.message}`);
    return "failed";
  }
  mkdirSync(bus, { recursive: true });
  writeFileSync(receipt, String(now()), { mode: 0o600 });
  return "ran";
}

export function runHeartbeat(project, { send = sendHeartbeat, bus = busDir(), schedule = setInterval, report = console.error, janitor = maybeDiskJanitor, keeper = async () => {},
  ppid = () => process.ppid, exit = code => process.exit(code) } = {}) {
  let busy = false;
  // #18985: a heartbeat orphaned by a supervisor that died without stop() is reparented to 1.
  // End itself so a killed supervisor leaves nothing behind. A person or launchd starts a
  // heartbeat with parent 1 from the start — that is not an orphan and must keep beating.
  const bornUnder = ppid();
  let timer = null;
  let orphaned = false;
  const orphanCheck = () => {
    if (orphaned || bornUnder === 1 || ppid() !== 1) return false;
    orphaned = true;
    if (timer) cancel?.(timer);
    exit(0);
    return true;
  };
  let cancel = null;
  async function tick() {
    if (orphanCheck() || orphaned || busy) return;
    void keeper(); // #19194: beside the beat, because rented machines must also end while the hub is away
    busy = true;
    try {
      if (await send(project)) {
        writeFileSync(receipt(bus), project, { mode: 0o600 });
        rmSync(failure(bus), { force: true });
        try { janitor({ bus }); } catch (error) { report(`disk janitor: ${error.message}`); }
      }
    } catch (error) {
      report(error.message);
      try { writeFileSync(failure(bus), error.message, { mode: 0o600 }); }
      catch (writeError) { report(writeError.message); }
    } finally { busy = false; }
  }
  void tick();
  timer = schedule(tick, HEALTH_BEAT_MS);
  cancel = clearInterval;
  return timer;
}

function installProject() {
  const { project, via } = resolveProjectInfo();
  if (via !== "basename") return project;
  const pins = knownProjects();
  if (pins.length === 1) return pins[0];
  throw new Error("Run from a project checkout or pass --project <name>.");
}

function serviceFile(launcher, mac, system, log) {
  if (mac) return `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${LABEL}</string>
${programArgumentsXml(launcher)}
<key>StandardErrorPath</key><string>${log.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>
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
StandardError=journal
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
  const log = mac ? join(bus, "machine-heartbeat.log") : `journalctl ${system ? "" : "--user "}-u ${UNIT}`;
  const command = mac ? "launchctl" : "systemctl";
  const run = args => runner(command, mac || system ? args : ["--user", ...args], { timeout: 8000, encoding: "utf8" });
  function requireSuccess(args) {
    const result = run(args);
    if (result.status !== 0) throw new Error(result.error?.message || result.stderr?.trim() || `${command} ${args.join(" ")} failed`);
  }
  const installed = existsSync(unit);
  if (action === "status") {
    const supervisor = supervisorHeartbeat(bus);
    if (supervisor && (!installed || supervisor.running)) return supervisor;
    if (!installed) {
      const last = statSync(receipt(bus), { throwIfNoEntry: false })?.mtimeMs;
      const fresh = Boolean(last && Date.now() - last <= HEALTH_STALE_MS);
      return { unit, installed, running: fresh, state: fresh ? "healthy" : "missing", lastSuccess: last ?? null };
    }
    const probe = run(mac ? ["print", `${domain}/${LABEL}`] : ["is-active", UNIT]);
    const active = probe.status === 0 && (mac ? /state = running/.test(probe.stdout) : probe.stdout.trim() === "active");
    const last = statSync(receipt(bus), { throwIfNoEntry: false })?.mtimeMs;
    const fresh = last && Date.now() - last <= HEALTH_STALE_MS;
    const running = active || Boolean(fresh);
    const state = !running ? "stopped" : fresh ? "healthy" : "no recent successful beat";
    return { unit, installed, running, log, lastError: lastError(bus), lastSuccess: last ?? null, state };
  }
  if (action === "uninstall") {
    if (mac) {
      if (run(["print", `${domain}/${LABEL}`]).status === 0) requireSuccess(["bootout", `${domain}/${LABEL}`]);
    } else if (installed) requireSuccess(["disable", "--now", UNIT]);
    for (const file of [unit, launcher, receipt(bus), failure(bus)]) rmSync(file, { force: true });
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
  writeFileSync(unit, serviceFile(launcher, mac, system, log), { mode: 0o600 });
  rmSync(receipt(bus), { force: true });
  rmSync(failure(bus), { force: true });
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

function supervisorHeartbeat(bus) {
  const unit = join(bus, "machine-supervisor.json");
  let record;
  try { record = JSON.parse(readFileSync(unit, "utf8")); }
  catch (error) { if (error.code === "ENOENT" || error instanceof SyntaxError) return null; throw error; }
  const age = Date.now() - record.updatedAt;
  const beats = Object.entries(record.children || {}).filter(([id]) => id === "heartbeat" || id.startsWith("heartbeat:"));
  const active = Number.isFinite(age) && age >= 0 && age < 15000 && record.pid > 0 && beats.some(([, child]) => child.pid > 0);
  const last = statSync(receipt(bus), { throwIfNoEntry: false })?.mtimeMs;
  const fresh = last && Date.now() - last <= HEALTH_STALE_MS;
  const running = active || Boolean(fresh);
  return { unit, installed: true, running, lastSuccess: last ?? null, lastError: lastError(bus),
    log: join(bus, "machine-supervisor.log"), state: !running ? "stopped" : fresh ? "healthy" : "no recent successful beat" };
}
