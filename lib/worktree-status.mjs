import { execFile } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const FILE_CAP = 200;
const PATH_CAP = 500;
export const WORKTREE_SCAN_MS = 3000;

async function git(cwd, args) {
  try {
    // Background status must not lock/refresh the index while the agent stages or commits (#16072).
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", "-c", "diff.autoRefreshIndex=false", ...args], {
      cwd, encoding: "utf8", timeout: 8000, maxBuffer: 16 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    throw new Error(String(error?.stderr || error?.message || `git ${args[0]} failed`).trim());
  }
}

function parseStatus(raw) {
  const records = raw.split("\0");
  const files = [];
  for (let i = 0; i < records.length; i++) {
    const entry = records[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const path = entry.slice(3, 3 + PATH_CAP);
    if (path) files.push({ path, status, added: null, removed: null });
    if (status.includes("R") || status.includes("C")) i++;
  }
  return files;
}

function parseNumstat(raw) {
  const counts = new Map();
  const records = raw.split("\0");
  for (let i = 0; i < records.length; i++) {
    const match = /^(\d+|-)\t(\d+|-)\t(.*)$/.exec(records[i]);
    if (!match) continue;
    let path = match[3];
    if (!path) {
      const source = records[++i] || "";
      path = records[++i] || source;
    }
    if (!path) continue;
    counts.set(path, {
      added: match[1] === "-" ? null : Number(match[1]),
      removed: match[2] === "-" ? null : Number(match[2]),
    });
  }
  return counts;
}

async function untrackedLines(cwd, path) {
  try {
    const stat = await lstat(join(cwd, path));
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
    const body = await readFile(join(cwd, path));
    if (body.includes(0)) return null;
    if (!body.length) return 0;
    let lines = 0;
    for (const byte of body) if (byte === 10) lines++;
    return body[body.length - 1] === 10 ? lines : lines + 1;
  } catch { return null; }
}

export async function worktreeSnapshot({
  cwd, seat, project, machine, sequence, now = () => Date.now(), previous = null, runGit = git,
}) {
  const porcelain = await runGit(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
  let files;
  let fileCount;
  if (previous && previous.porcelainDigest === porcelain) {
    files = previous.files;
    fileCount = previous.fileCount;
  } else {
    files = parseStatus(porcelain);
    fileCount = files.length;
    const counts = parseNumstat(await runGit(cwd, ["diff", "--numstat", "-z", "HEAD", "--"]));
    for (const file of files.slice(0, FILE_CAP)) {
      const count = counts.get(file.path);
      if (count) Object.assign(file, count);
      else if (file.status === "??") {
        file.added = await untrackedLines(cwd, file.path);
        file.removed = 0;
      }
    }
    files = files.slice(0, FILE_CAP);
  }
  let branch = null;
  try { branch = (await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])).trim() || null; } catch {}
  let ahead = null;
  try { ahead = Number((await runGit(cwd, ["rev-list", "--count", "@{upstream}..HEAD"])).trim()); } catch {}
  const snapshot = {
    seat, project, machine, branch,
    head: (await runGit(cwd, ["rev-parse", "HEAD"])).trim(),
    ahead, fileCount, files,
    observedAt: now(), sequence,
  };
  Object.defineProperty(snapshot, "porcelainDigest", { value: porcelain });
  return snapshot;
}

function fingerprint(snapshot) {
  return JSON.stringify({
    branch: snapshot.branch, head: snapshot.head, ahead: snapshot.ahead,
    fileCount: snapshot.fileCount, files: snapshot.files,
  });
}

export function createWorktreeStatusReporter({
  cwd, seat, project, machine, post, log = () => {}, scanMs = WORKTREE_SCAN_MS, debounceMs = 2000,
  collect = worktreeSnapshot, now = () => Date.now(),
}) {
  let sequence = 0;
  let currentFingerprint = "";
  let pending = null;
  let timer = null;
  let interval = null;
  let flushing = false;
  let flushAgain = false;
  let stopped = false;
  let scanning = false;
  let queuedHeartbeat = false;
  let lastSnapshot = null;
  const scanWaiters = [];

  async function flush() {
    if (flushing || !pending || stopped) return;
    if (timer) clearTimeout(timer);
    timer = null;
    flushing = true;
    const snapshot = pending;
    pending = null;
    try {
      await post(snapshot);
    } catch (error) {
      log(`worktree status report failed: ${error?.message || error}`);
    } finally {
      flushing = false;
      if (pending && flushAgain) {
        flushAgain = false;
        await flush();
      } else if (pending && !timer) schedule();
    }
  }

  function schedule() {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void flush().finally(() => { if (pending && !timer && !flushing) schedule(); });
    }, debounceMs);
    timer.unref?.();
  }

  async function scan(force = false) {
    if (stopped) return;
    if (scanning) {
      if (force) queuedHeartbeat = true;
      await new Promise(resolve => scanWaiters.push(resolve));
      return;
    }
    scanning = true;
    try {
      let snapshot;
      try {
        sequence++;
        snapshot = await collect({ cwd, seat, project, machine, sequence, now, previous: lastSnapshot });
      } catch (error) {
        log(`worktree status collection failed: ${error?.message || error}`);
        return;
      }
      if (stopped) return;
      lastSnapshot = snapshot;
      const nextFingerprint = fingerprint(snapshot);
      if (!force && nextFingerprint === currentFingerprint) return;
      currentFingerprint = nextFingerprint;
      pending = snapshot;
      if (force) {
        if (timer) clearTimeout(timer);
        timer = null;
        if (flushing) flushAgain = true;
        else await flush();
      } else schedule();
    } finally {
      scanning = false;
      if (queuedHeartbeat && !stopped) {
        queuedHeartbeat = false;
        await scan(true);
      }
      for (const resolve of scanWaiters.splice(0)) resolve();
    }
  }

  return {
    start() {
      if (interval || stopped) return;
      void scan();
      interval = setInterval(() => { void scan(); }, scanMs);
      interval.unref?.();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (interval) clearInterval(interval);
      timer = null;
      interval = null;
      for (const resolve of scanWaiters.splice(0)) resolve();
    },
    scan: () => scan(false),
    heartbeat: () => scan(true),
  };
}
