#!/usr/bin/env node
import { serviceSpec } from "../lib/service-catalog.mjs";
// trantor canary — run every lib/canary/registry-data.json probe (#14655).
//   trantor canary [--json] [--daily]   probes and records the run; --daily also posts new failures
//   trantor canary install | uninstall | plist | check | attach <path…> | brief   (#14670: lib/canary/registry-data.json)
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { busDir, resolveHub, knownProjects, checkoutFor, readConfig } from "../lib/project.mjs";
import { loadRegistry, validateRegistry, registryHash, attachProbes } from "../lib/canary/registry.mjs";
import { PROBES } from "../lib/canary/probes.mjs";
import {
  runCanary, tally, advanceEpisodes, markDelivered, episodeMessage, readEpisodes, readLastRun, readRecovered,
  mergeRecoveries, recordRun, regressionBrief, defaultContext, canaryPlist, canaryLauncherBody, CANARY_LABEL,
} from "../lib/canary/canary.mjs";
import { reloadLaunchAgent, writeServiceLauncher } from "../lib/launchd.mjs";

import { requireOwnerAccount } from "../lib/identity.mjs";
try { requireOwnerAccount(); }
catch (error) { console.error(error.message); process.exit(1); }

const SELF = fileURLToPath(import.meta.url);
const PROJECT = "trantor";
const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith("--")) || "run";
const JSON_MODE = args.includes("--json");
const DAILY = args.includes("--daily");
const PLIST_PATH = join(homedir(), "Library", "LaunchAgents", `${serviceSpec("canary").label}.plist`);

const launchctl = (argv) => execFileSync("launchctl", argv, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

if (cmd === "plist") {
  // #15497: the plist points at the named launcher, so print-command must write it too — a
  // manually piped plist without its launcher would leave the daily job broken.
  writeServiceLauncher({ bus: busDir(), name: "trantor-canary", body: canaryLauncherBody(SELF) });
  process.stdout.write(canaryPlist({ busDir: busDir() }));
  process.exit(0);
}

if (cmd === "install") {
  if (process.platform !== "darwin") { console.error("trantor canary install: launchd is macOS-only; run `trantor canary --daily` from cron elsewhere"); process.exit(1); }
  mkdirSync(join(busDir(), "logs"), { recursive: true });
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  // #15497: named launcher so Login Items shows "trantor-canary"; a reinstall replaces it.
  writeServiceLauncher({ bus: busDir(), name: "trantor-canary", body: canaryLauncherBody(SELF) });
  writeFileSync(PLIST_PATH, canaryPlist({ busDir: busDir() }), { mode: 0o644 });
  // #14661: reload through bootout-wait-bootstrap; a failed bootstrap is an error, not a stack.
  const reloaded = reloadLaunchAgent({ label: CANARY_LABEL, plist: PLIST_PATH, domain: `gui/${process.getuid()}` });
  if (!reloaded.ok) { console.error(reloaded.error); process.exit(1); }
  console.log(`installed: ${PLIST_PATH}\nruns every day at 09:30; failures post to the ${PROJECT} lane and the app once per episode`);
  process.exit(0);
}

if (cmd === "uninstall") {
  try { launchctl(["bootout", `gui/${process.getuid()}/${CANARY_LABEL}`]); } catch { /* already stopped */ }
  rmSync(PLIST_PATH, { force: true });
  console.log(`${CANARY_LABEL} removed`);
  process.exit(0);
}

const rows = loadRegistry(process.env.TRANTOR_FEATURES_PATH || undefined);
const valid = validateRegistry(rows, PROBES);

if (cmd === "check") {
  const hash = registryHash(rows);
  if (JSON_MODE) console.log(JSON.stringify({ ...valid, registryHash: hash, rows: rows.length, mapped: rows.filter((r) => r.mapped).length }, null, 2));
  else {
    for (const e of valid.errors) console.log(`  ✗ ${e}`);
    console.log(`${rows.length} features, ${rows.filter((r) => r.mapped).length} mapped, registry ${hash.slice(0, 12)}${valid.ok ? ", mappings valid" : `, ${valid.errors.length} malformed`}`);
  }
  process.exit(valid.ok ? 0 : 1);
}

if (cmd === "attach") {
  const at = args.indexOf("--features");
  const featureArg = at >= 0 ? args[at + 1] || "" : "";
  const claims = args.slice(1).filter((a, i, all) => !a.startsWith("--") && all[i - 1] !== "--features");
  const out = attachProbes({ rows, claims, declaredFeatures: featureArg.split(",").map((s) => s.trim()).filter(Boolean) });
  if (JSON_MODE) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(out.probeIds.length ? `required probes: ${out.probeIds.map((p) => `${p} (${out.hosts[p]})`).join(", ")}` : "required probes: none");
    console.log(`features: ${out.features.join(", ") || "none"}   registry ${out.registryHash.slice(0, 12)}`);
    for (const p of out.problems) console.log(`  ✗ ${p}`);
  }
  process.exit(out.ok && valid.ok ? 0 : 1);
}

if (cmd === "brief") {
  const lines = regressionBrief({ episodes: readEpisodes(busDir()), lastRun: readLastRun(busDir()) });
  console.log(lines.length ? lines.join("\n") : "no open regressions");
  process.exit(0);
}

if (cmd !== "run") {
  console.error("usage: trantor canary [--json] [--daily] | check | attach <path…> | brief | install | uninstall | plist");
  process.exit(2);
}

async function appRead() {
  const { appRead: read } = await import("../lib/app-screenshot.mjs");
  return read({ window: "main", project: "" });
}

// Owner identity, not a fresh agent key: the hub enforces enrollment, and a message to the owner is
// what raises the app's notification (shared/notify.ts), while the broadcast lands in the lane.
async function post(text) {
  const cfg = readConfig();
  const owner = String(cfg.ownerIdentity || "");
  if (!owner) throw new Error("no ownerIdentity in ~/.agent-bus/config.json to sign with");
  const { loadOrCreate } = await import("../lib/identity.mjs");
  const { sfetchJson } = await import("../lib/signed-fetch.mjs");
  const identity = loadOrCreate(owner, "human");
  if (!identity) throw new Error(`owner identity ${owner} has no usable key on this machine`);
  const hub = resolveHub(PROJECT);
  for (const to of ["all", owner]) {
    const r = await sfetchJson(`${hub}/send`, { payload: { from: owner, to, project: PROJECT, kind: "canary", text, wake: false }, identity, signal: AbortSignal.timeout(10000) });
    if (!r?.ok) throw new Error(`hub refused the canary message to ${to} (HTTP ${r?.status ?? "?"})`);
  }
}

const bus = busDir();
const ctx = defaultContext({ busDir: bus, hub: resolveHub(PROJECT), knownProjects, checkoutFor, appRead });
const run = await runCanary({ rows, ctx });
if (!valid.ok) {
  run.results.push({ id: "registry", probeId: "registry", host: "any", feature: "lib/canary/registry-data.json mappings", status: "fail", detail: valid.errors.join("; ") });
}
const t = tally(run.results);

// #15981: every run records for the doctor and closes what passes again; only --daily posts, so
// dailyTs carries the scheduled job's own clock across a run by hand.
const previous = readLastRun(bus);
const step = advanceEpisodes(readEpisodes(bus), run, { posts: DAILY });
const text = DAILY ? episodeMessage(step, run) : "";
const record = { ...run, posted: [], registryHash: registryHash(rows), dailyTs: DAILY ? run.ts : previous?.dailyTs ?? previous?.ts ?? 0 };
const ids = step.announce.map((r) => r.id);
let episodes = step.episodes;
if (text) {
  try { await post(text); record.posted = ids; episodes = markDelivered(episodes, ids, true); }
  catch (error) {
    // #14670: the episode stays open marked undelivered, so the next run announces it again and the
    // brief shows the alert never landed, instead of the failure going quiet.
    episodes = markDelivered(episodes, ids, false, error.message);
    record.postError = error.message;
    console.error(`canary: could not post: ${error.message}`);
  }
}
recordRun(bus, record, episodes, mergeRecoveries(readRecovered(bus), step.recovered, run.ts));

if (JSON_MODE) {
  console.log(JSON.stringify({ ...run, ...t }, null, 2));
} else {
  const mark = { pass: "✓", fail: "✗", skip: "–" };
  console.log(`TRANTOR CANARY  ${new Date(run.ts).toISOString().slice(0, 16).replace("T", " ")} UTC\n`);
  for (const r of run.results) console.log(`  ${mark[r.status]} ${r.status.padEnd(4)} ${r.id.padEnd(24)} ${r.detail}`);
  console.log(`\n${t.pass} pass, ${t.fail} fail, ${t.skip} skip${existsSync(PLIST_PATH) ? "" : "   (no daily job: trantor canary install)"}`);
}
process.exit(DAILY ? 0 : t.fail ? 1 : 0);
