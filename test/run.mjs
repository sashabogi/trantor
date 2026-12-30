#!/usr/bin/env node
// Discover isolated suites, run them with bounded concurrency, and report quarantine separately.
import { spawnSync } from "node:child_process";
import { readdirSync, statSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";import { fileURLToPath } from "node:url";
import { testIdentityFiles } from "./lib/identity-files.mjs";
import { userInfo } from "node:os";
import { DRILL_IDENTITY_VARS } from "./drill-env.mjs";
import { realHerdrSocket } from "./lib/herdr-stub.mjs";
import { NO_LIST } from "../bin/leak-guard.mjs";
import { caseGate } from "../lib/case-gate.mjs";
import { longestFirst, readTimes, saveTimes, timesPath } from "./lib/suite-times.mjs";
import { runSuite, stopSuitesOnSignal } from "./lib/suite-process.mjs";
import { stress, stressOptions, stressSuite } from "./lib/suite-stress.mjs";

const REAL_HOME = userInfo().homedir;
const realKeys = join(REAL_HOME, ".agent-bus", "keys");
const keysBefore = testIdentityFiles(realKeys);

const ROOT = fileURLToPath(new URL("..", import.meta.url));
process.chdir(ROOT);

// ---- 1. the runner must not lend its own identity to any suite ----
// #13922: stamp the box's LIVE herdr socket BEFORE the scrub — a suite child's temp HOME can no
// longer discover it, but the fail-closed gate (test/lib/herdr-stub.mjs) needs the reference to
// abort any test env that would still resolve herdr to the real server.
process.env.TRANTOR_TEST_HERDR_REAL_SOCK = realHerdrSocket();
for (const k of DRILL_IDENTITY_VARS) delete process.env[k];

const argv = process.argv.slice(2);
const flag = (name) => {
  const at = argv.indexOf(name);
  return at > -1 ? argv[at + 1] : null;
};
const LIST = argv.includes("--list");
const ONLY = flag("--only");
const STRESS = flag("--stress");
// 240s: the slowest suite measured (test-wake-policy, 107 checks with real-hub + drill legs) runs
// 150.65s ALONE — the old 150s default killed it at the bound before its own finish line, load or
// no load (#9832 red 1: exit=null TIMEOUT 150.0s, green 107/107 standalone 3 minutes later).
const TIMEOUT_MS = Number(flag("--timeout") || process.env.RUN_SUITE_TIMEOUT_MS || 240_000);
const CONCURRENCY = Number(flag("--concurrency") || process.env.RUN_SUITE_CONCURRENCY || 6);
const QUARANTINE_DIR = join(ROOT, "test", "quarantine");

// ---- 2. repository case gate and paid-off lint surface ----
if (!LIST) {
  try {
    const issues = caseGate({ cwd: ROOT });
    if (issues.length) {
      console.error(issues.join("\n"));
      console.error(`\ncase-gate FAILED: ${issues.length} case-sensitivity error(s) — suite not started.`);
      process.exit(1);
    }
    console.log("case-gate: clean (tracked paths and relative imports).");
  } catch (error) {
    console.error(`case-gate could not run: ${error.message}`);
    process.exit(2);
  }
  const gate = spawnSync(process.execPath, [join("bin", "slop-gate.mjs"), "--surface", "desktop/src"], { stdio: "inherit" });
  if (gate.status !== 0) {
    console.error("\nslop-gate (desktop/src surface) FAILED — suite not started.");
    process.exit(gate.status ?? 1);
  }
}

// ---- discovery ----
function discover() {
  const suites = [];
  for (const sub of readdirSync(join(ROOT, "test"))) {
    const subPath = join(ROOT, "test", sub);
    if (sub === "quarantine" || !statSync(subPath).isDirectory()) continue;
    for (const f of readdirSync(subPath)) {
      if (f === "test.mjs" || /^test-[\w.-]+\.(mjs|sh)$/.test(f)) suites.push({ rel: `test/${sub}/${f}`, lane: "gate" });
    }
  }
  if (existsSync(QUARANTINE_DIR)) {
    for (const sub of readdirSync(QUARANTINE_DIR)) {
      const subPath = join(QUARANTINE_DIR, sub);
      if (sub === "MANIFEST.json" || !statSync(subPath).isDirectory()) continue;
      for (const f of readdirSync(subPath)) {
        if (/^test-[\w.-]+\.(mjs|sh)$/.test(f)) suites.push({ rel: `test/quarantine/${sub}/${f}`, lane: "quarantine" });
      }
    }
  }
  suites.push(
    { rel: "desktop-build-gate", lane: "gate", cmd: ["node", ["bin/desktop-build-gate.mjs"]], timeoutMs: 900_000,
      env: { CARGO_HOME: join(REAL_HOME, ".cargo"), RUSTUP_HOME: join(REAL_HOME, ".rustup") } },
    // 3600 desktop tests take about 10 minutes on GitHub's Mac beside the build gate; at 600s each run ended in a full second try.
    { rel: "desktop-vitest", lane: "gate", cmd: ["npm", ["--prefix", "desktop", "run", "test", "--silent"]], timeoutMs: 900_000, needs: "vitest" },
    // #14748: vitest does not typecheck and the build gate is cargo only, so a TS error reached wave7 green.
    { rel: "desktop-tsc", lane: "gate", cmd: ["npx", ["--prefix", "desktop", "tsc", "--noEmit", "-p", "desktop"]], timeoutMs: 300_000, needs: "typescript" },
    { rel: "routing-py", lane: "gate", cmd: ["python3", ["engine/test-routing.py"]] },
    // #15155: the whole tracked tree stays free of private details; named release/ so the release lane runs it.
    { rel: "release/leak-guard", lane: "gate", cmd: ["node", ["bin/leak-guard.mjs", "--all"]],
      // #18936: a suite gets an empty home, where the guard finds no private list and passes on less.
      env: { TRANTOR_LEAK_DENY: process.env.TRANTOR_LEAK_DENY || join(REAL_HOME, ".agent-bus", "leak-deny.txt") }, tell: NO_LIST },
  );
  suites.sort((a, b) => a.rel.localeCompare(b.rel));
  return suites;
}

const suites = discover();

// quarantine manifest must be exact: every lane file has a current entry, every entry has a file
const manifestPath = join(QUARANTINE_DIR, "MANIFEST.json");
const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, "utf8")) : { entries: [] };
const laneFiles = suites.filter(s => s.lane === "quarantine").map(s => s.rel);
const stray = laneFiles.filter(f => !manifest.entries.some(e => e.suite.endsWith(f.split("/").pop())));
const ghosted = manifest.entries.filter(e => !existsSync(join(ROOT, "test", e.suite)));
if (stray.length || ghosted.length) {
  console.error("test/quarantine lane is inconsistent (fix before shipping):");
  for (const f of stray) console.error(`  - test/${f}: quarantined file has NO manifest entry (add card + expiry)`);
  for (const e of ghosted) console.error(`  - ${e.suite}: manifest entry has NO file (fix or remove)`);
  process.exit(1);
}
const today = new Date().toISOString().slice(0, 10);
const entryFor = (rel) => manifest.entries.find(e => e.suite.endsWith(rel.split("/").pop()));
const expired = (e) => !e || !e.expires || e.expires < today;

if (LIST) {
  for (const s of suites) {
    const e = entryFor(s.rel);
    console.log(`${s.lane === "quarantine" ? (expired(e) ? "quarantine-EXPIRED" : "quarantine") : "gate       "}  ${s.rel}${e ? `  (card #${e.card}, expires ${e.expires})` : ""}`);
  }
  process.exit(0);
}

let selected = ONLY ? suites.filter(s => s.rel.includes(ONLY)) : suites;
if (!selected.length) { console.error(`no suite matches --only ${ONLY}`); process.exit(1); }
let stressed = null;
if (argv.includes("--stress")) {
  try { stressed = { suite: stressSuite(suites, STRESS || ""), options: stressOptions(flag) }; }
  catch (error) { console.error(error.message); process.exit(1); }
  selected = [stressed.suite];
}

const heavy = !!stressed || !ONLY || selected.some(s => s.rel === "desktop-vitest");
if (heavy && process.env.TRANTOR_HEAVY_GATE_HELD !== "1") {
  const gated = spawnSync(process.execPath, [join(ROOT, "bin", "heavy-gate.mjs"), "--", process.execPath, fileURLToPath(import.meta.url), ...argv], { stdio: "inherit" });
  process.exit(gated.status ?? 1);
}

// ---- 3. run in parallel, longest first, per-suite timeout, process-group kill ----
stopSuitesOnSignal();
// Preserve failed assertion lines (and real TAP not ok result lines, never quoted text) so retries do not hide them.
const failLines = (out) => {
  const lines = out.split("\n");
  let yamlEnd = null;
  return lines.filter((l, i) => {
    if (yamlEnd) {
      if (yamlEnd.test(l)) yamlEnd = null;
      return /✗|\bFAIL\b/.test(l);
    }
    const fence = /^(\s*)---\s*$/.exec(l);
    if (fence) { yamlEnd = new RegExp(`^\\s{${fence[1].length}}\\.\\.\\.\\s*$`); return false; }
    if (/✗|\bFAIL\b/.test(l)) return true;
    const tap = /^(\s*)not ok \d+\b/.exec(l);
    if (!tap || /#\s*(?:todo|skip)\b/i.test(l)) return false;
    const diag = /^(\s*)---\s*$/.exec(lines[i + 1] || "");
    return !!diag && diag[1].length === tap[1].length + 2;
  });
};
const printFlagged = (lines, indent = "    | ") => {
  if (!lines.length) return;
  console.log(lines.slice(0, 20).map((l) => `${indent}${l}`).join("\n") + (lines.length > 20 ? `\n${indent}… ${lines.length - 20} more` : ""));
};
function printRed(r) {
  if (r.missing) return console.log(`  ${r.missing}`);
  const flagged = failLines(r.out);
  if (flagged.length) {
    console.log(`  this run flagged ${flagged.length} line(s):`);
    printFlagged(flagged, "    | ");
  }
  console.log(r.out.split("\n").slice(-40).join("\n"));
}
const run = (s) => runSuite(s, { root: ROOT, timeoutMs: TIMEOUT_MS });
run.timeoutMs = TIMEOUT_MS;

function exitWith(ok, lastLine) {
  const keysAfter = testIdentityFiles(realKeys);
  const keysUnchanged = JSON.stringify(keysBefore) === JSON.stringify(keysAfter);
  console.log(`real test-identity files: ${keysBefore.length} before, ${keysAfter.length} after — ${keysUnchanged ? "unchanged" : "CHANGED"}`);
  if (lastLine) console.log(lastLine);
  process.exit(ok && keysUnchanged ? 0 : 1);
}

if (stressed) exitWith(await stress(stressed.suite, stressed.options, run, printRed));

const queue = longestFirst(selected, readTimes(timesPath(ROOT)));
const results = [], again = [];
async function worker() {
  while (queue.length) {
    const s = queue.shift();
    process.stdout.write(`  … ${s.rel}\n`);
    const r = await run(s);
    if (s.lane === "gate" && r.code !== 0 && !r.missing) again.push({ s, first: r });
    else results.push(r);
  }
}
// One retry for a red GATE suite (#6447), after all others and alone: beside the desktop builds the
// second try met the same load as the first and said nothing (#17931). A real red fails twice and
// still gates; quarantine suites don't retry (their red is reported only).
async function secondTry({ s, first }) {
  console.log(`  ↻ retry ${s.rel} (first run exit=${first.code}${first.timedOut ? " TIMEOUT" : ""})`);
  const firstFailLines = failLines(first.out);
  if (firstFailLines.length) {
    console.log(`  first run flagged ${firstFailLines.length} line(s):`);
    printFlagged(firstFailLines);
  }
  results.push({ ...await run(s), retried: true, firstFailLines });
}
console.log(`\n# trantor suite: ${selected.length} suites, concurrency ${CONCURRENCY}, timeout ${TIMEOUT_MS / 1000}s\n`);
await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length) }, worker));
for (const red of again) await secondTry(red);
saveTimes(timesPath(ROOT), results);

// ---- 4. report ----
const lane = (r) => {
  if (r.lane === "gate") return "gate";
  return expired(entryFor(r.rel)) ? "quarantine-EXPIRED" : "quarantine";
};
const failed = results.filter(r => r.code !== 0);
const gateRed = failed.filter(r => lane(r) !== "quarantine");
const quarRed = failed.filter(r => lane(r) === "quarantine");
const expiredGreen = results.filter(r => r.code === 0 && lane(r) === "quarantine-EXPIRED");

for (const r of failed) {
  console.log(`\n✗ ${r.rel} [${lane(r)}] exit=${r.code}${r.timedOut ? " TIMEOUT" : ""} (${(r.ms / 1000).toFixed(1)}s)`);
  if (r.retried && r.firstFailLines?.length) {
    console.log(`  first run flagged ${r.firstFailLines.length} line(s):`);
    printFlagged(r.firstFailLines, "    | ");
  }
  printRed(r);
}
for (const r of expiredGreen) console.log(`\n⚠ ${r.rel}: quarantine entry EXPIRED (card #${entryFor(r.rel).card}, was ${entryFor(r.rel).expires}) and the suite is GREEN — fix the drill back into the gate or drop the entry.`);
if (quarRed.length) console.log(`\nquarantine lane (reported, not gating): ${quarRed.map(r => r.rel).join(", ")}`);

const slowest = [...results].sort((a, b) => b.ms - a.ms).slice(0, 5);
console.log(`\n${results.length} suites: ${results.length - failed.length} green, ${gateRed.length} red (gate), ${quarRed.length} red (quarantine) — slowest: ${slowest.map(r => `${r.rel.split("/").pop()} ${(r.ms / 1000).toFixed(1)}s`).join(", ")}`);
// Green output stays hidden, except a line that says how much a green covers.
for (const r of results) if (r.tell && r.out?.includes(r.tell)) console.log(`\n⚠ ${r.rel}: ${r.tell}`);
const second = results.filter(r => r.retried && r.code === 0).map(r => r.rel).sort();
exitWith(!gateRed.length, second.length ? `passed on the second try (${second.length}): ${second.join(", ")}` : "");
