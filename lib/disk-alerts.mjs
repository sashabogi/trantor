import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALARM_SPACE_BYTES, DAY, diskSummary, fmtBytes } from "./disk.mjs";
import { busDir, readConfig, resolveHubInfo } from "./project.mjs";
import { loadOrCreate } from "./identity.mjs";
import { sfetchJson } from "./signed-fetch.mjs";

const HOUR = DAY / 24;
const GROWTH_LIMIT = 20 * 1024 ** 3;

export function diskNotices(report, results, previous = {}) {
  const now = Date.parse(report.generated);
  const folders = report.folders.filter(row => !row.partial && Number.isFinite(row.bytes))
    .sort((a, b) => b.bytes - a.bytes).slice(0, 2000);
  const samples = (previous.samples || []).filter(s => s.at < now && now - s.at < DAY + 2 * HOUR);
  const baseline = samples.find(s => now - s.at >= DAY);
  const growth = [];
  if (baseline) {
    for (const row of folders) {
      const before = baseline.sizes[row.path];
      if (!Number.isFinite(before)) continue;
      const delta = (row.bytes - before) * DAY / (now - baseline.at);
      if (delta > 0) growth.push({ ...row, delta });
    }
    growth.sort((a, b) => b.delta - a.delta);
  }
  const daily = !previous.daily || now - previous.daily >= DAY;
  const low = report.totalBytes > 0 && report.freeBytes < ALARM_SPACE_BYTES;
  const alarm = low && (!previous.alarm || now - previous.alarm >= 6 * HOUR);
  const lines = [];
  if (alarm) {
    const top = (growth.length ? growth : folders).slice(0, 3);
    const heading = growth.length ? "Top growers" : "Largest folders (no measured growth yet)";
    const detail = top.map(row => row.owner + " " + row.path + " " + (row.delta ? "+" + fmtBytes(row.delta) + "/day" : fmtBytes(row.bytes)));
    lines.push({ urgent: true, text: "Disk space low, " + fmtBytes(report.freeBytes) + " free. " + heading + " — " + (detail.join(", ") || "none measured") });
  }
  if (daily) {
    lines.push({ summary: true, text: diskSummary(report, results) + (baseline ? "" : "\nDaily growth baseline pending.") });
    for (const row of growth.filter(row => row.delta > GROWTH_LIMIT)) {
      lines.push({ owner: row.owner, text: row.path + " grew by " + fmtBytes(row.delta) + "/day (" + row.owner + ")" });
    }
  }
  samples.push({ at: now, sizes: Object.fromEntries(folders.map(row => [row.path, row.bytes])) });
  return { lines, next: { samples: samples.slice(-27), daily: daily ? now : previous.daily, alarm: alarm ? now : low ? previous.alarm : 0 } };
}

export function notifyOperator(text, run = spawnSync) {
  const appleScript = "on run argv\ndisplay notification (item 1 of argv) with title \"Trantor\"\nend run";
  const result = process.platform === "darwin"
    ? run("osascript", ["-e", appleScript, "--", text], { timeout: 4000 })
    : run("notify-send", ["Trantor", text], { timeout: 4000 });
  if (result.status !== 0) throw new Error("desktop notification unavailable");
}

export function recipients(line, peers) {
  const live = peers.filter(p => p.online === true && p.project && p.session);
  const orchestrators = live.filter(p => p.kind === "orch");
  if (!line.owner) return orchestrators;
  const direct = live.filter(p => p.session === line.owner);
  const project = line.owner.split(":").at(-1);
  return direct.length ? direct : orchestrators.filter(p => p.project === project);
}

export async function deliverNotices(lines, { hubs, identity, request = sfetchJson, notify = notifyOperator, log = console.error }) {
  for (const line of lines) {
    log(line.text);
    if (line.urgent) {
      try { notify(line.text); } catch (error) { log(error.message); }
    }
  }
  for (const hub of hubs) {
    try {
      const roster = await request(hub + "/peers", { identity, method: "GET", signal: AbortSignal.timeout(5000) });
      if (!roster.ok) throw new Error("disk roster refused " + roster.status);
      const { peers } = await roster.json();
      for (const line of lines) {
        for (const { session, project } of recipients(line, peers)) {
          const payload = { from: "trantor-disk", to: session, project, kind: line.summary ? "disk" : "alert", text: line.text, wake: false };
          try {
            const result = await request(hub + "/send", { identity, payload, signal: AbortSignal.timeout(5000) });
            if (!result.ok) log("disk delivery to " + session + " refused " + result.status);
          } catch (error) { log("disk delivery failed " + error.message); }
        }
      }
    } catch (error) { log("disk roster failed " + error.message); }
  }
}

export async function reportScheduledDisk(report, results) {
  const bus = busDir();
  const file = join(bus, "disk-growth.json");
  let previous = {};
  try { previous = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") console.error(error.message); }
  const { lines, next } = diskNotices(report, results, previous);
  mkdirSync(bus, { recursive: true });
  const tmp = file + "." + process.pid;
  writeFileSync(tmp, JSON.stringify(next), { mode: 0o600 });
  renameSync(tmp, file);
  if (!lines.length) return;
  const config = readConfig();
  const hubs = new Set([resolveHubInfo("trantor").url, ...Object.values(config.hubs || {})]);
  await deliverNotices(lines, { hubs, identity: loadOrCreate("trantor-disk", "agent") });
}
