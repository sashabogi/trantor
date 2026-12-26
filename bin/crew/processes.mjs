import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { readTurnState } from "../../lib/turnstate.mjs";
import { checkoutFor } from "../../lib/project.mjs";
import { call } from "./core.mjs";

export const runnerRecord = (ctx, project, agent) => join(ctx.seatDir, `${project}-${agent}.runner.json`);

// Exclude the launcher shell and keep checkout paths with spaces intact.
export function matchesRunner(command, label, dir = "", persona = label, project = "") {
  const match = command.trim().match(/^(?:\S*\/)?node(?:js)?\s+(?:.*\/)?crew-runner\.mjs\s+(.+)$/);
  if (!match) return false;
  const args = match[1];
  const words = args.split(/\s+/);
  const named = words.indexOf("--persona");
  if (named >= 0 && words[named + 1] !== persona) return false;
  if (named < 0 && words[0] !== label && words[0] !== persona) return false;
  const rest = args.slice(words[0].length).trimStart();
  const explicit = words.indexOf("--project");
  if (project && explicit >= 0 && words[explicit + 1] !== project) return false;
  if (!dir) return !project || explicit >= 0 || basename(rest.split(" --")[0]) === project;
  return rest === dir || rest.startsWith(dir + " --");
}

// Invalid swap metadata is unknown, so it cannot authorize discarding a row.
export function runnerMissing(commands, bus, project, persona, fallbackDir = "") {
  let record;
  try {
    record = JSON.parse(readFileSync(runnerRecord({ seatDir: join(bus, "seats") }, project, persona), "utf8"));
  } catch (error) { if (error.code !== "ENOENT") return false; }
  const label = record?.label || persona;
  const dir = readTurnState(persona, project, bus)?.runnerDir || record?.dir || fallbackDir;
  return !commands.some(line => matchesRunner(line, label, dir, persona, project));
}

// A host reboot can take the launcher shell too. Check local runners even
// while the hub's last heartbeat is fresh. Never infer a remote death from ps.
export function missingLocalRunners(peers, machine, bus, exec = call) {
  const local = peers.filter(peer => machine && peer.machine === machine);
  const missing = new Set();
  if (!local.length) return missing;
  const snapshot = exec("ps", ["-axww", "-o", "command="]);
  if (snapshot.status !== 0 || !snapshot.stdout.trim()) return missing;
  const commands = snapshot.stdout.split("\n").filter(line => line.includes("crew-runner.mjs "));
  for (const { session } of local) {
    const [persona, project] = session.split(":");
    if (!/^[\w-]+:[\w.-]+$/.test(session)) continue;
    if (runnerMissing(commands, bus, project, persona)) missing.add(session);
  }
  return missing;
}

export function seatProcesses(ctx, project, agent, exec = call) {
  if (ctx.env.CREW_NO_PROC_KILL === "1") return [];
  let label = agent, dir = checkoutFor(project, ctx.env) || ctx.dir;
  try {
    const record = JSON.parse(readFileSync(runnerRecord(ctx, project, agent), "utf8"));
    label = record.label;
    dir = record.dir;
  } catch (error) { if (error.code !== "ENOENT") throw error; }
  const snapshot = exec("ps", ["-axww", "-o", "pid=,ppid=,command="]);
  if (snapshot.status !== 0) throw new Error("could not read crew processes");
  const rows = snapshot.stdout.split("\n").map(line => {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    return match ? { pid: Number(match[1]), parent: Number(match[2]), command: match[3] } : null;
  }).filter(Boolean);
  const ids = new Set(rows.filter(row => matchesRunner(row.command, label, dir, agent, project)).map(row => row.pid));
  let before;
  do { before = ids.size; for (const row of rows) if (ids.has(row.parent)) ids.add(row.pid); } while (ids.size > before);
  return [...ids];
}

export function signalProcesses(pids, signal) {
  for (const pid of pids) {
    try { process.kill(pid, signal); } catch (error) { if (error.code !== "ESRCH") throw error; }
  }
}

// Keep the original descendants identifiable even when their runner exits and they are reparented.
export function processWitnesses(pids, exec = call) {
  if (!pids.length) return new Map();
  const snapshot = exec("ps", ["-axww", "-o", "pid=,stat=,lstart=,command="]);
  if (snapshot.status !== 0) throw new Error("could not verify crew processes");
  const wanted = new Set(pids);
  const found = new Map();
  for (const line of snapshot.stdout.split("\n")) {
    const match = line.trim().match(/^(\d+)\s+(\S+)\s+(.+)$/);
    if (match && wanted.has(Number(match[1])) && !match[2].startsWith("Z")) found.set(Number(match[1]), match[3]);
  }
  return found;
}
