// A session that handed over while its helpers worked stays open only to host them (#17989).
// One marker file per session says so; every hook, the relay server and `trantor open` read it.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { busDir, readOrchSession } from "./project.mjs";
import { processFamily } from "./session-instances.mjs";

const WATCHER = fileURLToPath(new URL("../bin/helper-watch.mjs", import.meta.url));
const KEEP_ENDED_MS = 14 * 24 * 3600 * 1000;

const directory = bus => join(bus, "helper-hosts");
const fileOf = (sid, bus) => join(directory(bus), `${String(sid).replace(/[^A-Za-z0-9_-]/g, "_")}.json`);

export function readHost(sid, bus = busDir()) {
  if (!sid) return null;
  try { return JSON.parse(readFileSync(fileOf(sid, bus), "utf8")); } catch { return null; }
}

export function saveHost(host, bus = busDir()) {
  mkdirSync(directory(bus), { recursive: true, mode: 0o700 });
  const file = fileOf(host.sessionId, bus), temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(host, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
  return host;
}

export function dropHost(sid, bus = busDir()) { rmSync(fileOf(sid, bus), { force: true }); }

export function listHosts({ project = "", bus = busDir() } = {}) {
  let files;
  try { files = readdirSync(directory(bus)).filter(name => name.endsWith(".json")); } catch { return []; }
  return files.map(name => readHost(name.slice(0, -5), bus)).filter(host => host && (!project || host.project === project));
}

export function pruneHosts(bus = busDir(), now = Date.now()) {
  for (const host of listHosts({ bus })) if (host.state === "ended" && now - host.endedAt > KEEP_ENDED_MS) dropHost(host.sessionId, bus);
}

export function processAlive(pid) {
  if (!(Number(pid) > 0)) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === "EPERM"; }
}

/** The very process that was marked: a reused pid has another start time. An unreadable one counts as alive. */
export function sameProcess({ pid, start }) {
  if (!processAlive(pid)) return false;
  const seen = processFamily(Number(pid))?.start;
  return !seen || !start || seen === start;
}

/** When a process started, in ms; 0 when unknown. A helper last heard from before that died with an earlier one. */
export const startedAt = pid => Date.parse(processFamily(Number(pid))?.start || "") || 0;

const hosting = host => host?.state === "hosting" && sameProcess(host);

/** The marker of a session that hosts helpers right now, else null. */
export function activeHost(sid, bus = busDir()) {
  const host = readHost(sid, bus);
  return hosting(host) ? host : null;
}

export const isHelperHost = (sid, bus = busDir()) => activeHost(sid, bus) !== null;

export const hostingPane = (pane, bus = busDir()) => !!pane && listHosts({ bus }).some(host => host.pane === pane && hosting(host));

/** For a relay server, which knows its parent process but no session id. */
export function processHostsHelpers(pid = process.ppid, bus = busDir()) {
  // Until the successor is open the handoff can still be taken back, and a released lease could not.
  const hosts = listHosts({ bus }).filter(host => host.state === "hosting" && host.settled);
  for (let at = pid, depth = 0; hosts.length && at > 1 && depth < 4; depth++) {
    if (hosts.some(host => Number(host.pid) === at && sameProcess(host))) return true;
    at = processFamily(at)?.ppid || 0;
  }
  return false;
}

/** This session gave the project to a successor, even if herdr has started it again since. */
export function handedOver(sid, project, bus = busDir()) {
  if (!readHost(sid, bus)) return false;
  const lead = readOrchSession(project);
  return !!lead && lead !== sid;
}

export function startWatcher(sid, bus = busDir()) {
  const env = { ...process.env, AGENT_BUS_DIR: bus };
  // The watcher outlives the pane it was started from, and it closes that pane.
  for (const name of ["HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID"]) delete env[name];
  mkdirSync(join(bus, "logs"), { recursive: true });
  const log = openSync(join(bus, "logs", "helper-watch.log"), "a");
  const child = spawn(process.execPath, [WATCHER, "--session", sid], { detached: true, stdio: ["ignore", log, log], env });
  closeSync(log);
  child.unref();
  return child.pid;
}

/** A watcher that died is started again by the next hook that notices. */
export function keepWatcher(host, bus = busDir(), start = startWatcher) {
  if (host.state !== "hosting" || (host.watcher && sameProcess(host.watcher))) return false;
  if (!existsSync(WATCHER)) return false;
  start(host.sessionId, bus);
  return true;
}
