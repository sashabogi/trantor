// Which process leads a project, and in which pane it is now: pane ids change, a living process does not (#17989).
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { listHosts, mutes, sameProcess } from "./helper-host.mjs";
import { ownProcess, parentProcesses } from "./own-process.mjs";
import { readOrchSession } from "./project.mjs";

const fileOf = (project, bus) => join(bus, "leaders", `${project}.json`);

/** A session begins to lead. A process nobody can name is written down with its parents, the herdr server among them. */
export function recordLeader(project, bus, { own = ownProcess(), parents = parentProcesses } = {}) {
  const processes = own ? [own] : parents();
  if (!processes.length) return;
  mkdirSync(join(bus, "leaders"), { recursive: true, mode: 0o700 });
  const temporary = `${fileOf(project, bus)}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify({ processes, named: !!own }), { mode: 0o600 });
  renameSync(temporary, fileOf(project, bus));
}

function recorded(project, bus) {
  try {
    const { processes, named = false } = JSON.parse(readFileSync(fileOf(project, bus), "utf8"));
    return processes.filter(sameProcess).map(one => ({ ...one, named }));
  } catch { return []; }
}

// A crew seat may work under the project's session files, but it leads nothing. Only whether it is one leaves this function.
export function isSeat(pid) {
  try { return /\s(?:TRANTOR_SEAT|RELAY_AGENT)=\S/.test(execFileSync(process.env.TRANTOR_PS_BIN || "ps", ["eww", "-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 })); } catch { return false; }
}

// Linux writes the start as a number of ticks, which says nothing here.
const startOf = session => (/[A-Za-z]{3}/.test(session.procStart) ? String(session.procStart) : "");

// Claude Code's own list of running sessions knows a leader that started before Trantor wrote them down.
export function sessionProcesses(id, home = homedir()) {
  if (!id) return [];
  const folder = join(home, ".claude", "sessions");
  let names;
  try { names = readdirSync(folder).filter(name => name.endsWith(".json")); } catch { return []; }
  return names.flatMap(name => { try { return [JSON.parse(readFileSync(join(folder, name), "utf8"))]; } catch { return []; } })
    .filter(session => session.sessionId === id).map(session => ({ pid: Number(session.pid), start: startOf(session) })).filter(one => sameProcess(one) && !isSeat(one.pid));
}

// One that is muted for its helpers never leads.
function free(processes, project, bus) {
  const hosts = new Set(listHosts({ project, bus }).filter(mutes).map(host => Number(host.pid)));
  return processes.filter(one => !hosts.has(Number(one.pid)));
}

/** The living processes that may be the project's leader. */
export function leaderProcesses(project, bus, home = homedir()) {
  const found = free(recorded(project, bus), project, bus);
  // A parent can outlive its leader by weeks, so only a named process makes the session files needless.
  return found.some(one => one.named) ? found : [...found, ...free(sessionProcesses(readOrchSession(project), home), project, bus)];
}

/** The leader Trantor itself wrote down by name still lives: starting another one would make two. */
export function namedLeader(project, bus) {
  return free(recorded(project, bus), project, bus).find(one => one.named) || null;
}

const SHELL = /^-?(?:zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu|login)$/;

const isShell = (row, info) => Number(row?.pid) === Number(info?.shell_pid) || SHELL.test(basename(String(row?.name || "")));

/** herdr answered, and nothing runs in front of the pane's shell. */
export function onlyItsShell(info) {
  const rows = info?.foreground_processes || [];
  return rows.length > 0 && rows.every(row => isShell(row, info));
}

/** The pane one of these processes is in front of, or "". call runs herdr and gives its parsed answer or null. */
export function paneOfProcess(processes, call) {
  if (!processes.length) return "";
  const listed = call(["pane", "list"]);
  const panes = listed?.result?.panes ?? listed?.panes ?? [];
  const leads = (row, info) => processes.some(one => Number(one.pid) === Number(row?.pid) && !(one.named ? SHELL.test(basename(String(row.name || ""))) : isShell(row, info)));
  return panes.map(pane => pane.pane_id || pane.id || "").find(pane => {
    const info = pane && call(["pane", "process-info", "--pane", pane])?.result?.process_info;
    return !!info && (info.foreground_processes || []).some(row => leads(row, info));
  }) || "";
}
