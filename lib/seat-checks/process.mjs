// #17851: run one check command, and stop what it started. Only what is proven to be the check's own is
// stopped: its process group, and descendants seen while it ran, matched by their start time.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { execFile, execFileSync, spawn } from "node:child_process";

const KEEP_BYTES = 256 * 1024;
const MAX_BYTES = 200 * 1024 * 1024;
const sleep = ms => new Promise(done => setTimeout(done, ms));
const read = path => { try { return readFileSync(path, "utf8"); } catch { return ""; } };

// ps writes start times in the caller's language and time zone. Two runners must read the same text.
const PS_ENV = { ...process.env, LC_ALL: "C", TZ: "UTC" };

function ps(args) {
  return new Promise(done => execFile("ps", args, { env: PS_ENV, timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
    (error, stdout) => done(error && !stdout ? [] : String(stdout).split("\n"))));
}

function startOf(pid) {
  if (process.platform === "linux") {
    const stat = read("/proc/" + pid + "/stat");
    return stat.slice(stat.lastIndexOf(")") + 2).trim().split(" ")[19] || "";
  }
  try { return execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { env: PS_ENV, encoding: "utf8", timeout: 10_000 }).trim(); }
  catch { return ""; }
}

/// Who holds a lock or a folder: the process id and when it started, because ids are used again.
export const owner = () => ({ pid: process.pid, start: OWN_START });
const OWN_START = startOf(process.pid);

/// Alive unless proven otherwise. A runner that slept with its machine is alive, however old its file is.
export function ownerAlive(who) {
  if (!(who?.pid > 0)) return false;
  try { process.kill(who.pid, 0); } catch (error) { if (error.code === "ESRCH") return false; }
  const start = who.start && startOf(who.pid);
  return !start || start === who.start;
}

/// Linux: straight from /proc. The start time ps prints there is worked out from the uptime and can
/// differ by a second between two calls; the clock ticks in /proc never change.
export function procTable(root = "/proc") {
  const rows = [];
  for (const pid of readdirSync(root).filter(n => /^\d+$/.test(n))) {
    const stat = read(root + "/" + pid + "/stat");
    // The name sits in brackets and can hold brackets and spaces itself.
    const f = stat.slice(stat.lastIndexOf(")") + 2).trim().split(" ");
    if (f.length > 19 && f[0] !== "Z") rows.push({ pid: Number(pid), ppid: Number(f[1]), pgid: Number(f[2]), start: f[19] });
  }
  return rows;
}

async function processTable() {
  if (process.platform === "linux") return procTable();
  return (await ps(["-axo", "pid=,ppid=,pgid=,stat=,lstart="])).map(l => /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(l))
    .filter(m => m && !m[4].startsWith("Z")).map(m => ({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), start: m[5] }));
}

// A child that starts its own process group and outlives its parent is only found if it was seen
// before that, so the running check is looked at again and again. Start times rule out reused ids.
function follow(known, rows) {
  const alive = new Map(rows.map(r => [r.pid, r]));
  for (const [pid, start] of known) if (alive.get(pid)?.start !== start) known.delete(pid);
  for (let before = -1; before !== known.size;) {
    before = known.size;
    for (const r of rows) {
      if (r.pid !== process.pid && !known.has(r.pid) && (known.has(r.ppid) || known.has(r.pgid))) known.set(r.pid, r.start);
    }
  }
}

// The group's number belongs to the check while its leader is the process that was started, or while
// members are left without any leader.
function groupMembers(rows, { group, start }) {
  const leader = rows.find(r => r.pid === group);
  if (!group || (leader && start && leader.start !== start)) return [];
  return rows.filter(r => r.pgid === group);
}

function kill(pid, signal) {
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/// Stops the proven processes of one check. Returns those that would not die.
export async function stopCheck({ group = 0, start = "", known = new Map() }) {
  let left = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    const rows = await processTable();
    for (const r of groupMembers(rows, { group, start })) known.set(r.pid, r.start);
    follow(known, rows);
    left = [...known.keys()];
    if (!left.length) return [];
    for (const pid of left) kill(pid, attempt ? "SIGKILL" : "SIGTERM");
    await sleep(attempt ? 100 : 500);
  }
  return left.map(pid => ({ pid, start: known.get(pid), command: "would not stop" }));
}

const GRACE_MS = 3000;

/// Of the processes about to be named, those still there after a moment. Many are only slow to end.
export async function stillAlive(left, { graceMs = GRACE_MS, table = processTable } = {}) {
  for (const deadline = Date.now() + graceMs; left.length;) {
    const rows = await table();
    // A table without this process was not read, so it proves nothing about the others.
    if (rows.some(r => r.pid === process.pid)) {
      left = left.filter(p => rows.some(r => r.pid === p.pid && (!p.start || r.start === p.start)));
    }
    if (Date.now() >= deadline) break;
    await sleep(200);
  }
  return left;
}

/// After a crash there is only the file the runner kept. Its group counts only through recorded
/// members, because the number itself may have been given away since.
export async function stopRecorded(file) {
  let saved;
  try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { return []; }
  return stopCheck({ known: new Map(saved.known) });
}

/// Processes that carry the check's id in their environment but were never seen starting. Likely
/// strays, not proof, so they are named and left alone. A path in an argument is not enough.
export async function strays(marker) {
  const entry = "TRANTOR_CHECK_ID=" + marker;
  if (process.platform === "linux") {
    return readdirSync("/proc").filter(n => /^\d+$/.test(n) && read("/proc/" + n + "/environ").split("\0").includes(entry))
      .map(n => ({ pid: Number(n), start: startOf(Number(n)), command: read("/proc/" + n + "/cmdline").replaceAll("\0", " ").trim().slice(0, 80) }));
  }
  const split = lines => new Map(lines.map(l => /^\s*(\d+)\s(.*)$/.exec(l)).filter(Boolean).map(m => [Number(m[1]), m[2].trimEnd()]));
  const plain = split(await ps(["axww", "-o", "pid=,command="]));
  const full = split(await ps(["axeww", "-o", "pid=,command="]));
  return [...plain].filter(([pid, command]) => full.get(pid)?.startsWith(command)
    && (full.get(pid).slice(command.length) + " ").includes(" " + entry + " "))
    .map(([pid, command]) => ({ pid, start: startOf(pid), command: command.slice(0, 80) }));
}

export function endOfFile(path, bytes = KEEP_BYTES) {
  let fd;
  try {
    fd = openSync(path, "r");
    const size = fstatSync(fd).size;
    const buffer = Buffer.alloc(Math.min(size, bytes));
    readSync(fd, buffer, 0, buffer.length, size - buffer.length);
    return buffer.toString("utf8");
  } catch { return ""; } finally { if (fd !== undefined) closeSync(fd); }
}

const sizeOf = path => { try { return statSync(path).size; } catch { return 0; } };

// If the runner is killed outright nobody is left to keep the time limit, so this small shell
// watches both and stops the check's group. The long form of kill is the one dash accepts too.
const GUARD = 'while kill -0 "$1" 2>/dev/null; do kill -0 "$2" 2>/dev/null || exit 0; sleep 2; done; kill -s KILL -- "-$2" 2>/dev/null';

/// Runs the command at low priority in its own group. Output goes to a file, because a stray
/// holding a pipe open would keep the runner waiting.
export async function runCommand({ command, cwd, env, marker, outFile, recordFile, limitMs, stopReason = async () => "", tickMs = 1000,
  guardShell = "/bin/sh" }) {
  const out = openSync(outFile, "w", 0o600);
  const child = spawn("/usr/bin/nice", ["-n", "10", "/bin/sh", "-c", command],
    { cwd, env, detached: true, stdio: ["ignore", out, out] });
  closeSync(out);
  let ended = null;
  const exit = new Promise(done => {
    child.once("error", error => done(ended = { startError: error.message }));
    child.once("exit", (code, signal) => done(ended = { code, signal }));
  });
  if (!child.pid) return { ...await exit, output: "", left: [] };
  const guard = spawn(guardShell, ["-c", GUARD, "guard", String(process.pid), String(child.pid)], { detached: true, stdio: "ignore" });
  guard.unref();
  const known = new Map();
  const deadline = Date.now() + limitMs;
  let verdict = {}, start = "", recorded = "";
  while (!ended) {
    const rows = await processTable();
    start ||= rows.find(r => r.pid === child.pid)?.start || "";
    for (const r of groupMembers(rows, { group: child.pid, start })) known.set(r.pid, r.start);
    follow(known, rows);
    const record = JSON.stringify({ known: [...known] });
    if (recordFile && record !== recorded) writeFileSync(recordFile, recorded = record, { mode: 0o600 });
    if (Date.now() >= deadline) verdict = { timedOut: true };
    else if (sizeOf(outFile) > MAX_BYTES) verdict = { tooLarge: true };
    else { const stopped = await stopReason(); if (stopped) verdict = { stopped }; }
    if (Object.keys(verdict).length || ended) break;
    await Promise.race([exit, sleep(Math.max(1, Math.min(tickMs, deadline - Date.now())))]);
  }
  const unkilled = await stopCheck({ group: child.pid, start, known });
  kill(guard.pid, "SIGKILL");
  await Promise.race([exit, sleep(2000)]);
  const left = [...unkilled, ...await strays(marker)];
  return { ...ended, ...verdict, limitMs, output: endOfFile(outFile), left };
}
