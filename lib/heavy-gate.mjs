import { closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { constants, cpus, homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

const waitArray = new Int32Array(new SharedArrayBuffer(4));
// macOS keeps ps here. By full path, so a caller with a short PATH can still be recognised.
const PS = "/bin/ps";

function busDir(env) {
  return env.TRANTOR_HEAVY_GATE_BUS_DIR || env.AGENT_BUS_DIR || env.RELAY_DATA_DIR || join(homedir(), ".agent-bus");
}

export function slotCount(env = process.env) {
  try {
    const value = JSON.parse(readFileSync(join(busDir(env), "config.json"), "utf8")).heavyGateSlots;
    if (Number.isSafeInteger(value) && value > 0) return value;
  } catch {}
  return Math.max(1, Math.floor(cpus().length / 4));
}

/** #18930: how long a slot holder's whole process tree may stay at zero CPU before a waiter
 *  reclaims the slot. A long-lived MCP server (or a crashed build's survivor) is idle forever;
 *  a real build keeps ticking. Override for drills with TRANTOR_HEAVY_GATE_IDLE_MS. */
function idleTimeoutMs(env) {
  const value = Number(env.TRANTOR_HEAVY_GATE_IDLE_MS);
  return Number.isFinite(value) && value >= 0 ? value : 15 * 60 * 1000;
}

// The agent CLIs by their real process names, from lib/seat-drivers and the RESUMABLE set in
// lib/herdr-integration.mjs. On macOS claude runs as "claude.exe" (/opt/homebrew/lib/node_modules/
// @anthropic-ai/claude-code/bin/claude.exe); kimi and codex may run as "node" or with a version in
// the name. Name the CLIs, never the packages an MCP server might run (#18930).
const AGENT_CLIS = new Set(["claude", "codex", "gemini", "agy", "kimi", "opencode"]);
// A CLI that runs as "node" is named by the package of the script it runs (lib/direct-agent.mjs);
// the command line is matched for a package path, never printed.
const CLI_PACKAGES = new Map([
  ["@anthropic-ai/claude-code", "claude"],
  ["@openai/codex", "codex"],
  ["kimi-code", "kimi"],
  ["gemini-cli", "gemini"],
  ["opencode-ai", "opencode"],
]);
const RUNTIME = /^node(?:js)?[\d.]*$/;
const VERSIONED = /^(.*?)[-_]v?\d+(?:\.\d+)*$/;
const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ash", "ksh", "csh", "tcsh", "nu", "pwsh", "xonsh"]);

/** comm -> agent CLI name, "runtime" (a node process: identify it by its arguments) or "".
 *  Cuts a .exe suffix and a trailing version ("kimi-1.28.0" is kimi). */
export function cliNameOf(comm) {
  let name = basename(String(comm || "")).toLowerCase();
  if (name.endsWith(".exe")) name = name.slice(0, -4);
  if (AGENT_CLIS.has(name)) return name;
  const versioned = VERSIONED.exec(name);
  if (versioned && AGENT_CLIS.has(versioned[1])) return versioned[1];
  return RUNTIME.test(name) ? "runtime" : "";
}

/** Which agent CLI a runtime process runs, from its command line alone; "" when not one.
 *  The line is only ever matched, never printed or copied anywhere. */
export function agentCliFromCommandLine(command) {
  const text = String(command || "");
  for (const [pkg, cli] of CLI_PACKAGES) {
    if (text.includes(`/node_modules/${pkg}/`)) return cli;
  }
  return "";
}

/** Walk one parent chain: an agent CLI itself means this process is its own long-lived tool server
 *  (stdio pipes, CLI as parent); a build goes through the CLI's shell tool and meets a shell first.
 *  "runtime" parents that run a CLI's package count as the CLI. Returns "agent", "shell" or
 *  "unknown" (chain unreadable or inconclusive — the caller falls back to the stdio check). */
export function chainVerdict({ rowOf, argsOf, startAt }) {
  let at = startAt;
  for (let depth = 0; depth < 8 && at > 1; depth += 1) {
    const row = rowOf(at);
    if (!row) return "unknown";
    let raw = basename(String(row.comm || "")).toLowerCase();
    if (raw.endsWith(".exe")) raw = raw.slice(0, -4);
    raw = raw.replace(/^-/, "");
    const shell = VERSIONED.exec(raw);
    if (SHELLS.has(raw) || (shell && SHELLS.has(shell[1]))) return "shell";
    const name = cliNameOf(row.comm);
    if (name && name !== "runtime") return "agent";
    if (name === "runtime" && agentCliFromCommandLine(argsOf(at))) return "agent";
    at = row.ppid;
  }
  return "unknown";
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== "ESRCH";
  }
}

/** One row of /proc/<pid>/stat: pid -> { pid, ppid, comm, cpuTicks, zombie, startTick }. */
function rowFromProcStat(raw, pid) {
  const close = raw.lastIndexOf(")");
  if (close < 0) return null;
  const open = raw.indexOf("(");
  const fields = raw.slice(close + 2).split(" ");
  // After comm): state ppid pgrp session ... utime(14) stime(15) ... starttime(22).
  return {
    pid,
    ppid: Number(fields[1]),
    comm: (open >= 0 ? raw.slice(open + 1, close) : "").toLowerCase(),
    cpuTicks: Number(fields[11]) + Number(fields[12]) || 0,
    zombie: fields[0] === "Z",
    startTick: Number(fields[19]),
  };
}

/** One row of `ps` output with lstart first, as requested from processTable/darwinRow:
 *  "Mon Dec 29 12:34:56 2026  <pid> <ppid> <time> <stat> <comm...>". */
function parseDarwinRow(text) {
  const match = String(text || "").trim().match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*\S)$/);
  if (!match) return null;
  const [, startTick, pid, ppid, time, stat, comm] = match;
  return {
    pid: Number(pid),
    startTick: startTick.trim(),
    ppid: Number(ppid),
    comm: basename(comm).toLowerCase(),
    cpuTicks: Math.round(psTimeMs(time) / 10),
    zombie: stat.includes("Z"),
  };
}

/** macOS ps text -> pid -> row. Exported so a test can feed a captured table. */
export function parseDarwinTable(text) {
  const table = new Map();
  for (const line of String(text || "").split("\n")) {
    const row = parseDarwinRow(line);
    if (row) table.set(row.pid, row);
  }
  return table;
}

/** [[dd-]hh:]mm:ss[.cc], the `time` column of ps, to milliseconds. */
function psTimeMs(text) {
  let days = 0, rest = String(text || "").trim();
  const day = rest.match(/^(\d+)-/);
  if (day) { days = Number(day[1]); rest = rest.slice(day[0].length); }
  const parts = rest.split(":").map(Number);
  const seconds = parts.pop() || 0, minutes = parts.pop() || 0, hours = parts.pop() || 0;
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000;
}

/** One process-table snapshot: pid -> { pid, ppid, comm, cpuTicks, zombie, startTick }.
 *  Linux reads /proc; macOS asks ps for one full table. Returns null when unreadable. */
function processTable() {
  if (process.platform === "linux") {
    try {
      const table = new Map();
      for (const entry of readdirSync("/proc")) {
        if (!/^\d+$/.test(entry)) continue;
        let raw;
        try { raw = readFileSync(join("/proc", entry, "stat"), "utf8"); } catch { continue; }
        const row = rowFromProcStat(raw, Number(entry));
        if (row) table.set(row.pid, row);
      }
      return table;
    } catch { return null; }
  }
  try {
    const result = spawnSync(PS, ["-axo", "lstart=,pid=,ppid=,time=,stat=,comm="], { encoding: "utf8", timeout: 5000, maxBuffer: 16 * 1024 * 1024 });
    if (result.status !== 0 || !result.stdout) return null;
    return parseDarwinTable(result.stdout);
  } catch { return null; }
}

/** One process's own row, read alone (cheap even on a loaded Mac). Linux reads /proc, macOS asks
 *  ps for the single pid. */
function rowOfPid(pid) {
  if (process.platform === "linux") {
    try { return rowFromProcStat(readFileSync(join("/proc", String(pid), "stat"), "utf8"), pid); } catch { return null; }
  }
  try {
    const result = spawnSync(PS, ["-o", "lstart=,pid=,ppid=,time=,stat=,comm=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
    if (result.status !== 0 || !result.stdout) return null;
    for (const line of result.stdout.split("\n")) {
      const row = parseDarwinRow(line);
      if (row && row.pid === pid) return row;
    }
    return null;
  } catch { return null; }
}

/** The command line of one pid, for naming a "node" parent. Read for that pid only, matched
 *  against the CLI package paths, never printed. */
function commandLineOfPid(pid) {
  if (process.platform === "linux") {
    try { return readFileSync(join("/proc", String(pid), "cmdline"), "utf8").replaceAll("\0", " "); } catch { return ""; }
  }
  try {
    const result = spawnSync(PS, ["-o", "command=", "-p", String(pid)], { encoding: "utf8", timeout: 5000 });
    return result.status === 0 ? result.stdout.trim() : "";
  } catch { return ""; }
}

let ownStartTickMemo; // undefined = not read yet; null = this platform gave none
/** This process's own start time, read from its own row once — never a whole-table snapshot. */
function ownStartTick() {
  if (ownStartTickMemo === undefined) {
    const row = rowOfPid(process.pid);
    ownStartTickMemo = row && row.startTick !== undefined ? row.startTick : null;
  }
  return ownStartTickMemo === null ? undefined : ownStartTickMemo;
}

/** #18930: was this process started by an agent CLI itself (a long-lived MCP server), not by a
 *  shell tool of that CLI (a build, which must stay gated)? The chain decides; when it cannot be
 *  read, stdio decides: an MCP server talks over a stdin/stdout pipe pair, a terminal does not. */
export function startedByAgentCli() {
  const verdict = chainVerdict({ rowOf: rowOfPid, argsOf: commandLineOfPid, startAt: process.ppid });
  if (verdict === "agent") return true;
  if (verdict === "shell") return false;
  try {
    return fstatSync(0).isFIFO() && fstatSync(1).isFIFO();
  } catch { return false; }
}

export const TABLE_TTL_MS = 10_000;

function tableTtlMs(env) {
  const value = Number(env.TRANTOR_HEAVY_GATE_TABLE_MS);
  return Number.isFinite(value) && value >= 0 ? value : TABLE_TTL_MS;
}

/** One waiter's window on the process table: a single snapshot serves every look for ttlMs, so a
 *  waiter that looks every 50-250 ms asks ps at most once every 10 s (#18930, a full ps on a Mac
 *  under load 200 is not free). The caller takes a snapshot only while a slot stays held by a
 *  living pid. Exported for the cache test. */
export function tableCache(snapshot, ttlMs = TABLE_TTL_MS, now = Date.now) {
  let cachedAt = -Infinity, cached = null;
  return () => {
    const at = now();
    if (cached && at - cachedAt < ttlMs) return cached;
    cached = snapshot();
    cachedAt = at;
    return cached;
  };
}

/** Total CPU ticks of a process and all its descendants, from one table snapshot. */
function treeCpuTicks(table, pid) {
  const children = new Map();
  for (const [at, row] of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(at);
  }
  let total = 0;
  const queue = [pid];
  const seen = new Set();
  while (queue.length) {
    const at = queue.pop();
    if (seen.has(at)) continue;
    seen.add(at);
    const row = table.get(at);
    if (!row) continue;
    total += row.cpuTicks || 0;
    for (const child of children.get(at) || []) queue.push(child);
  }
  return total;
}

function readSlot(path) {
  try {
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (Number.isSafeInteger(row.pid) && Number.isFinite(row.startedAt)) return row;
  } catch {}
  return null;
}

function writeWait(waitFile, waitStarted, waiting) {
  if (!waitFile || waitStarted === null) return;
  const now = Date.now();
  const temporary = `${waitFile}.tmp`;
  mkdirSync(dirname(waitFile), { recursive: true });
  writeFileSync(temporary, JSON.stringify({
    pid: process.pid,
    waiting,
    updatedAt: now,
    totalMs: now - waitStarted,
  }));
  try { renameSync(temporary, waitFile); } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

function claim(path) {
  let fd;
  try {
    fd = openSync(path, "wx", 0o600);
    const row = { pid: process.pid, startedAt: Date.now() };
    const startTick = ownStartTick();
    if (startTick !== undefined) row.startTick = startTick;
    writeFileSync(fd, JSON.stringify(row));
    closeSync(fd);
    return true;
  } catch (error) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
      try { unlinkSync(path); } catch {}
    }
    if (error?.code !== "EEXIST") throw error;
    return false;
  }
}

/** One look at the slots: the path of the one taken, or how many are in use. `watch` is this
 *  waiter's own per-slot CPU observations for the idle reclaim; the holder never writes them.
 *  `table` is this waiter's cached process-table window — touched only for a slot held by a
 *  living pid, at most once every 10 s. */
function takeSlot(slots, env, watch, table) {
  const lockDir = join(busDir(env), "heavy-gate");
  mkdirSync(lockDir, { recursive: true });
  const idleMs = idleTimeoutMs(env);
  for (let index = 0; index < slots; index += 1) {
    const path = join(lockDir, `slot-${index}.json`);
    // A free slot needs no process table: claim reads its own start time from its own row, once.
    if (claim(path)) return { path };
    const row = readSlot(path);
    if (!row) continue;
    if (!pidAlive(row.pid)) {
      try { unlinkSync(path); } catch {}
      if (claim(path)) return { path };
      continue;
    }
    // From here a slot is held by a living pid: now the process table may be looked at.
    const seen = table();
    if (!seen) continue;
    const holder = seen.get(row.pid);
    if (!holder) continue;
    // The starter is gone but the pid still answers: a zombie, or the pid was reused.
    if (holder.zombie || (row.startTick !== undefined && holder.startTick !== undefined && row.startTick !== holder.startTick)) {
      try { unlinkSync(path); } catch {}
      if (claim(path)) return { path };
      continue;
    }
    // The holder lives but its whole tree has been idle for long (an orphaned MCP server, or a
    // build waiting on a lock past the timeout): the slot comes free. Only the observer's own
    // in-memory clock is touched, never the row.
    const key = `slot-${index}`;
    const cpu = treeCpuTicks(seen, row.pid);
    const observed = watch.get(key);
    if (observed && observed.cpuTicks !== null && cpu <= observed.cpuTicks && Date.now() - observed.since >= idleMs) {
      try { unlinkSync(path); } catch {}
      if (claim(path)) return { path };
      continue;
    }
    if (!observed || cpu > observed.cpuTicks) watch.set(key, { cpuTicks: cpu, since: Date.now() });
  }
  return { inUse: slots };
}

function acquire(slots, env) {
  const waitDir = env.TRANTOR_HEAVY_GATE_WAIT_DIR;
  const waitFile = waitDir ? join(waitDir, `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.json`) : null;
  const watch = new Map();
  const table = tableCache(processTable, tableTtlMs(env));
  let waitStarted = null;
  let lastBeat = 0;
  let delay = 50;

  for (;;) {
    const { path, inUse } = takeSlot(slots, env, watch, table);
    if (path) {
      writeWait(waitFile, waitStarted, false);
      return { path, waitFile };
    }
    if (waitStarted === null) {
      waitStarted = Date.now();
      console.log(`waiting for a heavy-gate slot (${inUse} in use)`);
    }
    const now = Date.now();
    if (now - lastBeat >= 1000) {
      writeWait(waitFile, waitStarted, true);
      lastBeat = now;
    }
    Atomics.wait(waitArray, 0, 0, delay);
    delay = Math.min(1000, Math.ceil(delay * 1.5));
  }
}

/** The environment of a command that runs under a held slot, so a gate inside it does not wait for itself. */
export function heldSlotEnv(env) {
  return { ...env, TRANTOR_HEAVY_GATE_BUS_DIR: busDir(env), TRANTOR_HEAVY_GATE_HELD: "1" };
}

const GIVEN_AWAY = "heavy-gate: this slot was given away while the command ran (its process tree idled past the timeout); another heavy command may have overlapped";

/** A slot for a caller that has to keep listening while it waits. Gives the function that frees it, or null
 *  when signal ended the wait. */
export async function holdHeavySlot({ env = process.env, signal, onWait = () => {} } = {}) {
  if (env.TRANTOR_HEAVY_GATE_HELD === "1") return () => {};
  const watch = new Map();
  const table = tableCache(processTable, tableTtlMs(env));
  for (let told = false; !signal?.aborted; told = true) {
    const { path, inUse } = takeSlot(slotCount(env), env, watch, table);
    if (path) return () => { if (!freeSlot(path, process.pid)) console.error(GIVEN_AWAY); };
    if (!told) onWait(inUse);
    await new Promise(done => setTimeout(done, 250));
  }
  return null;
}

/** Free a slot only while it is still ours: a slot reclaimed from an idle holder must survive
 *  that holder eventually unwinding. False means the slot is gone — a waiter took it back — so
 *  the caller says so in its own output. */
function freeSlot(path, pid) {
  try {
    const row = JSON.parse(readFileSync(path, "utf8"));
    if (row?.pid !== pid) return false;
  } catch { return false; }
  try { unlinkSync(path); } catch {}
  return true;
}

export function runHeavyGate(args, env = process.env) {
  const command = args[0] === "--" ? args.slice(1) : args;
  if (!command.length) {
    console.error("usage: heavy-gate.mjs -- <command> [args ...]");
    return 2;
  }

  let slot = null;
  if (env.TRANTOR_HEAVY_GATE_HELD !== "1") slot = acquire(slotCount(env), env);
  const childEnv = heldSlotEnv(env);
  try {
    const result = spawnSync(command[0], command.slice(1), { env: childEnv, stdio: "inherit" });
    if (result.error) {
      console.error(`heavy-gate: ${result.error.message}`);
      return 127;
    }
    if (result.signal) return 128 + (constants.signals[result.signal] || 0);
    return result.status ?? 1;
  } finally {
    if (slot && !freeSlot(slot.path, process.pid)) console.error(GIVEN_AWAY);
  }
}
