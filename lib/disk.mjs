import { checkGit, diskSettings, protectParentRepo, scanOwned, verifyOwned } from "./disk-owned.mjs";
import { readSimRegistry, SIM_IDLE_DEFAULT_DAYS } from "./disk-sims.mjs";
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import { join, resolve, sep, basename, dirname, relative } from "node:path";
import { homedir, userInfo } from "node:os";
import { seatProcesses } from "../bin/crew/processes.mjs";
import { resolveHubInfo } from "./project.mjs";
import { cardStatesFromHub, diskSignerNames } from "./disk-hub.mjs";
import { signedHeaders } from "./signed-fetch.mjs";
import { load } from "./identity.mjs";
import { programArgumentsXml, serviceLauncherPath } from "./launchd.mjs";
import { stableNodeExec } from "./launch-node.mjs";
import { linuxProcessPaths } from "./disk-processes.mjs";
import { z } from "zod";
import { asFunction, asString } from "./decode.mjs";

export const DAY = 24 * 60 * 60 * 1000;
export const BUILD_DIRS = [".next", "target", "desktop/src-tauri/target"];
export const SESSION_IDLE_MAX = 14 * DAY;
// #11486: per-contract scratch under each seat worktree (gate trees, .next proofs) —
// the 10-10 incident was 27 GB of it. Top-level entries untouched this long are safe tier.
export const SCRATCH_DIRS = [".agent-bus-out", ".scratch"];
export const SCRATCH_IDLE_MAX = 2 * DAY;
// Seat age is informational. Only regenerable outputs may enter a cleanup plan.
export const WORKTREE_IDLE_MAX = 7 * DAY;
export const BUILD_OUTPUT_IDLE_MAX = 2 * DAY;
export const BUILD_OUTPUT_NAMES = ["DerivedData", "target"];
export const BUILD_OUTPUT_SUFFIX = ".xcresult";
// #12268: regenerable output pruned from every NON-live seat worktree, plus the drill dir.
export const JUNK_DIRS = ["node_modules", ".next", "target", "dist", "build", ".turbo", "DerivedData"];
export const DRILL_DIR = ".agent-bus-out";
export const LOW_SPACE_BYTES = 100 * 1024 ** 3;
export const ALARM_SPACE_BYTES = 50 * 1024 ** 3;
const ON_DISK_TYPES = ["build-dir", "scratch-entry", "build-output", "build-junk", "drill-output", "shared-cache", "external-scratch", "cargo-target", "declared-build", "scratch-worktree", "run-results"];

const GB = 1024 ** 3;
const KB = 1024;

export function fmtBytes(n) {
  if (!Number.isFinite(n)) return "?";
  if (n >= GB) return `${(n / GB).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  if (n >= KB) return `${Math.round(n / KB)} KB`;
  return `${n} B`;
}

// The one gate every delete-on-disk must pass. resolve() first: a `..` or a symlink
// spell in the path must not smuggle it outside $HOME past a string prefix check.
export function assertUnderHome(path, home) {
  const child = resolve(String(path));
  const root = resolve(String(home));
  if (child === root || child.startsWith(root.endsWith(sep) ? root : root + sep)) return child;
  throw new Error(`refused: ${child} is not under ${root}`);
}

function isUnder(path, parent) {
  const child = resolve(String(path));
  const root = resolve(String(parent));
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

// #12268: one lsof call lists every process cwd; memoized so 200 seats cost one call.
export function liveCwds(exec) {
  const r = exec("lsof", ["-d", "cwd", "-Fn"]);
  if (!r.stdout) throw new Error("lsof returned no cwd list");
  return r.stdout.split("\n").filter((l) => l.startsWith("n")).map((l) => l.slice(1));
}

function memoCwds(exec) {
  let cache = null;
  const run = exec || ((file, args) => {
    const r = spawnSync(file, args, { encoding: "utf8", maxBuffer: 64 * 1024 ** 2 });
    return { stdout: r.stdout || "", status: r.status ?? 1 };
  });
  return (refresh = false) => {
    if (refresh) cache = null;
    return (cache ||= !exec && process.platform === "linux" ? linuxProcessPaths() : liveCwds(run));
  };
}

// Default dependency kit — every call site takes `d` so tests inject a temp HOME,
// a canned exec and a recording remove, and no real simctl/opencode/docker ever runs.
function defaults(d = {}) {
  return {
    fs: d.fs || nodeFs,
    exec: d.exec || ((file, args) => {
      const r = spawnSync(file, args, { encoding: "utf8", maxBuffer: 16 * 1024 ** 2, timeout: 15000 });
      return { stdout: r.stdout || "", stderr: r.stderr || "", status: r.status ?? 1 };
    }),
    remove: d.remove || null,
    home: d.home || homedir(),
    now: d.now || Date.now(),
    worktreesRoot: d.worktreesRoot || null,
    cwds: d.cwds || memoCwds(d.exec),
    isPidAlive: d.isPidAlive,
    cardStatus: d.cardStatus,
    cardStates: d.cardStates ?? null,
    hubUrl: d.hubUrl ?? null,
    signers: d.signers ?? null,
    log: d.log || console.log,
    entryBudget: d.entryBudget || 400_000,
    scratchRoots: d.scratchRoots, tempRoot: d.tempRoot, scope: d.scope,
  };
}

// The seat worktrees root: injected in tests, else the real one under HOME. Every delete
// below this line re-checks its path is under this root before touching anything.
export function worktreesRootFor(d) {
  return d.worktreesRoot || join(d.home || homedir(), ".agent-bus", "worktrees");
}

export function cacheRootFor(d) {
  return join(d.home || homedir(), ".agent-bus", "cache");
}

export function hasActiveHeavyGate({ fs = nodeFs, home = homedir(), isPidAlive = (pid) => {
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code !== "ESRCH"; }
} } = {}) {
  const lockDir = join(home, ".agent-bus", "heavy-gate");
  let entries;
  try { entries = fs.readdirSync(lockDir, { withFileTypes: true }); } catch { return false; }
  return entries.some((entry) => {
    if (!entry.isFile() || !/^slot-\d+\.json$/.test(entry.name)) return false;
    try {
      const row = JSON.parse(fs.readFileSync(join(lockDir, entry.name), "utf8"));
      return Number.isSafeInteger(row.pid) && isPidAlive(row.pid);
    } catch { return false; }
  });
}

// Shared cache output uses the same two-day idle window as per-seat build output. A gate
// can compile from any project's cache, so an active slot protects every shared cache.
export function scanSharedBuildCache(d) {
  const dep = defaults(d);
  const { fs, home, now } = dep;
  if (hasActiveHeavyGate({ fs, home, isPidAlive: d.isPidAlive }))
    return { plan: [], kept: [{ path: cacheRootFor(d), reason: "KEPT: a heavy-gate slot is active" }] };
  const root = cacheRootFor(d), plan = [], kept = [], folders = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { plan, kept }; }
  for (const project of projects) {
    const projectDir = join(root, project.name);
    for (const name of ["cargo-target", "DerivedData"]) {
      const path = join(projectDir, name);
      let stat;
      try { stat = fs.statSync(path); } catch { continue; }
      if (!stat.isDirectory()) continue;
      const size = dirSize(fs, path, d);
      if (size.partial) { kept.push({ path, reason: "KEPT: size walk exceeded entry budget" }); continue; }
      folders.push({ path, owner: project.name, bytes: size.bytes });
      if (size.maxMtime > now - BUILD_OUTPUT_IDLE_MAX) {
        kept.push({ path, reason: `KEPT: cache was touched within ${BUILD_OUTPUT_IDLE_MAX / DAY} days` });
        continue;
      }
      plan.push({ type: "shared-cache", path, project: project.name, bytes: size.bytes });
    }
  }
  plan.sort((a, b) => b.bytes - a.bytes);
  return { plan, kept, folders };
}

// Recursive size walk. Skips symlinks entirely — a worktree symlink must not make
// us measure (or later rm) outside its root. Budget caps pathological trees. Dirs are
// statted too: a rename into an old tree updates the DIR mtime, not the file's, and
// maxMtime is the "whole tree untouched since" signal the scratch rules plan on.
export function dirSize(fs, path, { entryBudget = 400_000, allowRootGit = false } = {}) {
  let bytes = 0, files = 0, partial = false, seen = 0, maxMtime = 0;
  let nestedRepo = false;
  const stack = [String(path)];
  while (stack.length) {
    if (seen++ > entryBudget) { partial = true; break; }
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { partial = true; continue; }
    try { maxMtime = Math.max(maxMtime, Number(fs.statSync(dir).mtimeMs) || 0); } catch { partial = true; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.name === ".git" && (dir !== path || !allowRootGit)) nestedRepo = true;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { stack.push(p); continue; }
      // A compiler cache claims 25 GB and holds 16 KB: count what is on the disk, not what the file says.
      try { const st = fs.statSync(p); bytes += Number.isFinite(st.blocks) ? Math.min(st.size, st.blocks * 512) : st.size; files++; maxMtime = Math.max(maxMtime, Number(st.mtimeMs) || 0); } catch { partial = true; }
    }
  }
  return { bytes, files, partial, maxMtime, nestedRepo };
}

export function freeSpace(fs, path = "/") {
  try {
    const s = fs.statfsSync(path);
    return { free: Number(s.bavail ?? s.bfree) * Number(s.bsize), total: Number(s.blocks) * Number(s.bsize) };
  } catch { return { free: 0, total: 0 }; }
}

// #18948: under 5% free, heavy starters refuse and say why. Returns "" when there is room (or
// the size of the filesystem could not be measured — a refusal on a broken probe would lock
// every machine out).
export const MIN_START_FREE_PCT = 5;
export function diskFreeInfo({ fs = nodeFs, home = homedir() } = {}) {
  const { free, total } = freeSpace(fs, home || "/");
  return { freeBytes: free, totalBytes: total, freePct: total > 0 ? 100 * free / total : 100 };
}
export function diskFullRefusal(dep = {}) {
  const { freeBytes, totalBytes, freePct } = diskFreeInfo(dep);
  if (totalBytes <= 0 || freePct >= MIN_START_FREE_PCT) return "";
  return `disk nearly full: ${freePct.toFixed(1)}% free (${fmtBytes(freeBytes)} of ${fmtBytes(totalBytes)}); under ${MIN_START_FREE_PCT}% free, trantor refuses to start`;
}

// One `ps` snapshot answers "is anything alive that uses this path" for every check
// below: crew-runner workdirs, opencode run -c, portless/next dev servers all carry
// the worktree path on their command line. Fails open as [] only when ps is unusable.
export function liveCommandLines(exec) {
  const r = exec("ps", ["-axo", "command="]);
  if (r.status !== 0 && !r.stdout) return [];
  return r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
}

function gitOut(exec, args) {
  const r = exec("git", args);
  return r.status === 0 ? String(r.stdout || "") : "";
}

// A build dir that git tracks is source-adjacent state, not disposable output —
// deleting it would fight the checkout. Checked per candidate, never assumed.
export function gitTracked(exec, worktree, rel) {
  return gitOut(exec, ["-C", worktree, "ls-files", "--", rel]).trim().length > 0;
}

// #12268: a crew row never protects a worktree (dead seats keep theirs forever); live means a
// process stands in it or its runner is running.
function seatRetentionReason(d, project, seat, worktree) {
  const bus = join(d.home, ".agent-bus");
  try {
    // #18980: hand the scan's home to checkoutFor — with an empty env it reads the machine's
    // real home and matches runners against checkouts this scan cannot see.
    const ctx = { seatDir: join(bus, "seats"), env: { HOME: d.home } };
    if ((d.cwds ||= memoCwds(d.exec))().some((c) => isUnder(c, worktree))) return `KEPT: ${seat}:${project} has a live process in its worktree`;
    const trees = gitOut(d.exec, ["-C", worktree, "worktree", "list", "--porcelain"]);
    ctx.dir = trees.match(/^worktree (.+)$/m)?.[1] || worktree;
    if (seatProcesses(ctx, project, seat, d.exec).length) return `KEPT: ${seat}:${project} has live crew processes`;
    return "";
  } catch (error) {
    return `KEPT: cannot establish crew liveness for ${seat}:${project}: ${error.message}`;
  }
}

export function scanSeatWorktrees(d) {
  const { fs, exec, home, now } = d;
  const root = worktreesRootFor(d);
  const seats = [], plan = [], kept = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { root, seats, plan, kept }; }
  for (const proj of projects) {
    let seatDirs;
    try { seatDirs = fs.readdirSync(join(root, proj.name), { withFileTypes: true }).filter((e) => e.isDirectory()); }
    catch { continue; }
    for (const seat of seatDirs) {
      const wt = join(root, proj.name, seat.name);
      const liveReason = seatRetentionReason(d, proj.name, seat.name, wt);
      const isLive = Boolean(liveReason);
      const size = dirSize(fs, wt, d);
      seats.push({ project: proj.name, seat: seat.name, path: wt, bytes: size.bytes, partial: size.partial, live: isLive });
      for (const rel of BUILD_DIRS) {
        const p = join(wt, ...rel.split("/"));
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (!st.isDirectory()) continue;
        if (isLive) { kept.push({ path: p, reason: liveReason }); continue; }
        if (gitTracked(exec, wt, rel)) { kept.push({ path: p, reason: `KEPT: ${rel} is git-tracked in ${proj.name}/${seat.name}` }); continue; }
        const stat = dirSize(fs, p, d);
        if (stat.maxMtime > now - SCRATCH_IDLE_MAX) { kept.push({ path: p, reason: `KEPT: ${rel} was touched within ${SCRATCH_IDLE_MAX / DAY} days` }); continue; }
        plan.push({ type: "build-dir", path: p, worktree: wt, project: proj.name, seat: seat.name, bytes: stat.bytes });
      }
      // #11486: per-contract scratch — each TOP-LEVEL entry of .agent-bus-out/.scratch
      // whose whole tree is stale, in a seat with no live turn. The scratch dirs
      // themselves stay; only entries inside them are deletable.
      for (const scratch of SCRATCH_DIRS) {
        const dir = join(wt, scratch);
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
        catch { continue; }
        for (const e of entries) {
          const p = join(dir, e.name);
          let stat;
          try {
            stat = e.isDirectory() ? dirSize(fs, p, d) : { bytes: fs.statSync(p).size, maxMtime: Number(fs.statSync(p).mtimeMs) || 0 };
          } catch { continue; }
          if (isLive) { kept.push({ path: p, reason: liveReason }); continue; }
          if (stat.maxMtime > now - SCRATCH_IDLE_MAX) { kept.push({ path: p, reason: `KEPT: ${scratch}/${e.name} was touched within ${SCRATCH_IDLE_MAX / DAY} days` }); continue; }
          plan.push({ type: "scratch-entry", path: p, worktree: wt, project: proj.name, seat: seat.name, bytes: stat.bytes });
        }
      }
    }
  }
  seats.sort((a, b) => b.bytes - a.bytes);
  plan.sort((a, b) => b.bytes - a.bytes);
  return { root, seats, plan, kept };
}

// Retain the inventory for reporting. Seat removal belongs to explicit lifecycle commands.
export function scanStaleWorktrees(d) {
  const { fs, exec, home, now } = d;
  const root = worktreesRootFor(d);
  const stale = [], kept = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { root, plan: [], stale, kept }; }
  for (const proj of projects) {
    let seatDirs;
    try { seatDirs = fs.readdirSync(join(root, proj.name), { withFileTypes: true }).filter((e) => e.isDirectory()); }
    catch { continue; }
    for (const seat of seatDirs) {
      const wt = join(root, proj.name, seat.name);
      const reason = seatRetentionReason(d, proj.name, seat.name, wt);
      if (reason) {
        kept.push({ path: wt, reason });
        continue;
      }
      const status = exec("git", ["-C", wt, "status", "--porcelain"]);
      if (status.status !== 0) {
        kept.push({ path: wt, reason: `KEPT: ${proj.name}/${seat.name} could not determine git status` });
        continue;
      }
      if (String(status.stdout || "").trim()) {
        // Every output is also checked against this status before removal.
        kept.push({ path: wt, reason: `KEPT: ${proj.name}/${seat.name} has uncommitted changes` });
        continue;
      }
      const size = dirSize(fs, wt, d);
      if (size.partial || size.maxMtime > now - WORKTREE_IDLE_MAX) {
        kept.push({ path: wt, reason: `KEPT: ${proj.name}/${seat.name} was touched within ${WORKTREE_IDLE_MAX / DAY} days` });
        continue;
      }
      stale.push({ path: wt, project: proj.name, seat: seat.name, bytes: size.bytes });
    }
  }
  stale.sort((a, b) => b.bytes - a.bytes);
  return { root, plan: [], stale, kept };
}

// #18948 round 2: xcodebuild holds FILES open, not just a cwd. A live seat's build output is
// checked with lsof +D — at scan and again right before removal. lsof that cannot be read keeps
// the item: a delete on a guess is what this janitor refuses to do. (status 1 with no stderr is
// lsof's "no open files"; anything else unreadable fails closed.)
export function openFilesIn(d, path) {
  const r = d.exec("lsof", ["-t", "+D", String(path)]);
  if (r.status === 0) return String(r.stdout || "").trim().length > 0;
  if (r.status === 1 && !r.stderr) return false;
  throw new Error(`lsof cannot read open files in ${path}`);
}

// #12269: build output parked INSIDE a seat's scratch dirs — DerivedData, target/, *.xcresult —
// idle past the build-output window is deletable even when it is not a top-level scratch entry.
// First match wins per subtree; git-tracked paths stay. #18948: a LIVE seat surrenders only this,
// with no process inside it; everything else in a live seat stays whole.
export function scanNestedBuildOutput(d) {
  const { fs, exec, home, now } = d;
  const root = worktreesRootFor(d);
  const plan = [], kept = [];
  const isOutputDir = (name) => BUILD_OUTPUT_NAMES.includes(name) || name.endsWith(BUILD_OUTPUT_SUFFIX) || name.endsWith("DerivedData") || name.endsWith("-target");
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { plan, kept }; }
  for (const proj of projects) {
    let seatDirs;
    try { seatDirs = fs.readdirSync(join(root, proj.name), { withFileTypes: true }).filter((e) => e.isDirectory()); }
    catch { continue; }
    for (const seat of seatDirs) {
      const wt = join(root, proj.name, seat.name);
      const liveReason = seatRetentionReason(d, proj.name, seat.name, wt);
      // A live seat surrenders only .agent-bus-out build output; .scratch and all other dirs stay.
      const scratchDirs = liveReason ? [DRILL_DIR] : SCRATCH_DIRS;
      for (const scratch of scratchDirs) {
        const dir = join(wt, scratch);
        const stack = [];
        try {
          for (const top of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!top.isDirectory()) continue;
            let entries;
            try { entries = fs.readdirSync(join(dir, top.name), { withFileTypes: true }); } catch { continue; }
            for (const e of entries) if (e.isDirectory()) stack.push(join(dir, top.name, e.name));
          }
        } catch { continue; }
        let seen = 0;
        while (stack.length) {
          if (seen++ > d.entryBudget) break;
          const p = stack.pop();
          if (!isOutputDir(basename(p))) {
            let entries;
            try { entries = fs.readdirSync(p, { withFileTypes: true }); } catch { continue; }
            for (const e of entries) if (e.isDirectory()) stack.push(join(p, e.name));
            continue;
          }
          let st;
          try { st = fs.statSync(p); } catch { continue; }
          if (!st.isDirectory()) continue;
          const rel = relative(wt, p);
          if (gitTracked(exec, wt, rel)) { kept.push({ path: p, reason: `KEPT: ${rel} is git-tracked in ${proj.name}/${seat.name}` }); continue; }
          const stat = dirSize(fs, p, d);
          if (stat.maxMtime > now - BUILD_OUTPUT_IDLE_MAX) {
            kept.push({ path: p, reason: `KEPT: ${rel} was touched within ${BUILD_OUTPUT_IDLE_MAX / DAY} days` });
            continue;
          }
          if (liveReason) {
            let open;
            try { open = openFilesIn(d, p); }
            catch (error) { kept.push({ path: p, reason: `KEPT: ${liveReason} and ${error.message}` }); continue; }
            if (open) { kept.push({ path: p, reason: `KEPT: ${liveReason} and a process holds ${rel} open` }); continue; }
          }
          plan.push({ type: "build-output", path: p, worktree: wt, project: proj.name, seat: seat.name, bytes: stat.bytes });
        }
      }
    }
  }
  plan.sort((a, b) => b.bytes - a.bytes);
  return { plan, kept };
}

// Source directories named build or dist are never disposable.
function findJunkDirs(d, wt) {
  const found = [], stack = [[wt, []]];
  let seen = 0;
  while (stack.length) {
    if (seen++ > d.entryBudget) break;
    const [dir, parts] = stack.pop();
    if (parts.length && d.fs.existsSync(join(dir, ".git"))) continue;
    let entries;
    try { entries = d.fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.name === ".git" || e.name === DRILL_DIR) continue;
      const source = (e.name === "build" || e.name === "dist") && parts.some((x) => x === "src" || x === "flutter");
      if ((JUNK_DIRS.includes(e.name) || e.name.endsWith("DerivedData") || e.name.endsWith("-target") || e.name.endsWith(BUILD_OUTPUT_SUFFIX)) && !source) { found.push(join(dir, e.name)); continue; }
      stack.push([join(dir, e.name), [...parts, e.name]]);
    }
  }
  return found;
}

export function scanDeadWorktreeOutput(d) {
  const { fs, exec } = d;
  const root = worktreesRootFor(d);
  const plan = [], kept = [];
  let projects;
  try { projects = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { plan, kept }; }
  for (const proj of projects) {
    let seatDirs;
    try { seatDirs = fs.readdirSync(join(root, proj.name), { withFileTypes: true }).filter((e) => e.isDirectory()); }
    catch { continue; }
    for (const seat of seatDirs) {
      const wt = join(root, proj.name, seat.name);
      if (seatRetentionReason(d, proj.name, seat.name, wt)) continue;
      const drill = join(wt, DRILL_DIR);
      const targets = findJunkDirs(d, wt).map((p) => ({ p, type: "build-junk" }));
      try { if (fs.lstatSync(drill).isDirectory() && dirSize(fs, drill, d).maxMtime <= d.now - SCRATCH_IDLE_MAX) targets.push({ p: drill, type: "drill-output" }); } catch {}
      for (const { p, type } of targets) {
        const rel = relative(wt, p);
        if (gitTracked(exec, wt, rel)) { kept.push({ path: p, reason: `KEPT: ${rel} is git-tracked in ${proj.name}/${seat.name}` }); continue; }
        plan.push({ type, path: p, worktree: wt, project: proj.name, seat: seat.name, bytes: dirSize(fs, p, d).bytes });
      }
    }
  }
  plan.sort((a, b) => b.bytes - a.bytes);
  return { plan, kept };
}

// Extra roots are exact scratch directories, never arbitrary directories to delete.
export function scratchRootsFor(d) {
  if (d.scratchRoots) return d.scratchRoots.map(resolvePath => resolve(resolvePath));
  let roots = [];
  try {
    const schema = z.object({ diskScratchRoots: z.array(z.string().startsWith("/")).default([]) });
    roots = schema.parse(JSON.parse(d.fs.readFileSync(join(d.home, ".agent-bus", "config.json"), "utf8"))).diskScratchRoots;
  } catch {}
  if (process.platform === "linux" && d.home === userInfo().homedir) {
    const stack = [["/tmp/opencode", 0]];
    while (stack.length) {
      const [dir, depth] = stack.pop();
      let entries;
      try { entries = d.fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const path = join(dir, entry.name);
        if (entry.name === ".agent-bus-out") roots.push(path);
        else if (depth < 2 && !["node_modules", ".git"].includes(entry.name)) stack.push([path, depth + 1]);
      }
    }
  }
  return [...new Set(roots.map(p => resolve(p)))].filter(p => basename(p) === ".agent-bus-out");
}

function assertRealPath(fs, path) {
  if (fs.realpathSync(path) !== resolve(path)) throw new Error(`refused: symlink in ${path}`);
}

function scratchRetentionReason(d, root, path) {
  try {
    if (basename(root) !== ".agent-bus-out" || dirname(path) !== root) throw new Error("not a direct scratch entry");
    assertRealPath(d.fs, root);
    assertRealPath(d.fs, path);
    if (d.cwds().some(p => isUnder(p, path) || p === dirname(root))) return "KEPT: scratch has a live process";
    const stat = d.fs.lstatSync(path);
    const size = stat.isDirectory() ? dirSize(d.fs, path, d) : { maxMtime: stat.mtimeMs, partial: false };
    if (size.partial) return "KEPT: scratch walk incomplete";
    if (size.maxMtime > d.now - SCRATCH_IDLE_MAX) return "KEPT: scratch touched within 2 days";
    return "";
  } catch (error) { return `KEPT: cannot establish scratch safety: ${error.message}`; }
}

export function scanExternalScratch(d) {
  const dep = defaults(d), plan = [], kept = [];
  for (const root of scratchRootsFor(dep)) {
    if (isUnder(root, worktreesRootFor(dep))) continue;
    let entries;
    try { assertRealPath(dep.fs, root); entries = dep.fs.readdirSync(root, { withFileTypes: true }); }
    catch (error) { kept.push({ path: root, reason: `KEPT: ${error.message}` }); continue; }
    for (const entry of entries) {
      const path = join(root, entry.name);
      const reason = scratchRetentionReason(dep, root, path);
      if (reason) { kept.push({ path, reason }); continue; }
      const bytes = entry.isDirectory() ? dirSize(dep.fs, path, dep).bytes : dep.fs.statSync(path).size;
      plan.push({ type: "external-scratch", root, path, bytes });
    }
  }
  return { plan, kept };
}

// #18948: trantor run results under ~/.agent-bus/runs — a synced checkout per key with a
// .trantor-run.json marker ({ trantorRun, project, usedAt }). Results idle past 3 days go,
// except the newest folder of each project; a folder a process still sits in stays.
export const RUN_RESULTS_IDLE_MAX = 3 * DAY;

export function runsRootFor(d) {
  return join(d.home || homedir(), ".agent-bus", "runs");
}

export function scanRunResults(d) {
  const { fs, now } = d;
  const root = runsRootFor(d);
  const plan = [], kept = [];
  let entries;
  try { entries = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); }
  catch { return { root, plan, kept }; }
  const rows = [];
  for (const e of entries) {
    const dir = join(root, e.name);
    let marker = null;
    try { marker = JSON.parse(fs.readFileSync(join(dir, ".trantor-run.json"), "utf8")); } catch {}
    const projectRaw = asString(marker?.project) || "";
    const project = /^[\w-][\w.-]*$/.test(projectRaw) ? projectRaw : "";
    const when = Number(marker?.usedAt) || 0;
    rows.push({ dir, project, when });
  }
  const newest = new Map();
  for (const row of rows) {
    const key = row.project || "(unmarked)";
    if (row.when > 0 && (!newest.has(key) || row.when > newest.get(key).when)) newest.set(key, row);
  }
  for (const row of rows) {
    if (row.when <= 0) { kept.push({ path: row.dir, reason: "KEPT: run folder has no .trantor-run.json marker" }); continue; }
    if (now - row.when <= RUN_RESULTS_IDLE_MAX) {
      kept.push({ path: row.dir, reason: `KEPT: run results used within ${RUN_RESULTS_IDLE_MAX / DAY} days` });
      continue;
    }
    if (newest.get(row.project || "(unmarked)") === row) {
      kept.push({ path: row.dir, reason: `KEPT: newest run results${row.project ? " for " + row.project : ""}` });
      continue;
    }
    if (d.cwds().some((c) => isUnder(c, row.dir))) {
      kept.push({ path: row.dir, reason: "KEPT: a live process sits in the run folder" });
      continue;
    }
    plan.push({ type: "run-results", owner: row.project || "trantor", path: row.dir, project: row.project, bytes: dirSize(fs, row.dir, d).bytes });
  }
  plan.sort((a, b) => b.bytes - a.bytes);
  return { root, plan, kept };
}

export function scanOpencodeSessions(d) {
  const { exec, now } = d;
  const live = liveCommandLines(exec);
  const rows = [], plan = [], kept = [];
  const r = exec("opencode", ["session", "list", "--format", "json"]);
  let list = [];
  if (r.status === 0 && String(r.stdout).includes("[")) {
    try { list = JSON.parse(String(r.stdout).slice(String(r.stdout).indexOf("["))); } catch { list = []; }
  }
  if (!Array.isArray(list)) list = [];
  for (const s of list) {
    const idleMs = now - Number(s.updated || 0);
    const row = { id: s.id, title: s.title, directory: s.directory, idleDays: Math.max(0, Math.round(idleMs / DAY)) };
    rows.push(row);
    if (idleMs <= SESSION_IDLE_MAX) continue;
    if (s.directory && live.some((l) => l.includes(String(s.directory)))) {
      kept.push({ path: s.directory, reason: `KEPT: session ${s.id} sits in a live process directory` });
      continue;
    }
    const seat = s.directory && isUnder(s.directory, worktreesRootFor(d)) && relative(worktreesRootFor(d), s.directory).split(sep);
    if (!seat || seat.length < 2 || !s.updated || !/^ses_[\w-]+$/.test(s.id)) continue;
    plan.push({ project: seat[0], seat: seat[1], type: "opencode-session", id: String(s.id), directory: s.directory || "", cmd: ["opencode", "session", "delete", String(s.id)] });
  }
  return { rows, plan, kept, listed: r.status === 0 };
}

// #18948: simulators are cleaned by record, and only by record. A recorded agent-made device is
// planned after the idle window once its card is done — the hub re-confirms, the registry's mark
// can be stale — or its seat is gone. Use is the newest of the record, simctl's lastBootedAt and
// the device folder; nothing readable means keep. A device a person made or uses is only reported.

// #18948 round 3: cards stall in testing for weeks. A card in one of these states only licenses
// deletion once the device itself sat unused this long; todo and doing never license it.
export const STALE_CARD_IDLE_MAX = 7 * DAY;
export const STALE_CARD_STATES = new Set(["testing", "blocked", "failed"]);

export function scanSimulators(d) {
  const { fs, exec, home } = d;
  const now = d.now || Date.now();
  const r = exec("xcrun", ["simctl", "list", "devices", "--json"]);
  const available = r.status === 0;
  let devices = [];
  try { devices = Object.values(JSON.parse(r.stdout).devices).flat(); } catch {}
  const broken = devices.filter(device => device?.isAvailable === false && device.state === "Shutdown");
  const devicesDir = join(home, "Library", "Developer", "CoreSimulator", "Devices");
  const settings = diskSettings(d);
  const policy = settings.diskProjects;
  const enabled = settings.diskCleanSimulators !== false;
  const idleDays = Number(settings.diskSimulatorIdleDays) || SIM_IDLE_DEFAULT_DAYS;
  const registry = readSimRegistry(fs, home);
  const plan = [], reported = [], kept = [];
  const ownerLabel = record => record.seat && record.project ? `${record.seat}:${record.project}` : record.project || "unknown";
  // Round 3: the seat verdict is three-valued. A live process in the worktree or a live crew
  // runner keeps the device; a removed worktree is judged by the runner check alone, because no
  // process can sit in a folder that is gone; and a session with neither worktree nor seats
  // record is not a seat at all, and only the card may speak for it.
  const seatVerdict = record => {
    const session = String(record.seat || "");
    if (!session) return { notSeat: true };
    // RELAY_SESSION is "seat:project"; older rows may hold the bare seat name.
    const [seat, sessProject] = session.includes(":") ? session.split(":") : [session, record.project];
    const project = sessProject || record.project;
    if (!seat || !project) return { notSeat: true };
    const worktree = join(worktreesRootFor(d), project, seat);
    let folderThere = true;
    try { folderThere = d.fs.existsSync(worktree); } catch { /* unreadable: fail closed below */ }
    if (folderThere) {
      let cwdList;
      try { cwdList = (d.cwds ||= memoCwds(d.exec))(); }
      catch (error) { return { kept: `KEPT: cannot read process cwd list for ${seat}:${project}: ${error.message}` }; }
      if (cwdList.some(c => isUnder(c, worktree))) return { kept: `KEPT: ${seat}:${project} has a live process in its worktree` };
    }
    // Runner liveness reads the seats record, so it survives a removed worktree folder; a folder
    // removed with the runner still alive is kept by the process match above.
    try {
      const ctx = { seatDir: join(d.home, ".agent-bus", "seats"), env: { HOME: d.home } };
      const trees = gitOut(d.exec, ["-C", worktree, "worktree", "list", "--porcelain"]);
      ctx.dir = trees.match(/^worktree (.+)$/m)?.[1] || worktree;
      if (seatProcesses(ctx, project, seat, d.exec).length) return { kept: `KEPT: ${seat}:${project} has live crew processes` };
    } catch (error) {
      return { kept: `KEPT: cannot establish crew liveness for ${seat}:${project}: ${error.message}` };
    }
    if (folderThere) return { gone: true };
    try {
      if (d.fs.existsSync(join(d.home, ".agent-bus", "seats", `${project}-${seat}.runner.json`))) return { gone: true };
    } catch { /* an unreadable seats dir proves nothing */ }
    return { notSeat: true };
  };
  const cardStateNow = record => {
    if (asFunction(d.cardStatus)) return d.cardStatus(record.project || "", Number(record.card));
    // The scan asked the hub once for every candidate card; a card missing from that answer was
    // asked and stayed silent, which is "keep" — never a second, per-device guess at the network.
    if (d.cardStates) return d.cardStates.has(`${record.project}:${Number(record.card)}`) ? d.cardStates.get(`${record.project}:${Number(record.card)}`) : null;
    return cardStatusFromHub(d, record.project, record.card);
  };
  for (const device of devices) {
    const udid = device.udid;
    if (!udid) continue;
    const dir = join(devicesDir, udid);
    if (!fs.existsSync(dir)) continue;
    const record = registry[udid];
    const size = dirSize(fs, dir, d);
    if (!record) {
      // No record: the janitor refuses to guess. Report the size, never delete.
      if (!size.partial) reported.push({ udid, name: device.name || udid, state: device.state || "unknown", bytes: size.bytes });
      continue;
    }
    const owner = ownerLabel(record);
    if (!enabled) { kept.push({ path: dir, reason: `KEPT: simulator cleaning is off (${udid})` }); continue; }
    if (device.state === "Booted") { kept.push({ path: dir, reason: `KEPT: simulator ${owner} is booted (${udid})` }); continue; }
    // Use is the NEWEST evidence there is: the registry record, simctl's lastBootedAt (agents
    // test with xcodebuild and simctl boot, not only through the gate), or the device folder.
    // Nothing readable means keep — a deletion on a guess is what this janitor refuses to do.
    const bootAt = Date.parse(device.lastBootedAt || "") || 0;
    const recordAt = Number(record.lastUsedAt) || Number(record.createdAt) || 0;
    const folderAt = size.partial ? 0 : size.maxMtime;
    const lastUse = Math.max(recordAt, bootAt, folderAt);
    if (!lastUse) { kept.push({ path: dir, reason: `KEPT: no use of simulator ${owner} could be read (${udid})` }); continue; }
    const idleMs = now - lastUse;
    if (idleMs < idleDays * DAY) {
      kept.push({ path: dir, reason: `KEPT: simulator ${owner} was used within ${idleDays} day(s) (${udid})` }); continue;
    }
    if (record.createdByAgent === true) {
      const verdict = seatVerdict(record);
      if (verdict.kept && record.cardDone !== true) {
        kept.push({ path: dir, reason: `${verdict.kept} (${udid})` }); continue;
      }
      let disposable = false;
      if (verdict.gone && (record.card == null || record.cardDone !== true)) {
        disposable = true;   // the seat is gone: the card doesn't have to answer
      } else if (record.card != null) {
        // The registry says the card left the seat — crew-runner marks cardDone at testing/done —
        // or this session is not a seat and the card is its only voice. The hub decides.
        const state = cardStateNow(record);
        if (state === "done") disposable = true;
        else if (STALE_CARD_STATES.has(state) && idleMs >= STALE_CARD_IDLE_MAX) disposable = true;
        else {
          const week = STALE_CARD_STATES.has(state) ? ` and the device was used within ${STALE_CARD_IDLE_MAX / DAY} days` : "";
          kept.push({ path: dir, reason: `KEPT: hub says card ${record.card} is ${state || "unanswered"}${week} (${udid})` }); continue;
        }
      } else if (verdict.gone) {
        disposable = true;
      } else {
        // A person or orchestrator device without a card: report only, never delete.
        reported.push({ udid, name: record.name || device.name || udid, state: device.state || "unknown", bytes: size.bytes, reportOnly: true });
        continue;
      }
      if (disposable && !size.partial && !size.nestedRepo) plan.push({ type: "simulators", owner, id: udid, name: record.name || device.name || udid, bytes: size.bytes, erase: false, card: record.card ?? null, project: record.project || "" });
    } else {
      // A device a person made or uses — even once, even through the gate — is never deleted
      // and never erased. A used one is reported with its size; a never-used one just stays.
      if (record.usedByAgent !== true) { kept.push({ path: dir, reason: `KEPT: Apple default device never used by an agent (${udid})` }); continue; }
      if (!size.partial) reported.push({ udid, name: record.name || device.name || udid, state: device.state || "unknown", bytes: size.bytes, person: true });
    }
  }
  for (const [owner, pol] of Object.entries(policy)) {
    for (const { udid } of broken) {
      if (!pol.simulatorIds.includes(udid)) continue;
      if (plan.some(row => row.id === udid)) continue;
      const size = dirSize(fs, join(devicesDir, udid), d);
      if (!size.partial && !size.nestedRepo) plan.push({ type: "simulators", owner, id: udid, bytes: size.bytes, erase: false });
    }
  }
  return { available, unavailable: broken.length, bytes: dirSize(fs, devicesDir, d).bytes, plan, reported, kept };
}

// The registry's done mark can outlive a reopen, so a done card is re-confirmed with the hub
// before deletion. The live hub enforces signatures — an unsigned card question gets a 401. The
// scan is synchronous, so this fallback rides the injected exec as a curl with the same signed
// headers sfetch would send, keyed like disk-alerts and the heartbeat. Anything else means keep.
function cardStatusFromHub(d, project, card) {
  try {
    const url = resolveHubInfo(project || undefined).url.replace(/\/+$/, "");
    const target = `${url}/card?id=${Number(card)}`;
    for (const name of diskSignerNames(project || "")) {
      const identity = load(name);
      if (!identity?.privkey) continue;
      let headers;
      try { headers = signedHeaders(identity, target, { method: "GET" }); } catch { headers = null; }
      if (!headers || !Object.keys(headers).length) continue;
      const args = ["-sS", "--max-time", "5", "-w", "\n%{http_code}"];
      for (const [key, value] of Object.entries(headers)) args.push("-H", `${key}: ${value}`);
      const r = d.exec("curl", [...args, target]);
      if (r.status !== 0) return null;
      const m = String(r.stdout || "").match(/([\s\S]*)\n(\d{3})$/);
      if (!m) return null;
      if (m[2] === "401" || m[2] === "403") continue;
      if (m[2] !== "200") return null;
      const task = JSON.parse(m[1] || "{}")?.task;
      return asString(task?.status);
    }
    return null;
  } catch { return null; }
}

export function reportDocker(exec) {
  const df = exec("docker", ["system", "df", "--format", "{{json .}}"]);
  if (df.status !== 0) return { running: false, note: "docker not running — colima stacks unmeasured" };
  const out = {};
  for (const line of String(df.stdout).split("\n").filter(Boolean)) {
    try { const j = JSON.parse(line); if (j.Type) out[j.Type] = { size: j.Size, reusable: j.Reclaimable }; } catch {}
  }
  const names = exec("docker", ["ps", "-a", "--format", "{{.Names}}"]);
  const byProject = {};
  for (const n of String(names.stdout || "").split("\n").filter(Boolean)) {
    // supabase_db_example-project-a → example-project-a; glm8977 → glm8977. Supabase names one
    // container per service, so per-container rows would flood the report.
    const proj = n.startsWith("supabase_") ? (n.split("_").pop() || n) : n.split("-")[0];
    (byProject[proj] ||= []).push(n);
  }
  return { running: true, df: out, byProject };
}

// Size an HF model by its BLOBS, not its symlinks: snapshot files are symlinks to the
// real weights (per-model blobs/ or the shared hub/blobs store), so realpath each link
// and count every distinct blob once — by dev:ino, which also dedupes hardlinks and
// repeated revs. globalSeen keeps a cross-model shared blob out of totalBytes twice.
export function sizeHfModel(fs, modelDir, { entryBudget = 400_000, globalSeen = null } = {}) {
  let bytes = 0, globalNew = 0, seen = 0, partial = false;
  const counted = new Set();
  const stack = [String(modelDir)];
  while (stack.length) {
    if (seen++ > entryBudget) { partial = true; break; }
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      let st;
      try { st = fs.statSync(e.isSymbolicLink() ? fs.realpathSync(p) : p); }
      catch { continue; }
      if (!st.isFile()) continue;
      const key = `${st.dev}:${st.ino}`;
      if (!counted.has(key)) { counted.add(key); bytes += st.size; }
      if (globalSeen && !globalSeen.has(key)) { globalSeen.add(key); globalNew += st.size; }
    }
  }
  return { bytes, globalNew, partial };
}

export function reportHfCache(d) {
  const { fs, home } = d;
  const hub = join(home, ".cache", "huggingface", "hub");
  let entries;
  try { entries = fs.readdirSync(hub, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith("models--")); }
  catch { return { root: hub, models: [], totalBytes: 0 }; }
  const seen = new Set();
  let totalBytes = 0;
  const models = entries.map((e) => {
    const r = sizeHfModel(fs, join(hub, e.name), { entryBudget: d.entryBudget, globalSeen: seen });
    totalBytes += r.globalNew;
    return { model: e.name, bytes: r.bytes };
  }).sort((a, b) => b.bytes - a.bytes).slice(0, 20);
  return { root: hub, models, totalBytes };
}

// Claude agent worktrees are never cleaned here — each row carries dirty and
// unmerged counts, which is exactly the work a reaper would destroy.
export function reportClaudeWorktrees(d) {
  const { fs, exec, home } = d;
  const roots = [join(home, ".claude", "worktrees"), join(home, ".claude", "projects")];
  const rows = [];
  for (const root of roots) {
    let tops;
    try { tops = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()); } catch { continue; }
    for (const top of tops) {
      const candidates = root.endsWith("projects") ? listNested(fs, join(root, top.name), "worktrees") : [join(root, top.name)];
      for (const wt of candidates) {
        const dirty = gitOut(exec, ["-C", wt, "status", "--porcelain"]).split("\n").filter(Boolean).length;
        const unmerged = Number(gitOut(exec, ["-C", wt, "rev-list", "--count", "main..HEAD"]).trim()) || 0;
        rows.push({ path: wt, bytes: dirSize(fs, wt, d).bytes, dirty, unmerged });
      }
    }
  }
  return { rows: rows.sort((a, b) => b.bytes - a.bytes) };
}

function listNested(fs, dir, name) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name === name).map((e) => join(dir, e.name));
  } catch { return []; }
}

// Big-file sweep over the known sink roots — deliberately NOT a whole-$HOME walk.
export function collectBigFiles(d, minBytes = GB) {
  const { fs, home } = d;
  const roots = [
    join(home, ".agent-bus"), join(home, ".claude"), join(home, ".cache"),
    join(home, ".colima"), join(home, "Library", "Developer"), join(home, ".local", "share"),
  ];
  const found = [];
  let seen = 0;
  const stack = [...roots];
  while (stack.length) {
    if (seen++ > d.entryBudget) break;
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { stack.push(p); continue; }
      try {
        const size = fs.statSync(p).size;
        if (size >= minBytes) found.push({ path: p, bytes: size });
      } catch {}
    }
  }
  return found.sort((a, b) => b.bytes - a.bytes).slice(0, 50);
}

export function buildDiskReport(d) {
  const dep = defaults(d);
  const { fs, home, now } = dep;
  const space = freeSpace(fs, home);
  const pressure = space.total > 0 && space.free < LOW_SPACE_BYTES;
  if (pressure && !d?.entryBudget) dep.entryBudget *= 2;
  const seats = scanSeatWorktrees({ ...dep, entryBudget: dep.entryBudget });
  const stale = scanStaleWorktrees({ ...dep, entryBudget: dep.entryBudget });
  const nested = scanNestedBuildOutput({ ...dep, entryBudget: dep.entryBudget });
  const sharedCache = scanSharedBuildCache({ ...dep, entryBudget: dep.entryBudget });
  const junk = scanDeadWorktreeOutput(dep);
  const owned = scanOwned(dep, path => dirSize(fs, path, dep));
  const external = scanExternalScratch(dep);
  const sessions = scanOpencodeSessions(dep);
  const runs = scanRunResults(dep);
  const sims = scanSimulators(dep);
  const dbPath = join(home, ".local", "share", "opencode", "opencode.db");
  const report = {
    generated: new Date(now).toISOString(),
    home,
    freeBytes: space.free,
    totalBytes: space.total,
    seats: { root: seats.root, rows: seats.seats, stale: stale.stale, totalBytes: seats.seats.reduce((n, s) => n + s.bytes, 0) },
    simulators: { available: sims.available, unavailable: sims.unavailable, bytes: sims.bytes, reported: sims.reported },
    opencode: { listed: sessions.listed, rows: sessions.rows, dbPath, dbBytes: fileSize(fs, dbPath) },
    docker: reportDocker(dep.exec),
    hf: reportHfCache(dep),
    claudeWorktrees: reportClaudeWorktrees(dep),
    bigFiles: collectBigFiles(dep),
    folders: [...owned.folders, ...(sharedCache.folders || []), ...seats.seats.map(row => ({ ...row, owner: row.seat + ":" + row.project }))],
    plan: mergePlans([...sims.plan, ...seats.plan, ...nested.plan, ...sharedCache.plan, ...external.plan, ...owned.plan, ...runs.plan], junk.plan).concat(sessions.plan),
    kept: [...owned.kept, ...seats.kept, ...stale.kept, ...nested.kept, ...sharedCache.kept, ...external.kept, ...sims.kept, ...runs.kept].filter((k) => !junk.plan.some((j) => isUnder(k.path, j.path))).concat(junk.kept, sessions.kept),
  };
  for (const item of owned.plan.filter(p => p.type !== "declared-build")) {
    const size = dirSize(fs, item.path, dep);
    if (!size.partial) report.folders.push({ path: item.path, owner: item.owner, bytes: size.bytes });
  }
  for (const path of scratchRootsFor(dep)) {
    if (isUnder(path, worktreesRootFor(dep))) continue;
    const size = dirSize(fs, path, dep);
    if (!size.partial) report.folders.push({ path, owner: "trantor", bytes: size.bytes });
  }
  if (sims.bytes) report.folders.push({ path: join(home, "Library", "Developer", "CoreSimulator", "Devices"), owner: "trantor", bytes: sims.bytes });
  const running = buildActivity(dep);
  report.plan = report.plan.filter(item => {
    item.owner ||= ownerOf(item);
    try {
      if (running) throw new Error(running);
      if (item.type === "opencode-session") checkGit(dep, item.directory, item.directory);
      if (item.path) {
        const size = validateItem(dep, item, running);
        item.bytes = size.bytes;
        item.mtime = size.maxMtime;
      }
      return true;
    } catch (error) { report.kept.push({ path: item.path, reason: "KEPT: " + error.message }); return false; }
  });
  if (pressure) report.plan.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
  return report;
}

// A directory and its children must not be counted or removed twice.
function mergePlans(older, junk) {
  const items = [...older.filter(p => !p.path || !junk.some(j => isUnder(p.path, j.path))), ...junk];
  return items.filter(item => !item.path || !items.some(parent => parent.path && parent.path !== item.path && isUnder(item.path, parent.path)));
}

export function freedOnDiskBytes(plan) {
  return (plan || []).filter((p) => ON_DISK_TYPES.includes(p.type)).reduce((n, p) => n + (p.bytes || 0), 0);
}

function fileSize(fs, p) {
  try { return fs.statSync(p).size; } catch { return 0; }
}

export function formatHuman(r) {
  const L = [];
  L.push(`trantor disk — ${fmtBytes(r.freeBytes)} free of ${fmtBytes(r.totalBytes)} (${new Date(r.generated).toLocaleString()})`);
  L.push(`seat worktrees: ${fmtBytes(r.seats.totalBytes)} total`);
  for (const s of r.seats.rows.slice(0, 12)) L.push(`  ${s.live ? "LIVE" : "dead"}  ${s.project}/${s.seat}  ${fmtBytes(s.bytes)}`);
  L.push(`simulators: ${fmtBytes(r.simulators.bytes)}${r.simulators.available ? `, ${r.simulators.unavailable} unavailable device(s)` : " (xcrun unavailable)"}`);
  for (const row of (r.simulators.reported || []).slice(0, 10)) L.push(`  ${row.person ? "PERSON-OWNED" : row.reportOnly ? "REPORT-ONLY" : "UNREGISTERED"} ${fmtBytes(row.bytes)}  ${row.name} (${row.udid}) — never deleted`);
  L.push(`opencode sessions: ${r.opencode.rows.length} listed, db ${fmtBytes(r.opencode.dbBytes)} (shrinks only after a VACUUM when no opencode process holds it)`);
  if (r.docker.running) {
    const parts = Object.entries(r.docker.df).map(([k, v]) => `${k} ${v.size}`).join(", ");
    L.push(`docker: ${parts || "no layers"}`);
    for (const [proj, names] of Object.entries(r.docker.byProject)) L.push(`  stack ${proj}: ${names.length} container(s)`);
  } else L.push(`docker: ${r.docker.note}`);
  if (r.hf.models.length) {
    L.push(`huggingface cache: ${fmtBytes(r.hf.totalBytes ?? r.hf.models.reduce((n, m) => n + m.bytes, 0))}`);
    for (const m of r.hf.models.slice(0, 8)) L.push(`  ${m.model}  ${fmtBytes(m.bytes)}`);
  }
  if (r.claudeWorktrees.rows.length) {
    L.push(`claude agent worktrees: ${r.claudeWorktrees.rows.length} (never auto-cleaned)`);
    for (const w of r.claudeWorktrees.rows.slice(0, 8)) L.push(`  ${w.dirty} dirty, ${w.unmerged} unmerged  ${fmtBytes(w.bytes)}  ${basename(dirname(w.path))}/${basename(w.path)}`);
  }
  if (r.bigFiles.length) {
    L.push(`files >1 GB: ${r.bigFiles.length}`);
    for (const f of r.bigFiles.slice(0, 10)) L.push(`  ${fmtBytes(f.bytes)}  ${f.path}`);
  }
  L.push("");
  L.push(`safe tier would delete ${r.plan.length} item(s):`);
  for (const p of r.plan) L.push(`  ${p.erase === true ? "ERASE" : "DELETE"} ${p.bytes != null ? `${fmtBytes(p.bytes)} ` : ""}${p.path || (p.type === "opencode-session" ? `session ${p.id} (idle)` : p.type === "simulators" ? `${p.erase === true ? "default " : ""}simulator ${p.name || p.id}` : p.type)} [${p.owner}]`);
  for (const k of r.kept) L.push(`  ${k.reason}${k.path ? `  ${k.path}` : ""}`);
  if (!r.kept.length) L.push("  (nothing held back)");
  return `${L.join("\n")}\n`;
}

function ownerOf(item) {
  return item.owner || (item.seat ? item.seat + ":" + item.project : item.project || "trantor");
}

function buildActivity(d) {
  if (hasActiveHeavyGate(d)) return "active heavy-gate slot";
  const result = d.exec("ps", ["-axo", "comm="]);
  if (result.status !== 0) return "unknown build activity";
  return /(?:^|\/|\s)(?:xcodebuild|cargo|rustc|swift-build|simctl)(?:\s|$)/m.test(result.stdout) ? "build running" : "";
}

function validateSeat(d, item) {
  const root = worktreesRootFor(d);
  const path = assertUnderHome(item.path, d.home);
  if (!isUnder(path, root)) throw new Error("not under the seat worktrees root");
  const [project, seat, ...parts] = relative(root, path).split(sep);
  if (!project || !seat) throw new Error("missing seat");
  const wt = join(root, project, seat);
  if (d.scope) {
    if (d.scope !== wt) throw new Error("wrong seat");
  } else {
    const reason = seatRetentionReason(d, project, seat, wt);
    // #18948: liveness no longer keeps a seat's stale build output — but only build output
    // inside .agent-bus-out may pass, with the same predicate the scanner uses; anything else
    // in a live seat stays whole.
    if (reason) {
      const base = basename(path);
      const output = BUILD_OUTPUT_NAMES.includes(base) || base.endsWith(BUILD_OUTPUT_SUFFIX) || base.endsWith("DerivedData") || base.endsWith("-target");
      const inScratch = parts[0] === DRILL_DIR && parts.length > 1;
      if (!(output && inScratch)) throw new Error(reason);
      // xcodebuild holds files open, not just a cwd: lsof decides, again, right before removing.
      // Unreadable lsof keeps the output — never a delete on a guess.
      let open;
      try { open = openFilesIn(d, path); }
      catch (error) { throw new Error(error.message); }
      if (open) throw new Error("a process holds the output open");
    }
  }
  if (!parts.length || !ON_DISK_TYPES.includes(item.type)) throw new Error("seat worktrees are never disposable");
  const scratch = SCRATCH_DIRS.includes(parts[0]) && parts.length > 1;
  const output = JUNK_DIRS.includes(basename(path)) || basename(path).endsWith(BUILD_OUTPUT_SUFFIX) || basename(path).endsWith("DerivedData") || basename(path).endsWith("-target");
  if (!scratch && !output && parts.join("/") !== DRILL_DIR) throw new Error("not seat output");
  if (parts.includes(".git") || parts.slice(0, -1).some((_, i) => d.fs.existsSync(join(wt, ...parts.slice(0, i + 1), ".git"))))
    throw new Error("nested repository");
  checkGit(d, wt, path);
}

function validateItem(d, item, running) {
  const { fs } = d;
  const { type, path } = item;
  if (running) throw new Error(running);
  const whole = type === "scratch-worktree";
  const seats = worktreesRootFor(d);
  if (isUnder(seats, path) || (isUnder(path, seats) && relative(seats, path).split(sep).length <= 2))
    throw new Error("seat worktrees are never disposable");
  if (["declared-build", "cargo-target", "scratch-worktree"].includes(type)) {
    verifyOwned(d, item);
    if (whole) checkGit(d, path, path);
    else protectParentRepo(d, path);
  } else if (type === "external-scratch") {
    if (!scratchRootsFor(d).includes(item.root)) throw new Error("unconfigured scratch root");
    const reason = scratchRetentionReason(d, item.root, path);
    if (reason) throw new Error(reason);
    protectParentRepo(d, path);
  } else if (type === "shared-cache") {
    const root = cacheRootFor(d);
    const parts = relative(root, path).split(sep);
    if (!isUnder(path, root) || parts.length !== 2 || !["cargo-target", "DerivedData"].includes(parts[1])) throw new Error("not a project cache");
    protectParentRepo(d, path);
  } else if (type === "run-results") {
    const root = runsRootFor(d);
    if (!isUnder(path, root) || relative(root, path).split(sep).length !== 1) throw new Error("not a run results folder");
  } else validateSeat(d, item);
  assertRealPath(fs, path);
  if (d.cwds().some(p => isUnder(p, path))) throw new Error("live process in output");
  if (["declared-build", "cargo-target", "scratch-worktree", "shared-cache"].includes(type)) {
    const commands = d.exec("ps", ["-axo", "command="]);
    if (commands.status !== 0 || String(commands.stdout).includes(path)) throw new Error("active or unknown process owner");
  }
  const stat = fs.lstatSync(path);
  const size = stat.isDirectory() ? dirSize(fs, path, { ...d, allowRootGit: whole }) : { bytes: stat.size, maxMtime: stat.mtimeMs };
  if (size.partial || size.nestedRepo) throw new Error("incomplete walk or nested repository");
  if (item.mtime != null && (item.mtime !== size.maxMtime || item.bytes !== size.bytes)) throw new Error("output changed since scan");
  if (!(item.retiring && d.scope) && type !== "declared-build" && size.maxMtime > d.now - BUILD_OUTPUT_IDLE_MAX) throw new Error("recently used");
  return size;
}

function checked(d, file, args) {
  const result = d.exec(file, args);
  if (result.status !== 0) throw new Error(String(result.stderr || file + " failed").split("\n")[0]);
}

function removeItem(d, item) {
  const running = buildActivity(d);
  if (running) throw new Error(running);
  if (item.type === "simulators") {
    if (!scanSimulators(d).plan.some(row => row.id === item.id && row.owner === item.owner && row.erase === (item.erase === true))) throw new Error("simulator not disposable");
    checked(d, "xcrun", ["simctl", item.erase === true ? "erase" : "delete", item.id]);
    return;
  }
  if (item.type === "opencode-session") {
    if (!scanOpencodeSessions(d).plan.some(row => row.id === item.id && row.directory === item.directory)) throw new Error("session not disposable");
    checkGit(d, item.directory, item.directory);
    checked(d, "opencode", ["session", "delete", item.id]);
    return;
  }
  if (item.type === "run-results") {
    // Re-scan at removal time: retention, newest-per-project and process liveness are re-checked.
    if (!scanRunResults(d).plan.some(row => row.path === item.path)) throw new Error("run results not disposable");
    (d.remove || d.fs.rmSync)(item.path, { recursive: true, force: false });
    return;
  }
  d.cwds(true);
  validateItem(d, item, running);
  if (item.type === "scratch-worktree") {
    checked(d, "git", ["-C", item.checkout, "worktree", "remove", item.path]);
  } else {
    (d.remove || d.fs.rmSync)(item.path, { recursive: true, force: false });
  }
}

// #18948 round 3: the scan is synchronous, so its hub question is asked up front — one batched,
// signed ask for every candidate card the registry knows about. Injected cardStates (or the
// injected cardStatus test seam) win; a hub that answers nothing yields an empty map, which the
// scan reads as "every card unanswered" — keep — instead of crawling per device afterwards.
async function refreshCardStates(d) {
  if (d.cardStates || asFunction(d.cardStatus)) return d;
  let registry = {};
  try { registry = readSimRegistry(d.fs || nodeFs, d.home); } catch { return d; }
  const byProject = new Map();
  for (const record of Object.values(registry)) {
    const project = String(record?.project || "");
    const id = Number(record?.card);
    if (!project || !Number.isInteger(id) || id <= 0) continue;
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(id);
  }
  if (!byProject.size) return d;
  const states = new Map();
  let answered = false;
  for (const [project, ids] of byProject) {
    const options = { hub: d.hubUrl || resolveHubInfo(project).url };
    if (d.signers) options.signers = d.signers;
    const got = await cardStatesFromHub(project, ids, options);
    if (!got) continue;
    answered = true;
    for (const [id, status] of got) states.set(`${project}:${id}`, status);
  }
  return { ...d, cardStates: answered ? states : new Map() };
}

// Removal asks again: between the scan and the rm, a card can leave done, and the hub can go
// silent. Every simulator in the plan is re-confirmed against a fresh ask; what the fresh plan
// no longer carries stays on disk and is logged as kept, never a delete on a stale license.
async function confirmSimulatorPlan(dep, plan) {
  const sims = plan.filter(item => item.type === "simulators");
  if (!sims.length) return plan;
  const byProject = new Map();
  for (const item of sims) {
    const project = String(item.project || "");
    const id = Number(item.card);
    if (!project || !Number.isInteger(id) || id <= 0) continue;
    if (!byProject.has(project)) byProject.set(project, []);
    byProject.get(project).push(id);
  }
  const fresh = new Map();
  let answered = false;
  for (const [project, ids] of byProject) {
    const options = { hub: dep.hubUrl || resolveHubInfo(project).url };
    if (dep.signers) options.signers = dep.signers;
    const got = await cardStatesFromHub(project, ids, options);
    if (!got) continue;
    answered = true;
    for (const [id, status] of got) fresh.set(`${project}:${id}`, status);
  }
  dep.cardStates = answered ? fresh : new Map();
  const still = new Set(scanSimulators(dep).plan.map(row => row.id));
  for (const item of sims) {
    if (!still.has(item.id)) dep.log(`janitor: kept simulator ${item.id} (${item.owner}): the card changed or the hub stayed silent between scan and removal`);
  }
  return plan.filter(item => item.type !== "simulators" || still.has(item.id));
}

export async function runClean(r, d = {}) {
  if (d.args?.includes("--dry-run") || !r.plan.length) return [];
  const dep = defaults(d);
  if (r.totalBytes > 0 && r.freeBytes < LOW_SPACE_BYTES && !d.entryBudget) dep.entryBudget *= 2;
  const bus = join(dep.home, ".agent-bus");
  dep.fs.mkdirSync(bus, { recursive: true });
  const lock = join(bus, "disk-clean.lock");
  try { dep.fs.writeFileSync(lock, String(process.pid), { flag: "wx" }); }
  catch (error) {
    if (error.code !== "EEXIST") throw error;
    const pid = Number(dep.fs.readFileSync(lock, "utf8"));
    if (Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); }
      catch (e) { if (e.code === "ESRCH") dep.fs.unlinkSync(lock); }
    }
    dep.log("janitor: another cleanup holds the lock, deferred");
    return [];
  }
  try { return applyPlan(dep, await confirmSimulatorPlan(dep, r.plan)); }
  finally { dep.fs.unlinkSync(lock); }
}

function applyPlan(dep, plan) {
  const results = [];
  for (const item of plan) {
    const owner = ownerOf(item);
    const receipt = { type: item.type, path: item.path || item.id, owner, bytes: item.bytes || 0 };
    dep.log(`janitor: removing ${item.type} ${receipt.path} (~${fmtBytes(receipt.bytes)}) owner=${owner}`);
    try {
      removeItem(dep, item);
      results.push({ ...receipt, ok: true });
    } catch (error) { results.push({ ...receipt, ok: false, error: error.message }); }
    dep.log("janitor: " + JSON.stringify(results.at(-1)));
  }
  return results;
}

// The runner knows which seat just finished. Never make an exception for another live seat.
export async function trimSeatOutputs({ project, seat, worktree, retiring = false, ...options }) {
  const d = defaults(options);
  const expected = join(worktreesRootFor(d), project, seat);
  if (worktree !== expected || ![project, seat].every(name => /^[\w-][\w.-]*$/.test(name))) return [];
  assertRealPath(d.fs, expected);
  d.scope = expected;
  const running = buildActivity(d);
  if (running) return [];
  const paths = findJunkDirs(d, expected);
  const scratch = join(expected, DRILL_DIR);
  if (d.fs.existsSync(scratch)) {
    assertRealPath(d.fs, scratch);
    for (const entry of d.fs.readdirSync(scratch, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(scratch, entry.name);
      const size = dirSize(d.fs, path, d);
      const disposable = JUNK_DIRS.includes(entry.name) || /(?:DerivedData|-target|\.xcresult)$/.test(entry.name)
        || /^(?:builds?|tests?|drills?|test-results|ios-standard)(?:[-_.]|$)/.test(entry.name);
      if (retiring ? disposable : size.maxMtime <= d.now - SCRATCH_IDLE_MAX) paths.push(path);
      else paths.push(...findJunkDirs(d, path));
    }
  }
  const plan = [];
  for (const path of paths) {
    const item = { type: "build-junk", project, seat, path, retiring };
    try {
      const size = validateItem(d, item, running);
      plan.push({ ...item, bytes: size.bytes, mtime: size.maxMtime });
    } catch (error) { d.log("janitor: kept " + path + " " + error.message); }
  }
  return runClean({ plan }, d);
}

// #15497: launchd execs a NAMED launcher script (<bus>/launchers/trantor-disk) instead of
// `bash -c`, so macOS Login Items shows the janitor by name, not a "bash" row. The resolver body
// lives in the script; #14646 still holds — node resolves at EXEC time against the PATH written
// into EnvironmentVariables, never a pinned versioned Cellar path.
const plistEscape = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;");
/** What the trantor-disk launcher runs: the scheduled janitor, node resolved at exec time. */
export const diskLauncherBody = (scriptPath) => stableNodeExec(scriptPath, ["--daily"]);

export function launchdPlist({ bus, logPath, path = process.env.PATH, launcher = serviceLauncherPath(bus, "trantor-disk") }) {

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.trantor.disk</string>
  ${programArgumentsXml(launcher)}
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${plistEscape(path)}</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Minute</key><integer>0</integer>
  </dict>
  <key>StandardOutPath</key><string>${logPath}</string>
  <key>StandardErrorPath</key><string>${logPath}</string>
</dict>
</plist>
`;
}

// #12268: the daily bus message: alarm first below 50 GB, guard line below 100 GB, bytes
// freed from what was actually removed, not what was planned.
export function diskSummary(r, results) {
  const okN = results.filter((x) => x.ok).length;
  const failN = results.length - okN;
  const freed = results.filter((x) => x.ok).reduce((n, x) => n + (x.bytes || 0), 0);
  const lines = [];
  const measured = r.totalBytes > 0;
  if (measured && r.freeBytes < ALARM_SPACE_BYTES) lines.push(`ALARM: disk almost full, only ${fmtBytes(r.freeBytes)} free on / (alarm line is ${fmtBytes(ALARM_SPACE_BYTES)})`);
  if (measured && r.freeBytes < LOW_SPACE_BYTES) lines.push(`low-space guard: under ${fmtBytes(LOW_SPACE_BYTES)} free, scanning larger output trees and reclaiming the largest eligible items first`);
  lines.push(`disk janitor: safe tier ${okN ? `cleaned ${okN} item(s)` : "nothing to clean"}${failN ? `, ${failN} FAILED` : ""}, freed ${fmtBytes(freed)}, was ${fmtBytes(r.freeBytes)} free of ${fmtBytes(r.totalBytes)}, report: trantor disk`);
  return lines.join("\n");
}

export async function runDisk(d = {}) {
  // --dry-run always wins: report only, never clean — whichever flag asked for cleaning.
  const clean = d.args?.includes("--clean") === true && !d.args.includes("--dry-run");
  const json = d.args?.includes("--json");
  const withStates = await refreshCardStates(d);
  const report = buildDiskReport(withStates);
  const results = clean ? await runClean(report, withStates) : [];
  return { report, results, json, clean };
}
