// #17851: run one check command, and leave no process of it behind.
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { execFile, spawn } from "node:child_process";

const KEEP_BYTES = 256 * 1024;
const MAX_BYTES = 200 * 1024 * 1024;
const sleep = ms => new Promise(done => setTimeout(done, ms));

function ps(args) {
  return new Promise(done => execFile("ps", args, { timeout: 10_000, maxBuffer: 64 * 1024 * 1024 },
    (error, stdout) => done(error && !stdout ? [] : String(stdout).split("\n"))));
}

async function processTable() {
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

// The check's id is in its environment and in every path it uses, so ps finds most strays by it.
async function byMarker(marker) {
  return (await ps(["axeww", "-o", "pid=,command="])).filter(l => l.includes(marker))
    .map(l => Number(/^\s*(\d+)/.exec(l)?.[1])).filter(pid => pid > 1 && pid !== process.pid);
}

function kill(pid, signal) {
  try { process.kill(pid, signal); return true; } catch { return false; }
}

/// Stop everything that belongs to one check. Returns what would not die.
export async function stopCheck({ marker, group = 0, known = new Map() }) {
  let left = [];
  for (let attempt = 0; attempt < 10; attempt++) {
    const rows = await processTable();
    if (group) for (const r of rows) if (r.pgid === group) known.set(r.pid, r.start);
    follow(known, rows);
    left = [...new Set([...known.keys(), ...await byMarker(marker)])];
    if (!left.length) return [];
    for (const pid of left) kill(pid, attempt ? "SIGKILL" : "SIGTERM");
    await sleep(attempt ? 100 : 500);
  }
  return left;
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
// watches both and stops the check's group. Strays are swept before the next check.
const GUARD = 'while kill -0 "$1" 2>/dev/null; do kill -0 "$2" 2>/dev/null || exit 0; sleep 2; done; kill -9 -- "-$2" 2>/dev/null';

/// Runs the command at low priority in its own group. Output goes to a file, because a stray
/// holding a pipe open would keep the runner waiting.
export async function runCommand({ command, cwd, env, marker, outFile, limitMs, stopReason = async () => "", tickMs = 2000 }) {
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
  const guard = spawn("/bin/sh", ["-c", GUARD, "guard", String(process.pid), String(child.pid)], { detached: true, stdio: "ignore" });
  guard.unref();
  const known = new Map();
  const deadline = Date.now() + limitMs;
  let verdict = {};
  while (!ended) {
    const rows = await processTable();
    const self = rows.find(r => r.pid === child.pid);
    if (self) known.set(self.pid, self.start);
    follow(known, rows);
    if (Date.now() >= deadline) verdict = { timedOut: true };
    else if (sizeOf(outFile) > MAX_BYTES) verdict = { tooLarge: true };
    else { const stopped = await stopReason(); if (stopped) verdict = { stopped }; }
    if (Object.keys(verdict).length || ended) break;
    await Promise.race([exit, sleep(Math.max(1, Math.min(tickMs, deadline - Date.now())))]);
  }
  const left = await stopCheck({ marker, group: child.pid, known });
  kill(guard.pid, "SIGKILL");
  await Promise.race([exit, sleep(2000)]);
  return { ...ended, ...verdict, limitMs, output: endOfFile(outFile), left };
}
