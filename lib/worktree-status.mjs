import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

const FILE_CAP = 200;
const PATH_CAP = 500;

function git(cwd, args) {
  const result = spawnSync("git", args, {
    cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 8000, maxBuffer: 16 * 1024 * 1024,
  });
  if (result.status !== 0) throw new Error(String(result.stderr || `git ${args[0]} failed`).trim());
  return result.stdout;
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

function untrackedLines(cwd, path) {
  try {
    const stat = lstatSync(join(cwd, path));
    if (!stat.isFile() || stat.size > 16 * 1024 * 1024) return null;
    const body = readFileSync(join(cwd, path));
    if (body.includes(0)) return null;
    if (!body.length) return 0;
    let lines = 0;
    for (const byte of body) if (byte === 10) lines++;
    return body[body.length - 1] === 10 ? lines : lines + 1;
  } catch { return null; }
}

export function worktreeSnapshot({ cwd, seat, project, machine, sequence, now = () => Date.now() }) {
  const files = parseStatus(git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]));
  const counts = parseNumstat(git(cwd, ["diff", "--numstat", "-z", "HEAD", "--"]));
  const fileCount = files.length;
  for (const file of files.slice(0, FILE_CAP)) {
    const count = counts.get(file.path);
    if (count) Object.assign(file, count);
    else if (file.status === "??") {
      file.added = untrackedLines(cwd, file.path);
      file.removed = 0;
    }
  }
  let branch = null;
  try { branch = git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim() || null; } catch {}
  let ahead = null;
  try { ahead = Number(git(cwd, ["rev-list", "--count", "@{upstream}..HEAD"]).trim()); } catch {}
  return {
    seat, project, machine, branch,
    head: git(cwd, ["rev-parse", "HEAD"]).trim(),
    ahead, fileCount, files: files.slice(0, FILE_CAP),
    observedAt: now(), sequence,
  };
}

function fingerprint(snapshot) {
  return JSON.stringify({
    branch: snapshot.branch, head: snapshot.head, ahead: snapshot.ahead,
    fileCount: snapshot.fileCount, files: snapshot.files,
  });
}

export function createWorktreeStatusReporter({
  cwd, seat, project, machine, post, log = () => {}, scanMs = 1000, debounceMs = 2000,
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
    let snapshot;
    try {
      sequence++;
      snapshot = collect({ cwd, seat, project, machine, sequence, now });
    } catch (error) {
      log(`worktree status collection failed: ${error?.message || error}`);
      return;
    }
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
    },
    scan: () => scan(false),
    heartbeat: () => scan(true),
  };
}
