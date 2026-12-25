// #14850: names belong to the operator; routing IDs belong to the machine's existing runners.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import { isIPv4 } from "node:net";
import { asRecord, asString } from "./decode.mjs";
import { machineLabel } from "./machine-label.mjs";
import { hostId } from "./project.mjs";
import { healthPayload, defaultOs, HEALTH_STALE_MS } from "./machine-health.mjs";
import { matchingSshHost, resolveSshConfig, sshConfigHosts } from "./machine-ssh-config.mjs";
import { shellQuote } from "../bin/crew/core.mjs";

export const MACHINE_ID = /^[a-z0-9][a-z0-9._-]{0,119}$/i;
export const SSH_ROUTE = /^(?:[a-zA-Z0-9_.-]+@)?[a-zA-Z0-9][a-zA-Z0-9.:-]*$/;
export function configPath(env = process.env) {
  return join(env.AGENT_BUS_DIR || env.RELAY_DATA_DIR || join(env.HOME || homedir(), ".agent-bus"), "config.json");
}
export function readMachinesConfig(path = configPath()) {
  try {
    const config = asRecord(JSON.parse(readFileSync(path, "utf8")));
    if (!config || Array.isArray(config)) throw new Error("config must be an object");
    return config;
  } catch (error) { if (error.code === "ENOENT") return {}; throw error; }
}
function saveConfig(path, config) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}
// A seat may still advertise the host ID it registered before a label was configured.
export function isLocalMachine(machine, config = readMachinesConfig()) {
  if (!asString(machine)) return false;
  const label = machineLabel(config);
  if (machine === label || machine === hostId()) return true;
  if (Object.hasOwn(config.machines ?? {}, machine)) return false;
  const id = machine.toLowerCase();
  return id === label.toLowerCase() || id === hostId().toLowerCase();
}

export function machineSelf(config = readMachinesConfig()) {
  const machine = machineLabel(config) || hostId();
  return { machine, health: healthPayload(defaultOs, machine) };
}
export function runMachineCommand(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${command}: ${result.error?.message || result.stderr?.trim() || `exited ${result.status}`}`);
  return result.stdout.trim();
}
export function tailnetDevices(run = runMachineCommand, { sshConfig } = {}) {
  const status = JSON.parse(run("tailscale", ["status", "--json"]));
  if (status.BackendState !== "Running") throw new Error("Connect Tailscale before adding a machine.");
  const hosts = sshConfigHosts(run, sshConfig);
  return Object.values(status.Peer ?? {}).map(peer => ({
    id: asString(peer.ID) || asString(peer.PublicKey), host: asString(peer.HostName) || "Unnamed device",
    ssh: peer.TailscaleIPs?.find(ip => isIPv4(ip)) || (asString(peer.DNSName) || peer.TailscaleIPs?.[0] || "").replace(/\.$/, ""),
    dns: (asString(peer.DNSName) || "").replace(/\.$/, ""),
    online: peer.Online === true, os: asString(peer.OS) || "",
  })).filter(peer => peer.id && SSH_ROUTE.test(peer.ssh)).map(peer => {
    const match = matchingSshHost(hosts, [peer.ssh, peer.dns]);
    return match ? { ...peer, sshConfigHost: match.alias } : peer;
  });
}
export function sshCommand(route, command, run = runMachineCommand, { verbose = false } = {}) {
  if (!SSH_ROUTE.test(route)) throw new Error("Enter one SSH destination, such as user@device. Configure keys and ports in SSH config.");
  return run("ssh", [...(verbose ? ["-v"] : []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", route, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(command)}`]);
}
function probeFailure(error, route, run, sshConfig) {
  const diagnostic = error.message;
  const detail = diagnostic.replace(/^ssh: /, "").split("\n").filter(line => !/^(?:debug\d:|OpenSSH_|Authenticated to )/.test(line)).join("\n");
  if (/could not resolve hostname|name or service not known|nodename nor servname|temporary failure in name resolution/i.test(detail)) {
    return new Error(`The SSH name does not resolve. Use the device's Tailscale IP in SSH destination. ${detail}`);
  }
  if (/connection refused|timed out|ETIMEDOUT|EHOSTUNREACH|no route to host|network is unreachable/i.test(detail)) {
    return new Error(`Cannot reach SSH on port 22. Turn on Remote Login on that Mac (System Settings > General > Sharing > Remote Login), or enable Tailscale SSH. Check that the device is online and your tailnet allows port 22. ${detail}`);
  }
  if (/permission denied|authentication failed|too many authentication failures/i.test(detail)) {
    const user = diagnostic.match(/Authenticating to .* as '([^']+)'/)?.[1]
      || diagnostic.match(/(?:^|\n)([^@\s]+)@[^:]+: Permission denied/)?.[1];
    const keys = [...diagnostic.matchAll(/(?:Offering public key|Trying private key): (.+)/g)].map(match => match[1]);
    let resolved;
    try { resolved = resolveSshConfig(route, run, sshConfig); } catch { /* Diagnostics still describe the actual attempt. */ }
    const match = matchingSshHost(sshConfigHosts(run, sshConfig), [route.split("@").at(-1), resolved?.hostname]);
    const identity = `User: ${user || resolved?.user || "unknown"}. Keys attempted: ${keys.length ? [...new Set(keys)].join("; ") : "none reported by SSH"}.`;
    const suggestion = match && match.alias !== route ? ` Try SSH config Host "${match.alias}" in SSH destination.` : "";
    return new Error(`SSH authentication failed. ${identity}${suggestion} Use your remote login name (user@IP) and set up an SSH key authorized on that machine, then retry. ${detail}`);
  }
  return error;
}
const INSTALLS = { node: "Install Node.js on that machine", trantor: "Install the Trantor CLI on that machine", herdr: "Install herdr on that machine" };
// One SSH round trip: the three --version lines, then the machine's own identity as JSON.
function askVersions(route, run, { optional = [], verbose = false } = {}) {
  const required = Object.keys(INSTALLS).filter(tool => !optional.includes(tool));
  const checks = required.map(tool => `command -v ${tool} >/dev/null 2>&1 || { echo TRANTOR_MISSING_${tool} >&2; missing=1; }`).join("; ");
  const versions = Object.keys(INSTALLS).map(tool => optional.includes(tool) ? `{ command -v ${tool} >/dev/null 2>&1 && ${tool} --version || echo "${tool} missing"; }` : `${tool} --version`).join(" && ");
  const gate = required.length ? `missing=0; ${checks}; [ "$missing" -eq 0 ] || exit 127; ` : "";
  const raw = sshCommand(route, `${gate}${versions} && trantor machine self --json`, run, { verbose });
  const lines = raw.split("\n");
  const result = JSON.parse(lines.at(-1));
  if (!MACHINE_ID.test(result.machine) || result.health?.machine !== result.machine || !Number.isFinite(result.health?.memTotal) || result.health.memTotal <= 0) {
    throw new Error("The remote machine returned an invalid health probe. Update Trantor on that machine.");
  }
  return { ...result, versions: lines.slice(0, -1).join(" · ") };
}
export function probeMachine(route, run = runMachineCommand, { sshConfig, optional = [] } = {}) {
  // Check SSH access before checking the remote installation.
  try { sshCommand(route, "true", run, { verbose: true }); }
  catch (error) { throw probeFailure(error, route, run, sshConfig); }
  try { return { ...askVersions(route, run, { optional, verbose: true }), checkedAt: Date.now() }; }
  catch (error) {
    const missing = Object.entries(INSTALLS).filter(([tool]) => error.message.includes(`TRANTOR_MISSING_${tool}`));
    if (missing.length) throw new Error(missing.map(([tool, advice]) => `${tool} is missing from the remote login shell. ${advice} and make sure it is on PATH, then retry.`).join(" "));
    throw probeFailure(error, route, run, sshConfig);
  }
}
// #16299: a saved answer is trusted for a day — the list is a glance the desktop asks for at every
// bottom bar mount, and the hub keeps a machine's health rows just as long. A failed ask keeps the hour.
export const VERSIONS_FRESH_MS = 24 * 60 * 60_000;
export const VERSIONS_RETRY_MS = 60 * 60_000;
function registryEntry(config, label) {
  return Object.hasOwn(config.machines ?? {}, label) ? asRecord(config.machines[label]) : null;
}
// Due once the saved answer is missing or older than the window, unless an ask failed within the hour.
function versionsDue(entry, now) {
  return (!asString(entry.versions) || now - (Number(entry.checkedAt) || 0) >= VERSIONS_FRESH_MS) && now - (Number(entry.failedAt) || 0) >= VERSIONS_RETRY_MS;
}
export function refreshVersions(machines, { path = configPath(), run = runMachineCommand, now = Date.now() } = {}) {
  const config = readMachinesConfig(path);
  return machines.map(row => {
    const entry = registryEntry(config, row.label);
    if (!entry || !SSH_ROUTE.test(row.ssh) || !versionsDue(entry, now)) return row;
    let answer = null;
    try { answer = askVersions(row.ssh, run, { optional: ["herdr"] }); } catch { /* No answer; failedAt below spaces out the next ask. */ }
    const latest = readMachinesConfig(path);
    const current = registryEntry(latest, row.label);
    if (!current) return row;
    const same = answer?.machine === row.label ? answer : null;
    const next = same ? { ...current, versions: same.versions, checkedAt: now } : { ...current, failedAt: now };
    if (same) delete next.failedAt;
    saveConfig(path, { ...latest, machines: { ...latest.machines, [row.label]: next } });
    return same ? { ...row, versions: same.versions } : row;
  });
}
export function addMachine({ name, ssh, device }, { path = configPath(), run = runMachineCommand, sshConfig } = {}) {
  name = name?.trim();
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Give the machine a name of 1–80 characters.");
  const probe = probeMachine(ssh, run, { sshConfig });
  const config = readMachinesConfig(path);
  const machines = config.machines ?? {};
  if (Object.hasOwn(machines, probe.machine)) throw new Error("This machine is already added. Remove its saved route before adding it again.");
  if (Object.values(machines).some(row => row.name === name)) throw new Error("That name is already used by another machine.");
  const entry = { name, ssh, versions: probe.versions, checkedAt: probe.checkedAt };
  if (device) entry.device = device;
  saveConfig(path, { ...config, machines: { ...machines, [probe.machine]: entry } });
  return { label: probe.machine, ...entry };
}
export function removeMachine(label, path = configPath()) {
  const config = readMachinesConfig(path);
  if (!Object.hasOwn(config.machines ?? {}, label)) throw new Error("Machine not found.");
  delete config.machines[label];
  saveConfig(path, config);
  return { label };
}
export function knownMachines(config = readMachinesConfig()) {
  return Object.entries(config.machines ?? {}).map(([label, row]) => ({ label, name: asString(row.name) || label, ssh: asString(row.ssh) || "", versions: asString(row.versions) || "" }));
}
export function freshHealth(row, now = Date.now()) {
  return !!row && Number.isFinite(row.ts) && now >= row.ts && now - row.ts < HEALTH_STALE_MS;
}
export function remoteUpCommand(project, args, hub, machine, extraEnv = []) {
  return ["env", `RELAY_PROJECT=${project}`, `TRANTOR_EXPECT_MACHINE=${machine}`, `CREW_HUB=${hub}`, `RELAY_URL=${hub}`, "TRANTOR_UP_HERE=1", "CREW_MUX=herdr", ...extraEnv, "trantor", "up", ...args, "--json"].map(shellQuote).join(" ");
}
