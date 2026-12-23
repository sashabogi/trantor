// #17851: check one commit: wait for the machine, copy the commit, run, clean up, judge.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statfsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedFiles, checkEnv, checkout, git, RECORD, remove, sweep, uncommitted, workRoot } from "./checkout.mjs";
import { changedCheckFiles, clean, countsLine, judgeRun } from "./decide.mjs";
import { takeLock } from "./lock.mjs";
import { runCommand, stillAlive } from "./process.mjs";

export const LIMIT_MS = 20 * 60_000;
const DISK_FLOOR = 1024 ** 3;
const ANSWERS_KEPT = 200;

function diskLow(dir) {
  try { const s = statfsSync(dir); return s.bavail * s.bsize < DISK_FLOOR; } catch { return false; }
}

async function runOnce({ root, busDir, source, seatDir, sha, gate, limitMs, stopReason, tickMs }) {
  const place = await checkout({ root, source, seatDir, sha });
  try {
    if (place.error) return { ...judgeRun({ startError: place.error }), output: "" };
    const run = await runCommand({ command: gate, cwd: place.repo, env: checkEnv({ ...place, busDir }), marker: place.marker,
      outFile: join(place.dir, "output.log"), recordFile: join(place.dir, RECORD), limitMs, stopReason, tickMs });
    return { ...judgeRun({ ...run, diskLow: diskLow(root) }), counts: countsLine(run.output),
      output: run.output, left: run.left };
  } finally { await remove(place.dir); }
}

const readJson = path => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return {}; } };

export function saveJson(path, value) {
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  renameSync(temp, path);
}

// Was it red before the work? Asked once per base and command, and only a clear answer is kept.
async function redAtBase({ dir, base, ...rest }) {
  if (!base || base === rest.sha) return base ? true : null;
  const path = join(dir, "base.json");
  const key = createHash("sha256").update(`${base}\n${rest.source}\n${rest.gate}`).digest("hex");
  const known = readJson(path);
  if (known[key]) return known[key] === "red";
  const { outcome } = await runOnce({ ...rest, sha: base });
  if (outcome === "stopped") return "stopped";
  if (outcome === "unclear") return null;
  saveJson(path, Object.fromEntries([...Object.entries(known), [key, outcome]].slice(-ANSWERS_KEPT)));
  return outcome === "red";
}

/// Resolves to a result for this commit and this command only, or to "stopped" or "unclear".
export async function checkCommit({ busDir, source, seatDir, sha, base, gate, askBase, limitMs = LIMIT_MS,
  stopReason, tickMs, waitMs, onStart = async () => {} }) {
  const dir = join(busDir, "seat-checks");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seen = { sha, uncommitted: uncommitted(seatDir), checkFiles: changedCheckFiles(changedFiles(seatDir, base, sha), gate) };
  if (process.platform === "win32") return { ...seen, outcome: "unclear", reason: "checks do not run on Windows yet", output: "" };
  const lock = await takeLock(join(dir, "lock"), { stopReason, tickMs, waitMs });
  if (lock.stopped) return { ...seen, outcome: "stopped", reason: lock.stopped, output: "" };
  if (lock.busy) return { ...seen, outcome: "unclear", reason: "this machine was busy with other checks for too long", output: "" };
  try {
    const root = workRoot(busDir);
    const old = await sweep(root);
    await onStart();
    const top = git(["rev-parse", "--show-toplevel"], source).out || source;
    const job = { root, busDir, source: top, seatDir, sha, gate, limitMs, stopReason, tickMs };
    const result = { ...seen, ...await runOnce(job) };
    result.output = clean(result.output);
    if (result.outcome === "red" && askBase) {
      const baseRed = await redAtBase({ ...job, dir, base });
      if (baseRed === "stopped") return { ...seen, outcome: "stopped", reason: "called off", output: "" };
      result.baseRed = !!baseRed;
    }
    // Strays of an earlier, crashed check have no result of their own to be named in. Looked at last,
    // because the check in between can take many minutes.
    result.left = await stillAlive([...old, ...result.left || []]);
    return result;
  } finally { lock.release(); }
}
