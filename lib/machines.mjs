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
import { matchingSshHost, sshConfigHosts, machineSshArgs } from "./machine-ssh-config.mjs";
import { checkMachine, runCheckCommand } from "./machine-check.mjs";
import { shellQuote } from "../bin/crew/core.mjs";
import { removeIdentity } from "./machine-join/storage.mjs";
import { removalCommand } from "./machine-join/remove.mjs";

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
  // The self probe answers what 0.18.304 answered (#19281 finding 3, #19284 finding 1): no host
  // field — the runner's heartbeat adds host+platform for the keeper's account merge — and the
  // platform the os-like itself reports, from healthPayload.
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
  return run("ssh", [...machineSshArgs(route, [...(verbose ? ["-v"] : []), "-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]), route, `exec "\${SHELL:-/bin/sh}" -lc ${shellQuote(command)}`]);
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
export function probeMachine(route, run = runCheckCommand, { sshConfig, optional = [] } = {}) {
  const report = checkMachine(route, run, { sshConfig });
  const required = ["reachable", "hostKey", "login", "os", "node", "trantor", "herdr"].filter(id => !optional.includes(id));
  const gaps = report.steps.filter(step => required.includes(step.id) && ["missing", "failed", "waiting"].includes(step.state));
  if (gaps.length) throw new Error(gaps.filter(step => step.state !== "waiting").map(step => `${step.detail} ${step.next}`).join(" ") || "The machine check could not finish.");
  if (!report.machine || !report.health) throw new Error("The remote machine returned an invalid health probe. Update Trantor on that machine.");
  return { machine: report.machine, health: report.health, versions: report.versions, checkedAt: report.checkedAt };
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
    const next = same ? { ...current, versions: same.versions, platform: same.health.platform || current.platform, checkedAt: now } : { ...current, failedAt: now };
    if (same) delete next.failedAt;
    saveConfig(path, { ...latest, machines: { ...latest.machines, [row.label]: next } });
    return same ? { ...row, versions: same.versions } : row;
  });
}
export function addMachine({ name, ssh, device }, { path = configPath(), run = runCheckCommand, sshConfig } = {}) {
  name = name?.trim();
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Give the machine a name of 1–80 characters.");
  const probe = probeMachine(ssh, run, { sshConfig });
  const config = readMachinesConfig(path);
  const machines = config.machines ?? {};
  if (Object.hasOwn(machines, probe.machine)) throw new Error("This machine is already added. Remove its saved route before adding it again.");
  if (Object.values(machines).some(row => row.name === name)) throw new Error("That name is already used by another machine.");
  const entry = { name, ssh, versions: probe.versions, platform: probe.health.platform, checkedAt: probe.checkedAt };
  if (device) entry.device = device;
  saveConfig(path, { ...config, machines: { ...machines, [probe.machine]: entry } });
  return { label: probe.machine, ...entry };
}
export function removeMachine(label, path = configPath()) {
  const config = readMachinesConfig(path);
  if (!Object.hasOwn(config.machines ?? {}, label)) throw new Error("Machine not found.");
  const entry = config.machines[label];
  const cleanup = entry.join ? { command: removalCommand(entry.join), accountCreated: entry.join.created } : {};
  if (entry.join) removeIdentity(entry.join.id, path);
  delete config.machines[label];
  saveConfig(path, config);
  return { label, ...cleanup };
}
// The saved routing ID is what seats and heartbeats use; a provisional invitation label resolves to it.
export function resolveMachine(label, config = readMachinesConfig()) {
  const invitedId = /^joined-[a-f0-9-]{36}$/.test(label || "") ? label.slice("joined-".length) : "";
  if (!Object.hasOwn(config.machines ?? {}, label) && invitedId) {
    const matches = Object.entries(config.machines ?? {}).filter(([, row]) => row.join?.id === invitedId);
    if (matches.length === 1) return matches[0][0];
  }
  return label;
}
// #18435: the operator's name for a machine changes; its routing label never does.
export function renameMachine(label, name, { path = configPath(), config } = {}) {
  name = name?.trim();
  if (!name || name.length > 80 || /[\x00-\x1f\x7f]/.test(name)) throw new Error("Give the machine a name of 1–80 characters.");
  const current = config ?? readMachinesConfig(path);
  label = resolveMachine(label, current);
  const machines = current.machines ?? {};
  if (!Object.hasOwn(machines, label)) throw new Error("Machine not found.");
  if (Object.entries(machines).some(([key, row]) => key !== label && row.name === name)) throw new Error("That name is already used by another machine.");
  saveConfig(path, { ...current, machines: { ...machines, [label]: { ...machines[label], name } } });
  return { ok: true, label, name };
}
export function saveJoinedMachine(provisional, entry, path = configPath(), machine) {
  const config = readMachinesConfig(path), machines = config.machines ?? {};
  const label = MACHINE_ID.test(machine ?? "") && !Object.hasOwn(machines, machine) ? machine : provisional;
  if (Object.hasOwn(machines, provisional) && machines[provisional].join?.id !== entry.join.id) throw new Error("A different route already owns that machine ID.");
  if (Object.entries(machines).some(([key, row]) => key !== provisional && (row.name === entry.name || row.ssh === entry.ssh))) throw new Error("That machine name or route was added during the invitation.");
  delete machines[provisional];
  saveConfig(path, { ...config, machines: { ...machines, [label]: entry } });
  return label;
}
export function knownMachines(config = readMachinesConfig()) {
  return Object.entries(config.machines ?? {}).map(([label, row]) => {
    const known = { label, name: asString(row.name) || label, ssh: asString(row.ssh) || "", versions: asString(row.versions) || "" };
    // The tailnet device it was added as, so that a list of devices can leave it out.
    return asString(row.device) ? { ...known, device: row.device } : known;
  });
}
export function freshHealth(row, now = Date.now()) {
  return !!row && Number.isFinite(row.ts) && now >= row.ts && now - row.ts < HEALTH_STALE_MS;
}
export function remoteUpCommand(project, args, hub, machine, extraEnv = []) {
  return ["env", `RELAY_PROJECT=${project}`, `TRANTOR_EXPECT_MACHINE=${machine}`, `CREW_HUB=${hub}`, `RELAY_URL=${hub}`, "TRANTOR_UP_HERE=1", "CREW_MUX=herdr", ...extraEnv, "trantor", "up", ...args, "--json"].map(shellQuote).join(" ");
}
