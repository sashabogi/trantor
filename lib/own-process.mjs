// Which Claude Code process this code runs in, and which conversations that process has had (#17989).
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { busDir } from "./project.mjs";
import { processFamily, sameStart } from "./session-instances.mjs";

const CLAUDE = /^(?:\S*\/)?claude(?:\.exe)?(?:\s|$)|\/claude\/versions\/\S+(?:\s|$)/;

function commandOf(pid) {
  try { return execFileSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 }).trim(); } catch { return ""; }
}

/**
 * The nearest Claude above this process. Claude Code names it in CLAUDE_PID; without that the parents are asked.
 * known holds pids that count as one whatever their command looks like.
 */
export function ownProcess({ known = new Set(), trustName = true, env = process.env, from = process.ppid } = {}) {
  const named = trustName ? Number(env.CLAUDE_PID) : 0;
  if (named > 1) return { pid: named, start: processFamily(named)?.start || "" };
  for (let at = from, depth = 0; at > 1 && depth < 8; depth++) {
    const family = processFamily(at);
    if (!family) return null;
    if (known.has(at) || CLAUDE.test(commandOf(at))) return { pid: at, start: family.start };
    at = family.ppid;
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
