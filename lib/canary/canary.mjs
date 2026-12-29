import { serviceSpec } from "../service-catalog.mjs";
// #14655: the canary runs every lib/canary/registry-data.json probe; every run records itself for the
// doctor, and --daily posts a failing feature once per episode (first failure only, until it passes again).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { programArgumentsXml, serviceLauncherPath } from "../launchd.mjs";
import { stableNodeExec } from "../launch-node.mjs";
import { PROBES } from "./probes.mjs";

export const CANARY_LABEL = serviceSpec("canary").label;
export const PROBE_TIMEOUT_MS = 20000;
const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const canaryPaths = (busDir) => ({
  dir: join(busDir, "canary"),
  lastRun: join(busDir, "canary", "last-run.json"),
  episodes: join(busDir, "canary", "episodes.json"),
  recovered: join(busDir, "canary", "recovered.json"),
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
    const probeId = row.probeId || row.id;
    const probe = probes[probeId];
    let result;
    if (!probe) result = { status: "fail", detail: `lib/canary/registry-data.json names ${probeId} but lib/canary/probes.mjs has no probe for it` };
    else {
      try { result = await withTimeout(Promise.resolve().then(() => probe(ctx)), timeoutMs, row.id); }
      catch (error) { result = { status: "fail", detail: `probe crashed: ${error.message}` }; }
      if (!["pass", "fail", "skip"].includes(result?.status)) result = { status: "fail", detail: "probe returned no status" };
    }
    results.push({ id: row.id, probeId, host: row.host || "any", feature: row.feature, status: result.status, detail: String(result.detail || "") });
  }
  return { ts: ctx.now, results };
}

export const tally = (results) => ({
  pass: results.filter((r) => r.status === "pass").length,
  fail: results.filter((r) => r.status === "fail").length,
  skip: results.filter((r) => r.status === "skip").length,
});

/** Episodes: a new failure opens one and is announced, a repeat updates it quietly, a pass closes it,
 *  a skip changes nothing. #14670: an undelivered announcement (delivered false) is retried next run.
 *  #15981: a run that posts nothing (by hand) opens its episode with the announcement still pending. */
export function advanceEpisodes(previous, run, { posts = true } = {}) {
  const episodes = { ...(previous || {}) };
  const announce = [], recovered = [];
  for (const r of run.results) {
    const open = episodes[r.id];
    if (r.status === "fail" && !open) {
      episodes[r.id] = { since: run.ts, lastFailTs: run.ts, failures: 1, feature: r.feature, detail: r.detail, delivered: posts ? null : false };
      announce.push(r);
    } else if (r.status === "fail") {
      episodes[r.id] = { ...open, lastFailTs: run.ts, failures: (open.failures || 1) + 1, feature: r.feature, detail: r.detail };
      if (open.delivered === false) announce.push(r);
    } else if (r.status === "pass" && open) { delete episodes[r.id]; recovered.push({ ...r, since: open.since, recoveredAt: run.ts }); }
  }
  return { episodes, announce, recovered };
}

/** After the post attempt: stamps each announced episode delivered true or false. */
export function markDelivered(episodes, ids, delivered, error = "") {
  const out = { ...episodes };
  for (const id of ids) {
    if (!out[id]) continue;
    const { deliveryError: _drop, ...rest } = out[id];
    out[id] = delivered ? { ...rest, delivered } : { ...rest, delivered, deliveryError: error };
  }
  return out;
}

export const PROBE_RESULTS = ["pass", "fail", "skip"];

/** The signed payload a registered canary identity posts to the hub's canary-report route
 *  (TDD §7.1). It reports one probe on one host for one artifact; it never grants acceptance. */
export function probeReport({ registryHash, result, host, artifactSha, now, evidenceRef = "" }) {
  return {
    registryHash, probeId: result.probeId || result.id, host: host || result.host || "any",
    artifactSha, result: result.status, observedAtMs: now, evidenceRef: String(evidenceRef || result.detail || "").slice(0, 500),
  };
}

/** Rejects a report the hub must not store: missing fields, an unknown result, or a probe the
 *  current registry does not name. */
export function validateProbeReport(report, rows) {
  const errors = [];
  for (const k of ["registryHash", "probeId", "host", "artifactSha"]) if (!String(report?.[k] ?? "").trim()) errors.push(`${k} is required`);
  if (!PROBE_RESULTS.includes(report?.result)) errors.push(`result must be pass, fail or skip`);
  if (!Number.isFinite(report?.observedAtMs) || report.observedAtMs <= 0) errors.push("observedAtMs must be a timestamp");
  if (report?.probeId && rows && !rows.some((r) => (r.probeId || r.id) === report.probeId)) errors.push(`probe ${report.probeId} is not in lib/canary/registry-data.json`);
  return { ok: errors.length === 0, errors };
}

/** Open regressions in brief order: first failure first, then feature id. */
export function openRegressions(episodes) {
  return Object.entries(episodes || {})
    .map(([id, e]) => ({ id, ...e }))
    .sort((a, b) => (a.since - b.since) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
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
  lines.push("Run trantor canary to re-check; lib/canary/registry-data.json says what each probe reads.");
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
export const readRecovered = (busDir) => readJson(canaryPaths(busDir).recovered) || [];
export function recordRun(busDir, run, episodes, recovered = []) {
  const paths = canaryPaths(busDir);
  writeJson(paths.lastRun, run);
  writeJson(paths.episodes, episodes);
  writeJson(paths.recovered, recovered);
}

/** The real-machine context the probes read through. Everything is a read: files, exec of read-only
 *  commands, GET requests, and the app's read socket. */
export function defaultContext({ busDir, hub, knownProjects, checkoutFor, appRead, now = Date.now(), env = process.env }) {
  const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
  return {
    home: env.HOME || homedir(),
    root: ROOT,
    node: process.execPath,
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

/** What the trantor-canary launcher runs: the daily canary, node resolved at exec time. */
export const canaryLauncherBody = (script) => stableNodeExec(script, ["--daily"]);

/** The daily launchd job. #15497: it execs <bus>/launchers/trantor-canary so Login Items names
 *  it; the PATH written here is what the launcher's `command -v node` searches (#14646). */

export function canaryPlist({ busDir, home = homedir(), path = process.env.PATH || "", hour = 9, minute = 30,
  launcher = serviceLauncherPath(busDir, "trantor-canary") }) {
  const env = { AGENT_BUS_DIR: busDir, HOME: home, PATH: path };
  const log = canaryPaths(busDir).log;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${CANARY_LABEL}</string>
${programArgumentsXml(launcher)}
<key>EnvironmentVariables</key><dict>${Object.entries(env).map(([k, v]) => `<key>${k}</key><string>${xml(v)}</string>`).join("")}</dict>
<key>StartCalendarInterval</key><dict><key>Hour</key><integer>${hour}</integer><key>Minute</key><integer>${minute}</integer></dict>
<key>RunAtLoad</key><false/>
<key>StandardOutPath</key><string>${xml(log)}</string>
<key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}

const STALE_MS = 36 * 3600e3;
const INSTALL_FIX = "trantor canary install   (daily launchd job that runs every lib/canary/registry-data.json probe)";

/** How long a recovery stays a quiet doctor line after a probe passes again. */
export const RECOVERED_WINDOW_MS = 24 * 3600e3;

/** Accumulates the recoveries the doctor shows: previous ones still within the window, plus this
 *  run's recoveries, one entry per probe, oldest first. Old recoveries are dropped. */
export function mergeRecoveries(previous, recovered, now) {
  const byId = new Map();
  for (const rec of Array.isArray(previous) ? previous : []) {
    const at = Number(rec?.recoveredAt) || 0;
    if (at && now - at <= RECOVERED_WINDOW_MS) byId.set(String(rec.id), rec);
  }
  for (const rec of Array.isArray(recovered) ? recovered : []) {
    byId.set(String(rec.id), { id: rec.id, feature: rec.feature, recoveredAt: Number(rec.recoveredAt) || now });
  }
  return [...byId.values()].sort((a, b) => (Number(a.recoveredAt) || 0) - (Number(b.recoveredAt) || 0));
}

/** The doctor's rows for the canary: [{ level: ok|warn|note, message, fix? }]. */
export function canaryDoctorRows({ lastRun, episodes = null, recovered = [], installed, now = Date.now() }) {
  if (!lastRun?.ts || !Array.isArray(lastRun.results)) {
    return [installed
      ? { level: "note", message: "feature canary: installed, no run recorded yet (it runs daily at 09:30)" }
      : { level: "warn", message: "feature canary: never run on this machine, so a feature that goes dark stays silent", fix: INSTALL_FIX }];
  }
  const t = tally(lastRun.results);
  const when = `${dur(now - lastRun.ts)} ago`;
  const dailyTs = dailyRunTs(lastRun);
  const rows = [];
  // #15981: a run by hand refreshes the results, not the daily job's clock.
  if (dailyTs && now - dailyTs > STALE_MS) rows.push({ level: "warn", message: `feature canary: ${dailyTs === lastRun.ts ? "last run" : "last daily run"} ${dur(now - dailyTs)} ago, the daily job has stopped running`, fix: installed ? `launchctl print gui/$(id -u)/${CANARY_LABEL}` : INSTALL_FIX });
  else if (!installed) rows.push({ level: "warn", message: "feature canary: no daily job installed; the last run was by hand", fix: INSTALL_FIX });
  else if (!dailyTs) rows.push({ level: "note", message: "feature canary: the daily job has not run yet (it runs daily at 09:30)" });
  // An alert that never landed stays a warning until a later run delivers it or the probe passes again.
  const undelivered = Object.values(episodes || {}).filter((e) => e?.delivered === false);
  if (lastRun.postError) rows.push({ level: "warn", message: `feature canary: the last run could not post its failures: ${lastRun.postError}`, fix: "trantor doctor   (check the hub and owner identity rows above)" });
  else if (episodes !== null && undelivered.length) rows.push({ level: "warn", message: `feature canary: the alert for ${undelivered.length} failing feature${undelivered.length === 1 ? "" : "s"} never landed: ${undelivered[0].deliveryError || "it was not posted"}`, fix: "trantor canary --daily   (posts the pending alert once the hub accepts it)" });
  // A failure is red only while it is still failing: with the open-regression state at hand a probe
  // whose episode has closed (a later run passed) drops out; without it every last-run failure counts.
  const open = episodes === null ? null : new Set(Object.keys(episodes || {}));
  for (const r of lastRun.results.filter((x) => x.status === "fail")) {
    if (open && !open.has(r.id)) continue;
    rows.push({ level: "warn", message: `feature canary: ${r.feature} [${r.id}] failed ${when}: ${r.detail}`, fix: "trantor canary   (re-runs every probe)" });
  }
  for (const rec of Array.isArray(recovered) ? recovered : []) {
    const at = Number(rec?.recoveredAt) || 0;
    if (at && now - at <= RECOVERED_WINDOW_MS) rows.push({ level: "note", message: `feature canary: ${rec.feature || rec.id} [${rec.id}] recovered ${dur(now - at)} ago` });
  }
  if (!t.fail) rows.push({ level: "ok", message: `feature canary: last run ${when}, ${t.pass} pass, ${t.skip} skip` });
  return rows;
}

/** When the scheduled job last ran: dailyTs on a record written since #15981, else the run itself
 *  (only the daily job used to record), else never (0). */
export const dailyRunTs = (lastRun) => lastRun?.dailyTs === undefined ? lastRun?.ts || 0 : Number(lastRun.dailyTs) || 0;

/** The lines the shared brief renders before capacity and plan: every open regression, oldest first,
 *  and a stale or missing daily run as an incident of its own. Empty when there is nothing open. */
export function regressionBrief({ episodes, lastRun, now = Date.now() }) {
  const lines = [];
  for (const e of openRegressions(episodes)) {
    const tail = e.delivered === false ? `, alert not delivered${e.deliveryError ? ` (${e.deliveryError})` : ""}` : "";
    lines.push(`REGRESSION ${e.feature || e.id} [${e.id}] failing ${dur(now - e.since)}, ${e.failures || 1} run${(e.failures || 1) === 1 ? "" : "s"}${tail}: ${e.detail || "no detail"}`);
  }
  const dailyTs = dailyRunTs(lastRun);
  if (!dailyTs) lines.push("INCIDENT feature canary has no recorded daily run, so a feature that goes dark stays silent");
  else if (now - dailyTs > STALE_MS) lines.push(`INCIDENT feature canary last ran ${dur(now - dailyTs)} ago, the daily job has stopped running`);
  return lines;
}
