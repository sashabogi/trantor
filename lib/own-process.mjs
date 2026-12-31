// Which Claude Code process this code runs in, and which conversations that process has had (#17989).
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { busDir } from "./project.mjs";
import { processFamily, sameStart } from "./session-instances.mjs";

const CLAUDE = /^(?:\S*\/)?claude(?:\.exe)?(?:\s|$)|\/claude\/versions\/\S+(?:\s|$)/;

export const isClaudeCommand = command => CLAUDE.test(command);

// One question per parent: every session start waits for these.
export function parentRow(pid) {
  try {
    const said = execFileSync("ps", ["-o", "ppid=,lstart=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 1000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
    const [, ppid, start, command] = /^\s*(\d+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+([\s\S]*)$/.exec(said);
    return { ppid: Number(ppid), start: start.split(/\s+/).join(" "), command: command.trim() };
  } catch { return null; }
}

/**
 * The nearest Claude above this process. CLAUDE_PID is a hint: it counts only as the name of a parent, because
 * a session started from another one's shell can inherit it. known holds pids that count whatever their command is.
 */
export function ownProcess({ known = new Set(), env = process.env, from = process.ppid } = {}) {
  const named = Number(env.CLAUDE_PID);
  for (let at = from, depth = 0; at > 1 && depth < 8; depth++) {
    const row = parentRow(at);
    if (!row) return null;
    if (known.has(at) || at === named || CLAUDE.test(row.command)) return { pid: at, start: row.start };
    at = row.ppid;
  }
  return null;
}

/** Every parent of this process, for an agent whose name we do not know. */
export function parentProcesses(from = process.ppid) {
  const found = [];
  for (let at = from; at > 1 && found.length < 8;) {
    const family = processFamily(at);
    if (!family) break;
    found.push({ pid: at, start: family.start });
    at = family.ppid;
  }
  return found;
}

const historyOf = (pid, bus) => join(bus, "session-instances", String(Number(pid)));

/** /clear and /resume give a process a new conversation; its helpers stay with the one that started them. */
export function recordProcessSession(id, transcript, { bus = busDir(), own = ownProcess() } = {}) {
  if (!own || !id || processSessions(own, bus).some(session => session.id === id)) return;
  mkdirSync(historyOf(own.pid, bus), { recursive: true, mode: 0o700 });
  appendFileSync(join(historyOf(own.pid, bus), "sessions.jsonl"), JSON.stringify({ id, transcript, start: own.start }) + "\n", { mode: 0o600 });
}

export function processSessions({ pid, start }, bus = busDir()) {
  let text;
  try { text = readFileSync(join(historyOf(pid, bus), "sessions.jsonl"), "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } })
    .filter(session => sameStart(session.start, start) === true);
}

/** Every conversation this process had: the ones its start hook wrote down and the one the handoff knows. */
export const transcriptsOf = (host, bus = busDir()) => [...new Set([host.transcript, ...processSessions(host, bus).map(session => session.transcript)].filter(Boolean))];

/** Shell commands Claude Code itself started and that still run: its direct children under a shell snapshot. */
export function shellCommands(host, list = () => execFileSync("ps", ["-axo", "pid=,ppid=,command="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 })) {
  let rows;
  try { rows = list().split("\n"); } catch { return [{ pid: 0, command: "unknown, the process list could not be read" }]; }
  return rows.flatMap(row => {
    const [, pid, ppid, command] = /^\s*(\d+)\s+(\d+)\s+([\s\S]+)$/.exec(row) || [];
    if (Number(ppid) !== Number(host.pid) || !command.includes("shell-snapshots")) return [];
    return [{ pid: Number(pid), command: (/eval '([\s\S]*)/.exec(command)?.[1] || command).slice(0, 200) }];
  });
}
