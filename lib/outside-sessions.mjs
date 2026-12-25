// #18151: which agent sessions run in a project folder, inside Trantor's panes and outside them. Read from
// the process table and herdr, nothing is changed. A run with no terminal holds no conversation.
import { execFileSync } from "node:child_process";
import { readlinkSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { herdrBin } from "../bin/herdr-agent.mjs";
import { rowsIn } from "./crew-rows.mjs";
import { listHosts } from "./helper-host.mjs";
import { isSeat } from "./leader.mjs";

const AGENT = /^(claude|codex|kimi|opencode)(\.exe)?$/;
// Subcommands and print mode: they answer and leave. For codex -p names a profile.
const HEADLESS = /^\S+\s+(exec|e|app-server|mcp|mcp-server|auth|login)(\s|$)/;
const PRINT = /\s(-p|--print)(\s|$)/;
// Trantor's sign-in window (`trantor provider login <name>`) runs the CLI only to sign in. Anchored at the
// program, so a parent whose prompt mentions the command is not taken for one.
const SIGN_IN = /^(?:\S*\/)?(?:node\s+(?:--\S+\s+)*)?(?:\S*\/)?(?:(?:trantor|cli\.mjs)\s+provider|provider\.mjs)\s+login(\s|$)/;

const said = (program, args, env) => execFileSync(program, args, { env, encoding: "utf8", timeout: 6000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 16 * 1024 * 1024 });

function processTable(env) {
  const rows = said(env.TRANTOR_PS_BIN || "/bin/ps", ["-axo", "pid=,ppid=,pgid=,tty=,comm="], env).split("\n");
  return rows.flatMap(row => {
    const found = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(row);
    if (!found) return [];
    const [, pid, ppid, pgid, tty, name] = found;
    return [{ pid: Number(pid), ppid: Number(ppid), pgid: Number(pgid), tty, agent: AGENT.exec(basename(name))?.[1] ?? "" }];
  });
}

// One lsof for all of them: one each costs a second on a busy Mac. It exits 1 when a process has left meanwhile.
function foldersOf(pids, env) {
  const folders = new Map();
  if (!pids.length) return folders;
  if (process.platform === "linux" && !env.TRANTOR_LSOF_BIN) {
    for (const pid of pids) try { folders.set(pid, readlinkSync(`/proc/${pid}/cwd`)); } catch { /* it has left */ }
    return folders;
  }
  let out = "";
  try { out = said(env.TRANTOR_LSOF_BIN || "/usr/sbin/lsof", ["-a", "-d", "cwd", "-p", pids.join(","), "-Fn"], env); } catch (error) { out = String(error.stdout ?? ""); }
  let pid = 0;
  for (const line of out.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) folders.set(pid, line.slice(1));
  }
  return folders;
}

const commandOf = (pid, env) => said(env.TRANTOR_PS_BIN || "/bin/ps", ["-o", "command=", "-p", String(pid)], env).trim();

function converses({ pid, agent }, env) {
  try {
    const command = commandOf(pid, env);
    return !HEADLESS.test(command) && !(agent !== "codex" && PRINT.test(command));
  } catch { return false; }
}

const signsIn = (ancestors, env) => ancestors.some(pid => {
  try { return SIGN_IN.test(commandOf(pid, env)); } catch { return false; }
});

// The herdr on PATH, else where its installer puts it: a bare shell has no ~/.local/bin.
export function herdr(args, env = process.env) {
  let out;
  try { out = said("herdr", args, env); } catch (error) {
    if (error.code !== "ENOENT" || !herdrBin()) throw error;
    out = said(herdrBin(), args, env);
  }
  return JSON.parse(out.slice(out.search(/[[{]/)));
}

/** What herdr says runs in each pane Trantor keeps for the project. */
function paneInfos(project, statePath, env) {
  return rowsIn(statePath).filter(row => row.project === project && row.kind !== "herdrws").flatMap(row => {
    try {
      const info = herdr(["pane", "process-info", "--pane", row.handle], env)?.result?.process_info;
      return info ? [{ pane: row.handle, kind: row.kind, info }] : [];
    } catch { return []; }
  });
}

// herdr names the foreground processes; a child of the pane's shell or of the same group is the pane's too.
function owns({ info }, process, parents) {
  if (process.pgid === Number(info.foreground_process_group_id)) return true;
  if ((info.foreground_processes || []).some(row => Number(row.pid) === process.pid)) return true;
  const shell = Number(info.shell_pid);
  return shell > 1 && parents(process).includes(shell);
}

/**
 * { outside, inPane }: the interactive agent processes whose folder is dir. outside are those in no pane of
 * the project, seats and helper hosts left out. inPane carry the pane and its row kind. Sign-in windows are in neither.
 */
export function folderSessions(dir, project, { statePath, bus, env = process.env } = {}) {
  const found = { outside: [], inPane: [] };
  let table, wanted;
  try { table = processTable(env); wanted = realpathSync(dir); } catch { return found; }
  const byPid = new Map(table.map(row => [row.pid, row]));
  const parents = ({ ppid }) => {
    const chain = [];
    for (let at = ppid; at > 1 && chain.length < 12; at = byPid.get(at)?.ppid) chain.push(at);
    return chain;
  };
  const atATerminal = table.filter(row => row.agent && !/^[?-]+$/.test(row.tty));
  const folders = foldersOf(atATerminal.map(row => row.pid), env);
  const here = atATerminal.filter(row => folders.get(row.pid) === wanted && converses(row, env) && !signsIn(parents(row), env));
  if (!here.length) return found;
  const panes = paneInfos(project, statePath, env);
  const hosts = new Set(listHosts({ project, bus }).map(host => Number(host.pid)));
  for (const row of here) {
    const pane = panes.find(one => owns(one, row, parents));
    if (pane) found.inPane.push({ ...row, pane: pane.pane, kind: pane.kind });
    else if (!hosts.has(row.pid) && !isSeat(row.pid)) found.outside.push(row);
  }
  return found;
}

export const describeSession = ({ agent, pid, tty }) => `${agent} (process ${pid} on ${tty})`;
