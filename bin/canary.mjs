#!/usr/bin/env node
// trantor canary — run every docs/FEATURES.md probe (#14655).
//   trantor canary [--json]      run the probes; read-only, writes nothing, posts nothing
//   trantor canary --daily       what launchd runs: also records the run and posts new failures once per episode
//   trantor canary install | uninstall | plist
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { busDir, resolveHub, knownProjects, checkoutFor, readConfig } from "../lib/project.mjs";
import { loadRegistry } from "../lib/canary/registry.mjs";
import {
  runCanary, tally, advanceEpisodes, episodeMessage, readEpisodes, recordRun,
  defaultContext, canaryPlist, CANARY_LABEL,
} from "../lib/canary/canary.mjs";
import { reloadLaunchAgent } from "../lib/launchd.mjs";

const SELF = fileURLToPath(import.meta.url);
const PROJECT = "trantor";
const args = process.argv.slice(2);
const cmd = args.find((a) => !a.startsWith("--")) || "run";
const JSON_MODE = args.includes("--json");
const DAILY = args.includes("--daily");
const PLIST_PATH = join(homedir(), "Library", "LaunchAgents", `${CANARY_LABEL}.plist`);

const launchctl = (argv) => execFileSync("launchctl", argv, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });

if (cmd === "plist") {
  process.stdout.write(canaryPlist({ script: SELF, busDir: busDir() }));
  process.exit(0);
}

if (cmd === "install") {
  if (process.platform !== "darwin") { console.error("trantor canary install: launchd is macOS-only; run `trantor canary --daily` from cron elsewhere"); process.exit(1); }
  mkdirSync(join(busDir(), "logs"), { recursive: true });
  mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
  writeFileSync(PLIST_PATH, canaryPlist({ script: SELF, busDir: busDir() }), { mode: 0o644 });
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

if (cmd !== "run") {
  console.error("usage: trantor canary [--json] [--daily] | install | uninstall | plist");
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
const rows = loadRegistry(process.env.TRANTOR_FEATURES_PATH || undefined);
const ctx = defaultContext({ busDir: bus, hub: resolveHub(PROJECT), knownProjects, checkoutFor, appRead });
const run = await runCanary({ rows, ctx });
const t = tally(run.results);

if (DAILY) {
  const step = advanceEpisodes(readEpisodes(bus), run);
  const text = episodeMessage(step, run);
  const record = { ...run, posted: [] };
  if (text) {
    try { await post(text); record.posted = step.announce.map((r) => r.id); }
    catch (error) {
      // Unannounced episodes stay closed, so tomorrow's run tries again instead of going quiet.
      for (const r of step.announce) delete step.episodes[r.id];
      record.postError = error.message;
      console.error(`canary: could not post: ${error.message}`);
    }
  }
  recordRun(bus, record, step.episodes);
}

if (JSON_MODE) {
  console.log(JSON.stringify({ ...run, ...t }, null, 2));
} else {
  const mark = { pass: "✓", fail: "✗", skip: "–" };
  console.log(`TRANTOR CANARY  ${new Date(run.ts).toISOString().slice(0, 16).replace("T", " ")} UTC\n`);
  for (const r of run.results) console.log(`  ${mark[r.status]} ${r.status.padEnd(4)} ${r.id.padEnd(24)} ${r.detail}`);
  console.log(`\n${t.pass} pass, ${t.fail} fail, ${t.skip} skip${existsSync(PLIST_PATH) ? "" : "   (no daily job: trantor canary install)"}`);
}
process.exit(DAILY ? 0 : t.fail ? 1 : 0);
