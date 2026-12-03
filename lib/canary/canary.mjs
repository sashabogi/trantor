// #14655: the canary runs every docs/FEATURES.md probe, and in --daily mode records the run for the
// doctor and posts a failing feature once per episode (first failure only, until it passes again).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { stableNodeExec } from "../launch-node.mjs";
import { PROBES } from "./probes.mjs";

export const CANARY_LABEL = "com.trantor.canary";
export const PROBE_TIMEOUT_MS = 20000;
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const canaryPaths = (busDir) => ({
  dir: join(busDir, "canary"),
  lastRun: join(busDir, "canary", "last-run.json"),
  episodes: join(busDir, "canary", "episodes.json"),
  log: join(busDir, "logs", "canary.log"),
});

const withTimeout = (promise, ms, id) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`probe ${id} took longer than ${ms / 1000}s`)), ms);
  promise.then((v) => { clearTimeout(timer); resolve(v); }, (e) => { clearTimeout(timer); reject(e); });
});

/** Runs each registry row's probe. A row with no probe, a probe that throws, and a probe that
 *  answers with no recognised status all count as fail: the canary never reports a guess as a pass. */
export async function runCanary({ rows, probes = PROBES, ctx, timeoutMs = PROBE_TIMEOUT_MS }) {
  const results = [];
  for (const row of rows) {
    const probe = probes[row.id];
    let result;
    if (!probe) result = { status: "fail", detail: `docs/FEATURES.md names ${row.id} but lib/canary/probes.mjs has no probe for it` };
    else {
      try { result = await withTimeout(Promise.resolve().then(() => probe(ctx)), timeoutMs, row.id); }
      catch (error) { result = { status: "fail", detail: `probe crashed: ${error.message}` }; }
      if (!["pass", "fail", "skip"].includes(result?.status)) result = { status: "fail", detail: "probe returned no status" };
    }
    results.push({ id: row.id, feature: row.feature, status: result.status, detail: String(result.detail || "") });
  }
  return { ts: ctx.now, results };
}

export const tally = (results) => ({
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail").length,
  skip: results.filter((r) => r.status === "skip").length,
});

/** Episode bookkeeping. A failure with no open episode opens one and is announced; a failure inside
 *  an open episode stays quiet; a pass closes the episode; a skip leaves it exactly as it was. */
export function advanceEpisodes(previous, run) {
  const episodes = { ...(previous || {}) };
  const announce = [], recovered = [];
  for (const r of run.results) {
    const open = episodes[r.id];
    if (r.status === "fail" && !open) { episodes[r.id] = { since: run.ts }; announce.push(r); }
    else if (r.status === "pass" && open) { delete episodes[r.id]; recovered.push({ ...r, since: open.since }); }
  }
  return { episodes, announce, recovered };
}

const dur = (ms) => ms < 3600e3 ? `${Math.max(1, Math.round(ms / 60e3))}m` : ms < 86400e3 ? `${Math.round(ms / 3600e3)}h` : `${Math.round(ms / 86400e3)}d`;

/** The single message a daily run posts, or "" when nothing newly failed. Recoveries ride along
 *  only when there is a new failure to report, so a quiet day stays quiet. */
export function episodeMessage({ announce, recovered }, run) {
  if (!announce.length) return "";
  const t = tally(run.results);
  const lines = [`Feature canary: ${announce.length} feature${announce.length === 1 ? "" : "s"} went dark (${t.pass} pass, ${t.fail} fail, ${t.skip} skip).`];
  for (const r of announce) lines.push(`- ${r.feature} [${r.id}]: ${r.detail}`);
  for (const r of recovered) lines.push(`- back after ${dur(run.ts - r.since)}: ${r.feature} [${r.id}]`);
  lines.push("Run trantor canary to re-check; docs/FEATURES.md says what each probe reads.");
  return lines.join("\n");
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; } };
function writeJson(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n");
  renameSync(tmp, path);
}

export const readLastRun = (busDir) => readJson(canaryPaths(busDir).lastRun);
export const readEpisodes = (busDir) => readJson(canaryPaths(busDir).episodes) || {};
export function recordRun(busDir, run, episodes) {
  const paths = canaryPaths(busDir);
  writeJson(paths.lastRun, run);
  writeJson(paths.episodes, episodes);
}

/** The real-machine context the probes read through. Everything is a read: files, exec of read-only
 *  commands, GET requests, and the app's read socket. */
export function defaultContext({ busDir, hub, knownProjects, checkoutFor, appRead, now = Date.now(), env = process.env }) {
  const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
  return {
    home: env.HOME || homedir(),
    busDir,
    hub,
    now,
    lastRunTs: readLastRun(busDir)?.ts || 0,
    platform: process.platform,
    installedVersion: readJson(join(ROOT, "package.json"))?.version || "",
    readText: read,
    exists: (p) => existsSync(p),
    mtimeMs: (p) => { try { return statSync(p).mtimeMs; } catch { return 0; } },
    listDir: (p) => { try { return readdirSync(p); } catch { return []; } },
    pidAlive: (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } },
    exec: (cmd, args) => execFileSync(cmd, args, { encoding: "utf8", timeout: 8000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] }),
    fetchJson: async (url) => {
      const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "trantor-canary" }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r.json();
    },
    appRead,
    knownProjects,
    checkoutFor,
  };
}

const xml = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]);

/** The daily launchd job. Node resolves at exec time through the PATH written here (#14646), so a
 *  Homebrew upgrade cannot strand the job on a deleted Cellar binary. */
export function canaryPlist({ script, busDir, home = homedir(), path = process.env.PATH || "", hour = 9, minute = 30 }) {
  const body = stableNodeExec(script, ["--daily"]);
  const env = { AGENT_BUS_DIR: busDir, HOME: home, PATH: path };
  const log = canaryPaths(busDir).log;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${CANARY_LABEL}</string>
<key>ProgramArguments</key><array><string>/bin/bash</string><string>-c</string><string>${xml(body)}</string></array>
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>
<key>RunAtLoad</key><false/>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

const STALE_MS = 36 * 3600e3;
const INSTALL_FIX = "trantor canary install   (daily launchd job that runs every docs/FEATURES.md probe)";

/** The doctor's rows for the canary: [{ level: ok|warn|note, message, fix? }]. */
export function canaryDoctorRows({ lastRun, installed, now = Date.now() }) {
  if (!lastRun?.ts || !Array.isArray(lastRun.results)) {
    return [installed
      ? { level: "note", message: "feature canary: installed, no run recorded yet (it runs daily at 09:30)" }
      : { level: "warn", message: "feature canary: never run on this machine, so a feature that goes dark stays silent", fix: INSTALL_FIX }];
  }
  const t = tally(lastRun.results);
  const when = `${dur(now - lastRun.ts)} ago`;
  const rows = [];
  if (now - lastRun.ts > STALE_MS) rows.push({ level: "warn", message: `feature canary: last run ${when}, the daily job has stopped running`, fix: installed ? `launchctl print gui/$(id -u)/${CANARY_LABEL}` : INSTALL_FIX });
  else if (!installed) rows.push({ level: "warn", message: "feature canary: no daily job installed; the last run was by hand", fix: INSTALL_FIX });
  if (lastRun.postError) rows.push({ level: "warn", message: `feature canary: the last run could not post its failures: ${lastRun.postError}`, fix: "trantor doctor   (check the hub and owner identity rows above)" });
  for (const r of lastRun.results.filter((x) => x.status === "fail")) {
    rows.push({ level: "warn", message: `feature canary: ${r.feature} [${r.id}] failed ${when}: ${r.detail}`, fix: "trantor canary   (re-runs every probe)" });
  }
  if (!t.fail) rows.push({ level: "ok", message: `feature canary: last run ${when}, ${t.pass} pass, ${t.skip} skip` });
  return rows;
}
