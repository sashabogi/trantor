// trantor enroll-service: the enrolment service as a systemd system unit of the account that holds the owner's key.
import { spawnSync } from "node:child_process";
import { chownSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { ownerIdentity } from "../enroll.mjs";
import { keyFile } from "../identity.mjs";
import { isProjectId, resolveHub } from "../project.mjs";
import { sfetch } from "../signed-fetch.mjs";
import { askBroker } from "./client.mjs";
import { DUTY_PROJECT, seatName } from "./rules.mjs";

export const UNIT = "trantor-enroll.service";
export const SOCKET = "/run/trantor-enroll/enroll.sock";
const STATE = "/var/lib/trantor-enroll", UNIT_DIR = "/etc/systemd/system";
const SCRIPT = fileURLToPath(new URL("../../bin/enroll-broker.mjs", import.meta.url));
export const USAGE = "trantor enroll-service install --group <group> --projects <a,b> [--seats <name,name>] | status | uninstall";

const stop = message => { throw new Error(message); };
const command = (name, args) => {
  const { status, stdout, stderr } = spawnSync(name, args, { encoding: "utf8", timeout: 30_000 });
  return { ok: status === 0, out: String(stdout || "").trim(), error: String(stderr || "").trim() };
};
export const settingsFile = bus => join(bus, "enroll-service.json");
export const installed = (unitDir = UNIT_DIR) => existsSync(join(unitDir, UNIT));

const quoted = value => {
  if (/[\r\n\0]/.test(value)) stop("a path with a line break can't go into a systemd unit");
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%").replaceAll("$", "$$$$")}"`;
};

/// User and group make systemd create both folders for them, so nobody else ever has to be let in.
export function unitText({ user, group, node, script = SCRIPT, settings }) {
  return `[Unit]
Description=Trantor enrolment service for crew seats
After=network-online.target
Wants=network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=${user}
Group=${group}
ExecStart=${[node, script, settings].map(quoted).join(" ")}
Restart=always
RestartSec=2
UMask=0077
RuntimeDirectory=trantor-enroll
RuntimeDirectoryMode=0750
StateDirectory=trantor-enroll
StateDirectoryMode=0700
NoNewPrivileges=yes
CapabilityBoundingSet=
AmbientCapabilities=
ProtectSystem=strict
ProtectHome=read-only
PrivateTmp=yes
PrivateDevices=yes
ProtectProc=invisible
ProtectClock=yes
ProtectHostname=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
SystemCallArchitectures=native
SystemCallFilter=@system-service
LimitCORE=0
LimitNOFILE=256
TasksMax=64
MemoryMax=256M

[Install]
WantedBy=multi-user.target
`;
}

export function parseOptions(args) {
  const found = {};
  for (let i = 0; i < args.length; i += 2) {
    const name = { "--group": "group", "--projects": "projects", "--seats": "seats" }[args[i]];
    if (!name || !args[i + 1] || args[i + 1].startsWith("-")) stop("usage: " + USAGE);
    found[name] = args[i + 1];
  }
  const list = text => [...new Set((text || "").split(",").map(part => part.trim()).filter(Boolean))];
  const projects = list(found.projects), seats = list(found.seats);
  if (!found.group || !projects.length) stop("usage: " + USAGE);
  for (const project of projects) {
    if (!isProjectId(project)) stop(`${project} is not a project name. List each project; there is no "all"`);
    if (project === DUTY_PROJECT) stop("the duty seat reads every project, so it can't be let in through this service");
  }
  for (const seat of seats) if (!seatName(seat)) stop(`${seat} can't be a seat name here`);
  return { group: found.group, projects, seats };
}

/// Code another account can change would hand it the owner's key.
export function changeableBy(path, { uid, gid }) {
  for (let at = realpathSync(path); ; at = dirname(at)) {
    const { mode, uid: owner, gid: group } = statSync(at);
    const shared = (mode & 0o002 && !(mode & 0o1000)) || (mode & 0o020 && group === gid);
    if (shared || ![0, uid].includes(owner)) return at;
    if (at === dirname(at)) return "";
  }
}

function groupId(run, group) {
  const { ok, out } = run("getent", ["group", group]);
  const gid = Number(out.split(":")[2]);
  if (!ok || !Number.isInteger(gid)) stop(`there is no group ${group}. Create it with groupadd ${group}, and add the seats' account to it`);
  if (gid === 0) stop("the group root is not for seats");
  return gid;
}

async function checkOwner(owner, hubs) {
  for (const url of new Set(Object.values(hubs))) {
    const answer = await sfetch(url + "/keys/usage", { redirect: "error", signal: AbortSignal.timeout(8000) }, owner).catch(() => null);
    if (!answer) stop(`the hub at ${url} does not answer`);
    if (!answer.ok) stop(`the hub at ${url} does not take ${owner.name} as its owner (${answer.status})`);
  }
}

const requireLinux = platform => { if (platform !== "linux") stop("The enrolment service needs Linux with systemd. On this system seats enrol with the owner key of their own account."); };
const requireRoot = uid => { if (uid !== 0) stop("A system service needs root. Run this with sudo from the account that holds the owner key."); };

/// host: what a test puts in place of this machine.
export async function install(args, { bus, account, uid = process.getuid?.(), platform = process.platform, run = command, unitDir = UNIT_DIR,
  node = process.execPath, script = SCRIPT, socket = SOCKET, state = STATE, waitMs = 10_000 }) {
  requireLinux(platform);
  requireRoot(uid);
  const { group, projects, seats } = parseOptions(args);
  const gid = groupId(run, group), owner = ownerIdentity(), keys = join(bus, "keys");
  if (!owner?.privkey) stop(`${account.name} has no owner key. Set ownerIdentity in ${join(bus, "config.json")}, or run this from the account that has one`);
  const key = keyFile(keys, owner.name);
  if (statSync(key).mode & 0o077) stop(`other accounts can read ${key}. Close it with chmod 600 first`);
  for (const path of [node, script]) {
    const open = changeableBy(path, { uid: account.uid, gid });
    if (open) stop(`another account can change ${open}, and the service would run code from there. Install Trantor and Node where only root or ${account.name} can write`);
  }
  // From the config alone: RELAY_URL belongs to the shell of this moment, the service stays.
  const hubs = Object.fromEntries(projects.map(project => [project, resolveHub(project, { ...process.env, RELAY_URL: "" }).replace(/\/+$/, "")]));
  await checkOwner(owner, hubs);

  const settings = settingsFile(bus);
  writeFileSync(settings, JSON.stringify({ owner: owner.name, keys, hubs, seats, group, socket, state }, null, 2) + "\n", { mode: 0o600 });
  chownSync(settings, account.uid, account.gid);
  mkdirSync(unitDir, { recursive: true });
  writeFileSync(join(unitDir, UNIT), unitText({ user: account.name, group, node: realpathSync(node), script, settings }), { mode: 0o644 });
  for (const step of [["daemon-reload"], ["enable", UNIT], ["restart", UNIT]]) {
    const { ok, error } = run("systemctl", step);
    if (!ok) stop(`systemctl ${step.join(" ")} failed: ${error}`);
  }
  for (const until = Date.now() + waitMs; ; await sleep(200)) {
    if ((await askBroker(socket, { status: true }, 1000).catch(() => null))?.ok) break;
    if (Date.now() > until) stop(`the service was installed but does not answer. See journalctl -u ${UNIT} -n 50`);
  }
  return [`The enrolment service runs as ${account.name} for ${projects.join(", ")}.`,
    `Accounts in the group ${group} can use it. In the seats' account run: trantor config set enrollSocket ${socket}`];
}

export async function status({ bus, platform = process.platform, run = command, unitDir = UNIT_DIR, socket = SOCKET }) {
  requireLinux(platform);
  if (!installed(unitDir)) return { ok: false, lines: ["The enrolment service is not installed on this machine."] };
  const state = run("systemctl", ["is-active", UNIT]).out || "unknown";
  let error = "";
  const answer = await askBroker(socket, { status: true }, 3000).catch(problem => { error = problem.code || problem.message; });
  const lines = [`Service: ${state}`, `Socket: ${socket}`];
  if (answer?.ok) lines.push(`Projects: ${answer.projects.join(", ")}`);
  else lines.push(error === "EACCES" ? "This account is not in the service's group, so it can't use the socket." : `It does not answer (${error || "no reply"}). See journalctl -u ${UNIT} -n 50`);
  try { lines.push(`Group: ${JSON.parse(readFileSync(settingsFile(bus), "utf8")).group}`); } catch {}
  return { ok: state === "active" && !!answer?.ok, lines };
}

export function uninstall({ bus, platform = process.platform, uid = process.getuid?.(), run = command, unitDir = UNIT_DIR, state = STATE }) {
  requireLinux(platform);
  requireRoot(uid);
  if (!installed(unitDir)) return ["The enrolment service is not installed on this machine."];
  const { ok, error } = run("systemctl", ["disable", "--now", UNIT]);
  if (!ok) stop(`systemctl could not stop the service: ${error}`);
  rmSync(join(unitDir, UNIT));
  run("systemctl", ["daemon-reload"]);
  rmSync(settingsFile(bus), { force: true });
  return [`The enrolment service is gone. ${state} keeps the list of keys it let in, so a new install can still replace them.`,
    "Seats that are enrolled stay enrolled."];
}
