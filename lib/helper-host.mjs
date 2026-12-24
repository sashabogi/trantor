// A session that handed over while its helpers worked stays open only to host them (#17989).
// One marker file per PROCESS says so: pid, start time and pane. The session id in it is a label.
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { busDir } from "./project.mjs";
import { processFamily, sameStart } from "./session-instances.mjs";
import { ownProcess, parentProcesses, processSessions } from "./own-process.mjs";
import { withFileLock } from "./file-lock.mjs";
import { STATES } from "./helper-states.mjs";

const WATCHER = fileURLToPath(new URL("../bin/helper-watch.mjs", import.meta.url));
const ARRIVAL_WAIT_MS = 1000;
const KEEP_ENDED_MS = 14 * 24 * 3600 * 1000;

// The hooks start node only for a process with a file in the first folder, so both go with the last marker.
const live = bus => join(bus, "helper-hosts");
const past = bus => join(bus, "helper-hosts-ended");
const nameOf = pid => `${Number(pid)}.json`;

function readFrom(directory, name) {
  try { return JSON.parse(readFileSync(join(directory, name), "utf8")); } catch { return null; }
}

function filesIn(directory, ending) {
  try { return readdirSync(directory).filter(name => name.endsWith(ending)); } catch { return []; }
}

const listIn = directory => filesIn(directory, ".json").map(name => readFrom(directory, name)).filter(Boolean);

function removeLive(pid, bus) {
  for (const name of filesIn(live(bus), ".arrived")) if (name.startsWith(`${Number(pid)}-`)) rmSync(join(live(bus), name), { force: true });
  rmSync(join(live(bus), nameOf(pid)), { force: true });
  try { rmdirSync(live(bus)); } catch { /* another process still hosts, or none ever did */ }
}

/** By pid, or by any label a host had: the newest one, live before ended. */
export function readHost(key, bus = busDir()) {
  const pick = hosts => hosts.filter(host => Number(key) === Number(host.pid) || host.sessionId === key).sort((a, b) => b.since - a.since)[0];
  return key ? pick(listIn(live(bus))) ?? pick(listIn(past(bus))) ?? null : null;
}

export const readMarker = (pid, bus = busDir()) => readFrom(live(bus), nameOf(pid));

// Two programs change a marker, the handoff and its watcher: each looks and writes in one step.
const locked = (bus, change, options) => { mkdirSync(bus, { recursive: true }); return withFileLock(live(bus), change, options); };

export const saveHost = (host, bus = busDir()) => locked(bus, () => put(host, bus));

/** Changes the marker only while it is still the one the caller looked at. False when it is gone or somebody else's. */
export const updateHost = (seen, changes = {}, bus = busDir()) => locked(bus, () => {
  const now = readMarker(seen.pid, bus);
  if (!now || now.since !== seen.since || now.watcher?.pid !== seen.watcher?.pid) return false;
  // What another program added since the caller looked, such as the new pane, stays.
  put({ ...now, ...seen, ...changes }, bus);
  return true;
});

function put(host, bus) {
  const directory = host.state === "ended" ? past(bus) : live(bus);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, nameOf(host.pid)), temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ ...host, settled: host.state === "hosting" }, null, 2), { mode: 0o600 });
  renameSync(temporary, file);
  if (host.state === "ended") removeLive(host.pid, bus);
  return host;
}

export const dropHost = (pid, bus = busDir()) => locked(bus, () => removeLive(pid, bus));

export const listHosts = ({ project = "", bus = busDir() } = {}) => listIn(live(bus)).filter(host => !project || host.project === project);

export function pruneHosts(bus = busDir(), now = Date.now()) {
  for (const host of listIn(past(bus))) if (now - host.endedAt > KEEP_ENDED_MS) rmSync(join(past(bus), nameOf(host.pid)), { force: true });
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

const watched = host => !!host.watcher && sameProcess(host.watcher);

/** Hooks and tools of this process are off. While no successor is proven that needs somebody who can give them back. */
export const mutes = host => !!STATES[host?.state]?.mutes && sameProcess(host) && (host.state !== "opening" || watched(host));

/** The marker of the Claude process this code runs in, whatever its conversation is called now. */
export function markerHere(bus = busDir(), own = ownProcess) {
  if (!existsSync(live(bus))) return null;
  const pids = new Set(listHosts({ bus }).map(host => Number(host.pid)));
  const process = pids.size ? own({ known: pids }) : null;
  const host = process && readMarker(process.pid, bus);
  return host && sameProcess(host) ? host : null;
}

export function hostHere(bus = busDir()) {
  const host = markerHere(bus);
  return host && mutes(host) ? host : null;
}

export const hostingPane = (pane, bus = busDir()) => !!pane && listHosts({ bus }).some(host => host.pane === pane && mutes(host));

/** A conversation that lives in a muted process now, so nobody may resume or wake it for the project. */
export const hostsSession = (sid, bus = busDir()) => !!sid && listHosts({ bus }).some(host =>
  mutes(host) && (host.sessionId === sid || processSessions(host, bus).some(session => session.id === sid)));

/** For a relay server: its session gave the lease up for good. */
export function processYieldsLease(bus = busDir()) {
  const host = markerHere(bus);
  return !!host && STATES[host.state].yieldsLease;
}

/**
 * A leading session starts: every host of the project that waits for a successor may look whether this is it.
 * A process nobody can name is written down with all its parents.
 */
export function recordArrival(project, { bus = busDir(), own = ownProcess(), pane = process.env.HERDR_PANE_ID || "", source = "", parents = parentProcesses } = {}) {
  const hosts = listHosts({ project, bus });
  if (!hosts.length) return;
  const processes = own ? [own] : parents();
  for (const host of hosts) {
    if (processes.some(one => Number(one.pid) === Number(host.pid))) continue;
    // Not even its parents are known: only a fresh start is certainly not the old session under a new name.
    if (!processes.length && source !== "startup") continue;
    const write = () => {
      if (readMarker(host.pid, bus)) writeFileSync(join(live(bus), `${Number(host.pid)}-${processes[0]?.pid ?? 0}.arrived`), JSON.stringify({ processes, pane, unnamed: !own }), { mode: 0o600 });
    };
    // A session start waits for nobody long. The file has a name of its own: at worst it outlives its marker.
    try { locked(bus, write, { waitMs: ARRIVAL_WAIT_MS }); } catch { write(); }
  }
}

// The successor is another living process than the host that began to lead in the pane the handoff opened.
// info is herdr's word on that pane, or null. One that began to lead but cannot be named counts too, unless its
// pane is another one: it has the handoff and the inbox, and only the old session can be found to be muted.
export function successorOf(host, info, bus = busDir()) {
  const inFront = (info?.foreground_processes || []).map(row => Number(row?.pid));
  const opened = !!host.nextPane && host.nextPane !== host.pane;
  for (const name of filesIn(live(bus), ".arrived").filter(name => name.startsWith(`${Number(host.pid)}-`))) {
    const { processes = [], pane = "", unnamed = false } = readFrom(live(bus), name) || {};
    const found = opened && processes.find(one => Number(one.pid) !== Number(host.pid) && (info ? inFront.includes(Number(one.pid)) : pane === host.nextPane) && sameProcess(one));
    if (found) return found;
    if (unnamed && (!pane || pane === host.nextPane)) return { pid: 0, start: "" };
  }
  return null;
}

export function startWatcher(pid, bus = busDir()) {
  const env = { ...process.env, AGENT_BUS_DIR: bus };
  // The watcher outlives the pane it was started from, and it closes that pane.
  for (const name of ["HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID", "CLAUDE_PID"]) delete env[name];
  mkdirSync(join(bus, "logs"), { recursive: true });
  const log = openSync(join(bus, "logs", "helper-watch.log"), "a");
  const child = spawn(process.execPath, [WATCHER, "--host", String(pid)], { detached: true, stdio: ["ignore", log, log], env });
  closeSync(log);
  child.unref();
  return child.pid;
}

/** A watcher that died is started again by the next hook that notices. */
export function keepWatcher(host, bus = busDir(), start = startWatcher) {
  if (watched(host) || !existsSync(WATCHER)) return false;
  start(host.pid, bus);
  return true;
}
