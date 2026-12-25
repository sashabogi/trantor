// #17965: stop everything a turn, a gate or a suite started. A process belongs to the run by its
// process group, by its parent chain, or by a random mark the run puts into its children's
// environment. The mark survives a new process group and a parent that already ended.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { procTable } from "./seat-checks/process.mjs";

export const MARKS_VAR = "TRANTOR_RUN_MARKS";
const GRACE_MS = 5000;
// Machine services that are meant to outlive whatever first started them.
const SERVICES = new Set(["colima", "limactl", "lima", "docker", "com.docker.backend", "qemu-system-aarch64",
  "vfkit", "ssh-agent", "gpg-agent", "ollama", "tailscaled", "herdr"]);
// Trantor's own helpers, which a hook or a runner detaches on purpose.
const HELPERS = new Set(["crew-runner.mjs", "helper-runner.mjs", "helper-watch.mjs", "orchestrate.mjs", "duty.mjs",
  "duty-nudge-watch.mjs", "wake-nudge.mjs", "resource-guardian.mjs", "balances-agent.mjs", "hub.mjs", "seats.mjs",
  "herdr-agent.mjs", "handoff-now.mjs", "close-after-handoff.mjs", "summarize.mjs", "focus-title.mjs"]);

/** An environment for children of one run. Marks stack, so a run inside a run belongs to both. */
export function markedEnv(env = process.env) {
  const mark = randomBytes(9).toString("hex");
  return { mark, env: { ...env, [MARKS_VAR]: [env[MARKS_VAR], mark].filter(Boolean).join(",") } };
}

const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

function linuxTable() {
  const entry = `${MARKS_VAR}=`;
  return procTable().map(row => ({ ...row,
    command: read(`/proc/${row.pid}/cmdline`).replaceAll("\0", " ").trim(),
    marks: read(`/proc/${row.pid}/environ`).split("\0").find(e => e.startsWith(entry))?.slice(entry.length).split(",") || [] }));
}

// macOS shows the environment behind the command, except for the system's own binaries.
function psTable() {
  const out = execFileSync("ps", ["axeww", "-o", "pid=,ppid=,pgid=,stat=,lstart=,command="],
    { env: { ...process.env, LC_ALL: "C", TZ: "UTC" }, encoding: "utf8", timeout: 10_000, maxBuffer: 256 * 1024 * 1024 });
  return out.split("\n").flatMap(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d+)\s+(.*)$/.exec(line);
    if (!m || m[4].startsWith("Z")) return [];
    const marks = new RegExp(`(?:^| )${MARKS_VAR}=([0-9a-f,]+)(?: |$)`).exec(m[6])?.[1].split(",") || [];
    return [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[5], command: m[6], marks }];
  });
}

export const treeTable = () => (process.platform === "linux" ? linuxTable() : psTable());

/** What a turn end leaves running: services and Trantor's helpers that the turn itself started.
 *  The same program started by a test run inside the turn carries a further mark and is stopped. */
export function keptAtTurnEnd(row, mark) {
  if (row.marks.length && row.marks.at(-1) !== mark) return false;
  const words = row.command.split(" ").slice(0, 3).map(word => word.split("/").at(-1));
  return SERVICES.has(words[0]) || words.some(word => HELPERS.has(word));
}

function closure(rows, seed, follows) {
  for (let size = -1; size !== seed.size;) {
    size = seed.size;
    for (const row of rows) if (!seed.has(row.pid) && follows(row, seed)) seed.add(row.pid);
  }
  return seed;
}

/** The pids of one run. Never this process or one of its ancestors. */
export function members(rows, { group = 0, mark = "", keep = () => false } = {}) {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const off = new Set([0, 1]);
  for (let pid = process.pid; pid > 1 && !off.has(pid); pid = byPid.get(pid)?.ppid) off.add(pid);
  const kept = closure(rows, new Set(rows.filter(row => keep(row, mark)).map(row => row.pid)),
    (row, seen) => seen.has(row.ppid));
  const free = row => !off.has(row.pid) && !kept.has(row.pid);
  const seed = new Set(rows.filter(row => free(row) && ((group && row.pgid === group) || (mark && row.marks.includes(mark))))
    .map(row => row.pid));
  return closure(rows, seed, (row, found) => free(row) && (found.has(row.ppid) || found.has(row.pgid)));
}

function signal(pid, name) {
  try { process.kill(pid, name); } catch { /* already gone */ }
}

// Yields the milliseconds to wait, so one body serves the blocking and the async caller. Start
// times tie a pid to the process first seen, so a reused pid is never signalled.
function* stopping(target, { graceMs = GRACE_MS, table = treeTable } = {}) {
  const seen = new Map();
  const survivors = () => {
    const rows = table();
    const found = members(rows, target);
    for (const row of rows) if (found.has(row.pid) && !seen.has(row.pid)) seen.set(row.pid, row);
    return rows.filter(row => seen.get(row.pid)?.start === row.start);
  };
  const termed = new Set();
  let left = survivors();
  for (const deadline = Date.now() + graceMs; left.length && Date.now() < deadline; left = survivors()) {
    for (const row of left) if (!termed.has(row.pid)) { termed.add(row.pid); signal(row.pid, "SIGTERM"); }
    yield 100;
  }
  for (let attempt = 0; left.length && attempt < 10; attempt++, left = survivors()) {
    for (const row of left) signal(row.pid, "SIGKILL");
    yield 100;
  }
  return { stopped: [...seen.values()], left };
}

// A table that cannot be read must not fail the turn or the suite; the group is still signalled.
function failed(target, error) {
  if (target.group) signal(-target.group, "SIGKILL");
  return { stopped: [], left: [], error: error.message };
}

export function stopTreeSync(target, options) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const steps = stopping(target, options);
  try {
    let step = steps.next();
    while (!step.done) { Atomics.wait(gate, 0, 0, step.value); step = steps.next(); }
    return step.value;
  } catch (error) { return failed(target, error); }
}

export async function stopTree(target, options) {
  const steps = stopping(target, options);
  try {
    let step = steps.next();
    while (!step.done) { await new Promise(done => setTimeout(done, step.value)); step = steps.next(); }
    return step.value;
  } catch (error) { return failed(target, error); }
}
