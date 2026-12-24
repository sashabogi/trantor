// A session that handed over while its helpers worked stays open only to host them (#17989).
// One marker file per session says so. It counts for the one process it was written for, while it hosts.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { busDir, readOrchSession } from "./project.mjs";
import { processFamily, sameStart } from "./session-instances.mjs";

const WATCHER = fileURLToPath(new URL("../bin/helper-watch.mjs", import.meta.url));
const KEEP_ENDED_MS = 14 * 24 * 3600 * 1000;

// The hooks start node only while this first folder exists, so it goes with its last marker.
const live = bus => join(bus, "helper-hosts");
const past = bus => join(bus, "helper-hosts-ended");
const nameOf = sid => `${String(sid).replace(/[^A-Za-z0-9_-]/g, "_")}.json`;

function readFrom(directory, name) {
  try { return JSON.parse(readFileSync(join(directory, name), "utf8")); } catch { return null; }
}

function listIn(directory) {
  try { return readdirSync(directory).filter(name => name.endsWith(".json")).map(name => readFrom(directory, name)).filter(Boolean); } catch { return []; }
}

function removeLive(sid, bus) {
  rmSync(join(live(bus), nameOf(sid)), { force: true });
  try { rmdirSync(live(bus)); } catch { /* another session still hosts, or none ever did */ }
}

export function readHost(sid, bus = busDir()) {
  return sid ? readFrom(live(bus), nameOf(sid)) ?? readFrom(past(bus), nameOf(sid)) : null;
}

export function saveHost(host, bus = busDir()) {
  const directory = host.state === "ended" ? past(bus) : live(bus);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, nameOf(host.sessionId)), temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(host, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
  if (host.state === "ended") removeLive(host.sessionId, bus);
  return host;
}

export function dropHost(sid, bus = busDir()) {
  rmSync(join(past(bus), nameOf(sid)), { force: true });
  removeLive(sid, bus);
}

export const listHosts = ({ project = "", bus = busDir() } = {}) => listIn(live(bus)).filter(host => !project || host.project === project);

export function pruneHosts(bus = busDir(), now = Date.now()) {
  for (const host of listIn(past(bus))) if (now - host.endedAt > KEEP_ENDED_MS) rmSync(join(past(bus), nameOf(host.sessionId)), { force: true });
}

function processExists(pid) {
  if (!(Number(pid) > 0)) return false;
  try { process.kill(Number(pid), 0); return true; } catch (error) { return error.code === "EPERM"; }
}

const startMatch = ({ pid, start }) => sameStart(start, processFamily(Number(pid))?.start);
/** The marked process still runs. When its start time cannot be read it counts as running. */
export const sameProcess = marked => processExists(marked.pid) && startMatch(marked) !== false;
/** Proof that this is the marked process. Only such a one may ever be sent a signal. */
export const provenProcess = marked => processExists(marked.pid) && startMatch(marked) === true;

/** When a process started, in ms; 0 when unknown. A helper last heard from before that died with an earlier one. */
export const startedAt = pid => Date.parse(`${processFamily(Number(pid))?.start} UTC`) || 0;

const hosting = host => host?.state === "hosting" && sameProcess(host);

/** The marker of a session that hosts helpers right now, else null. */
export function activeHost(sid, bus = busDir()) {
  const host = sid ? readFrom(live(bus), nameOf(sid)) : null;
  return hosting(host) ? host : null;
}

export const isHelperHost = (sid, bus = busDir()) => activeHost(sid, bus) !== null;

/** For a hook: the same conversation resumed in another process is a normal session. Claude Code names its pid. */
export function hostHere(sid, bus = busDir(), claudePid = Number(process.env.CLAUDE_PID)) {
  const host = activeHost(sid, bus);
  return host && (!claudePid || claudePid === Number(host.pid)) ? host : null;
}

export const hostingPane = (pane, bus = busDir()) => !!pane && listHosts({ bus }).some(host => host.pane === pane && hosting(host));

/** For a relay server, which knows its parent process but no session id. */
export function processHostsHelpers(pid = process.ppid, bus = busDir()) {
  // Until the successor leads the handoff can still be taken back, and a released lease could not.
  const hosts = listHosts({ bus }).filter(host => host.state === "hosting" && host.settled);
  for (let at = pid, depth = 0; hosts.length && at > 1 && depth < 4; depth++) {
    if (hosts.some(host => Number(host.pid) === at && sameProcess(host))) return true;
    at = processFamily(at)?.ppid || 0;
  }
  return false;
}

/** Another session took the project since the handoff began. What the map said before proves nothing. */
export function successorLeads(host) {
  const lead = readOrchSession(host.project);
  return !!lead && lead !== host.sessionId && lead !== host.leadBefore;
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
  if (!host.nextPane || (host.watcher && sameProcess(host.watcher)) || !existsSync(WATCHER)) return false;
  start(host.sessionId, bus);
  return true;
}
