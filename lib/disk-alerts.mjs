import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALARM_SPACE_BYTES, DAY, diskSummary, fmtBytes } from "./disk.mjs";
import { fallbackOwnerSession } from "./balance-publish.mjs";
import { busDir, hostId, readConfig, resolveHubInfo } from "./project.mjs";
import { load } from "./identity.mjs";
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
  // #18948: percent warnings for the app's Inbox, once per episode — an episode ends when the
  // free fraction rises back above the threshold. Each names the three biggest owners.
  const freeFrac = report.totalBytes > 0 ? report.freeBytes / report.totalBytes : 1;
  const owners = folders.slice(0, 3).map(row => `${row.owner} ${fmtBytes(row.bytes)}`).join(", ");
  const share = `Disk space warning: ${(freeFrac * 100).toFixed(1)}% free (${fmtBytes(report.freeBytes)} of ${fmtBytes(report.totalBytes)}). Biggest owners — ${owners || "none measured"}`;
  const warn15 = freeFrac > 0.15 ? 0 : previous.warn15 ? previous.warn15 : now;
  const warn10 = freeFrac > 0.10 ? 0 : previous.warn10 ? previous.warn10 : now;
  const lines = [];
  if (freeFrac <= 0.10 && !previous.warn10) lines.push({ warning: true, text: share + ". Under 5% free, trantor run and simulator starts refuse." });
  else if (freeFrac <= 0.15 && !previous.warn15) lines.push({ warning: true, text: share });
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
  return { lines, next: { samples: samples.slice(-27), daily: daily ? now : previous.daily, alarm: alarm ? now : low ? previous.alarm : 0, warn15, warn10 } };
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

const refused = status => [401, 403, 409].includes(status);

// The hub knows only enrolled keys, so each is tried until one is accepted.
async function firstAccepted(signers, send) {
  let result = { ok: false, status: 0 };
  for (const identity of signers) {
    result = await send(identity);
    if (result.ok || !refused(result.status)) return { result, identity };
  }
  return { result };
}

// The duty seat may write to every project's lead, also where only one machine may lead, and an alarm from it
// doesn't read like the operator's own word. So its key goes first when this machine holds it.
async function senders(hub, identity, { signers, loadKey, request }) {
  try {
    const status = await request(hub + "/overseer/status", { identity, method: "GET", signal: AbortSignal.timeout(5000) });
    const { dutySession } = status.ok ? await status.json() : {};
    const duty = dutySession && loadKey(dutySession);
    if (duty?.privkey) return [duty, ...signers];
  } catch {}
  return signers;
}

async function deliverTo(hub, lines, { signers, loadKey, request, log }) {
  const { result: roster, identity } = await firstAccepted(signers, key =>
    request(hub + "/peers", { identity: key, method: "GET", signal: AbortSignal.timeout(5000) }));
  if (!roster.ok) throw new Error(roster.status ? "disk roster refused " + roster.status : "no enrolled key on this machine");
  const { peers } = await roster.json();
  const keys = await senders(hub, identity, { signers, loadKey, request });
  let failed = "";
  for (const line of lines) {
    for (const { session, project } of recipients(line, peers)) {
      const payload = { to: session, project, kind: line.summary ? "disk" : "alert", text: "Automatic message of the disk job on " + hostId() + ": " + line.text, wake: false };
      try {
        const { result } = await firstAccepted(keys, key => request(hub + "/send",
          { identity: key, payload: { from: key.name, ...payload }, signal: AbortSignal.timeout(5000) }));
        if (!result.ok) throw new Error("refused " + result.status);
      } catch (error) {
        failed = "disk delivery to " + session + " " + error.message;
        log(failed);
      }
    }
  }
  if (failed) throw new Error(failed);
}

export async function deliverNotices(lines, { hubs, signers, loadKey = load, request = sfetchJson, notify = notifyOperator, log = console.error }) {
  const tell = text => { try { notify(text); } catch (error) { log(error.message); } };
  for (const line of lines) {
    log(line.text);
    if (line.urgent) tell(line.text);
  }
  const unheard = [];
  for (const hub of hubs) {
    try { await deliverTo(hub, lines, { signers, loadKey, request, log }); }
    catch (error) {
      unheard.push(error.message);
      log("disk roster failed " + error.message);
    }
  }
  // One dead hub among several is an old pin; when no hub took them, somebody at this machine has to know.
  if (!unheard.length || unheard.length < [...hubs].length) return;
  const text = "Nobody on the bus hears the disk warnings of this machine: " + unheard[0]
    + ". Set ownerIdentity in " + join(busDir(), "config.json") + " to a key the hub knows.";
  log(text);
  tell(text);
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
  const signers = ["trantor-disk", fallbackOwnerSession({ config })].map(name => name && load(name)).filter(key => key?.privkey);
  await deliverNotices(lines, { hubs, signers });
}
