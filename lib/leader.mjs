// Which process leads a project, and in which pane it is now: pane ids change, a living process does not (#17989).
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { listHosts, mutes, sameProcess } from "./helper-host.mjs";
import { ownProcess, parentProcesses } from "./own-process.mjs";
import { readOrchSession } from "./project.mjs";

const fileOf = (project, bus) => join(bus, "leaders", `${project}.json`);

/** A session begins to lead. A process nobody can name is written down with its parents. */
export function recordLeader(project, bus, { own = ownProcess(), parents = parentProcesses() } = {}) {
  const processes = own ? [own] : parents;
  if (!processes.length) return;
  mkdirSync(join(bus, "leaders"), { recursive: true, mode: 0o700 });
  const temporary = `${fileOf(project, bus)}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ processes }), { mode: 0o600 });
  renameSync(temporary, fileOf(project, bus));
}

function recorded(project, bus) {
  try { return JSON.parse(readFileSync(fileOf(project, bus), "utf8")).processes.filter(sameProcess); } catch { return []; }
}

// Claude Code's own list of running sessions knows a leader that started before Trantor wrote them down.
function bySession(project, home) {
  const id = readOrchSession(project), folder = join(home, ".claude", "sessions");
  if (!id) return [];
  let names;
  try { names = readdirSync(folder).filter(name => name.endsWith(".json")); } catch { return []; }
  return names.flatMap(name => { try { return [JSON.parse(readFileSync(join(folder, name), "utf8"))]; } catch { return []; } })
    .filter(session => session.sessionId === id).map(session => ({ pid: Number(session.pid), start: "" })).filter(sameProcess);
}

// One that is muted for its helpers never leads.
function free(processes, project, bus) {
  const hosts = new Set(listHosts({ project, bus }).filter(mutes).map(host => Number(host.pid)));
  return processes.filter(one => !hosts.has(Number(one.pid)));
}

/** The living processes that may be the project's leader. */
export function leaderProcesses(project, bus, home = homedir()) {
  const found = free(recorded(project, bus), project, bus);
  return found.length ? found : free(bySession(project, home), project, bus);
}

/** The leader Trantor itself wrote down by name still lives: starting another one would make two. */
export function namedLeader(project, bus) {
  const found = free(recorded(project, bus), project, bus);
  return found.length === 1 ? found[0] : null;
}

const SHELL = /^-?(?:zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu|login)$/;

/** The pane one of these processes is in front of, or "". call runs herdr and gives its parsed answer or null. */
export function paneOfProcess(processes, call) {
  if (!processes.length) return "";
  const pids = new Set(processes.map(one => Number(one.pid)));
  const listed = call(["pane", "list"]);
  const panes = listed?.result?.panes ?? listed?.panes ?? [];
  return panes.map(pane => pane.pane_id || pane.id || "").find(pane => pane &&
    (call(["pane", "process-info", "--pane", pane])?.result?.process_info?.foreground_processes || []).some(row => pids.has(Number(row?.pid)) && !SHELL.test(basename(String(row.name || ""))))) || "";
}
