#!/usr/bin/env node
// #14653: the `trantor capacity` CLI against a real (auth-off) test hub — the happy path renders
// every section from GET /capacity, --json round-trips the ledger, and a dead hub degrades to
// LOCAL-BALANCES-ONLY output with a zero exit. Hermetic: temp home (no profile, no keychain), a
// stub PATH so no provider binary is probed, no provider network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const outDir = join(ROOT, ".agent-bus-out");
mkdirSync(outDir, { recursive: true });

let passed = 0;
const ok = (condition, name) => {
  assert.ok(condition, name);
  passed++;
  console.log(`  ✓ ${name}`);
};

function runCli(env, args = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "bin", "capacity.mjs"), ...args], {
      env: { PATH: "/nonexistent", HOME: env.HOME, AGENT_BUS_DIR: env.AGENT_BUS_DIR, RELAY_URL: env.RELAY_URL, CLAUDE_PROJECT_DIR: env.CLAUDE_PROJECT_DIR, TRANTOR_NO_UPDATE_CHECK: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("exit", (code) => resolve({ code, out, err }));
  });
}

const GiB = 2 ** 30;
const now = Date.now();
const home = mkdtempSync(join(outDir, "capacity-cli-"));
const projectDir = join(home, "proj");
mkdirSync(projectDir, { recursive: true });
const post = async (base, path, body) => {
  const r = await fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

let hub;
try {
  hub = await startTestHub({ env: { RELAY_AUTH: "off" } });
  const base = hub.base;
  await post(base, "/machines/health", { machine: "remotehost", cpuPct: 34, memUsed: 21 * GiB, memTotal: 62 * GiB, cores: 16, memPressurePct: 19, swapUsed: 1 * GiB, swapTotal: 4 * GiB, diskFree: 120 * GiB, diskTotal: 480 * GiB, project: "proj" });
  await post(base, "/register", { session: "glm-5:proj", status: "working", project: "proj", machine: "remotehost", model: "glm-5.3", llm: "glm", kind: "agent" });
  await post(base, "/register", { session: "host:proj", status: "idle", project: "proj", machine: "macbook", model: "", kind: "genesis" });
  await post(base, "/telemetry/turns", { rows: [{ id: "0".repeat(31) + "1", v: 1, ts: now - 2000, persona: "glm-5", agent: "glm", project: "proj", machine: "remotehost", turn: 1, trigger: "contract", card: 14653, model: "glm-5.3", duration_ms: 1250, tokens: 4200, exit: 0, effExit: 0, outcome: "completed", verdict: "done" }] });
  await post(base, "/balances", { machine: "remotehost", ts: now - 1000, by: "cli", balances: [
    { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [
      { name: "5h", usedPct: 40, resetsAt: now + 2 * 3600e3, observedAt: now - 60_000 },
      { name: "Fable", usedPct: 40, observedAt: now - 31 * 60_000, scoped: true },
    ] },
    { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, remaining: 13.2, currency: "USD" },
    { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 82, plan: "coding" },
  ] });
  await post(base, "/balances", { machine: "macbook", ts: now, by: "mac", balances: [
    { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, via: "oauth", error: "Kimi is signed out here" },
  ] });

  const env = { HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: base, CLAUDE_PROJECT_DIR: projectDir };
  const human = await runCli(env);
  ok(human.code === 0 && !human.err, `the CLI exits zero against a live hub (err: ${human.err.slice(0, 200)})`);
  ok(/TRANTOR CAPACITY — hub/.test(human.out), "the header names the hub");
  ok(/Claude[^\n]*5h 40% used[^\n]*resets/.test(human.out), "windows print with their resets");
  ok(/Fable 40% used · 31m ago · STALE/.test(human.out) && !/ago old/.test(human.out),
    "a model window older than thirty minutes prints its age once and STALE");
  ok(/DeepSeek[^\n]*\$13\.20 USD left/.test(human.out), "prepaid balances print");
  ok(/24h: 1 turns · 4\.2k tokens/.test(human.out), "the burn rate prints turns and tokens");
  ok(/remotehost\s+· beat/.test(human.out) && /load 34% on 16 cores/.test(human.out) && /swap 1\.0 GiB\/4\.0 GiB/.test(human.out),
    "the beat machine prints load, cores and swap");
  ok(/macbook\s+· no beat/.test(human.out) && /load unknown/.test(human.out), "a machine without a beat prints unknown");
  ok(/glm-5:proj\s+online · glm-5\.3 · last turn/.test(human.out), "the seat row prints liveness, model and last turn");

  const json = await runCli(env, ["--json"]);
  ok(json.code === 0, "the JSON run exits zero");
  const ledger = JSON.parse(json.out);
  ok(ledger.ts > 0 && Array.isArray(ledger.machines) && ledger.machines.length === 2, "the JSON ledger round-trips");
  ok(ledger.budgets?.providers?.some((p) => p.provider === "claude" && p.windows?.length === 2), "the JSON carries the windows");
  const fable = ledger.budgets?.providers?.find(p => p.provider === "claude")?.windows?.find(w => w.name === "Fable");
  ok(fable?.observedAt === now - 31 * 60_000 && fable.ageMs >= 31 * 60_000 && fable.stale === true && fable.scoped === true,
    "the capacity record carries each window's observation time, age, stale flag and scope");
  const kimiRows = (ledger.budgets?.providers || []).filter((p) => p.provider === "kimi");
  ok(kimiRows.length === 2
    && kimiRows.some((p) => p.machine === "remotehost" && p.ok === true && p.remainingPct === 82)
    && kimiRows.some((p) => p.machine === "macbook" && p.ok === false),
    "the capacity record lists per-machine kimi rows side by side");
  ok(ledger.seats?.some((s) => s.session === "glm-5:proj" && s.lastTurn?.model === "glm-5.3"), "the JSON carries the seat and its last turn");

  const dead = await runCli({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: projectDir });
  ok(dead.code === 0, "a dead hub still exits zero (degraded, not failed)");
  ok(/hub unreachable.*LOCAL BALANCES ONLY/i.test(dead.out), "the degraded run says it is local-only");
  ok(/machines, seats and burn rate unknown/i.test(dead.out), "the degraded run names what it cannot know");

  const deadJson = await runCli({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: projectDir }, ["--json"]);
  const degraded = JSON.parse(deadJson.out);
  ok(degraded.degraded === "local-only" && degraded.machines === null && degraded.burn === null && Array.isArray(degraded.balances),
    "the degraded JSON marks itself local-only with null machines and burn");
  ok(degraded.localOnly === true, "the degraded JSON also carries localOnly");

  // #14678: --version 1 is the planner's envelope; the hub's absence gives the cached one, local-only.
  const unversioned = JSON.parse((await runCli(env, ["--version", "1", "--json"])).out);
  ok(unversioned.versioned === false && unversioned.localOnly === false, "a hub without the planning view answers unversioned, not as a snapshot");
  const planBus = mkdtempSync(join(outDir, "capacity-plan-"));
  const planHub = createServer((req, res) => {
    const url = new URL(req.url, "http://hub");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(url.pathname === "/capacity" && url.searchParams.get("version") === "1"
      ? { schemaVersion: 1, snapshotId: url.searchParams.get("snapshotId") || "s-104", policyVersion: "p-1", localOnly: false, degraded: ["balances-stale"] } : {}));
  });
  await new Promise((r) => planHub.listen(0, "127.0.0.1", r));
  try {
    const planEnv = { HOME: home, AGENT_BUS_DIR: planBus, RELAY_URL: `http://127.0.0.1:${planHub.address().port}`, CLAUDE_PROJECT_DIR: projectDir };
    const plan = await runCli(planEnv, ["--version", "1"]);
    ok(plan.code === 0 && /planning snapshot s-104 · policy p-1 · degraded: balances-stale/.test(plan.out), "the planning view names snapshot, policy and degraded inputs");
    const pinned = JSON.parse((await runCli(planEnv, ["--version", "1", "--snapshot", "s-99", "--json"])).out);
    ok(pinned.snapshotId === "s-99" && pinned.versioned === true, "--snapshot asks for a pinned retained view");
  } finally {
    await new Promise((r) => planHub.close(r));
  }
  const offline = { HOME: home, AGENT_BUS_DIR: planBus, RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: projectDir };
  const cachedPlan = JSON.parse((await runCli(offline, ["--version", "1", "--json"])).out);
  ok(cachedPlan.localOnly === true && cachedPlan.dispatchToken === null && cachedPlan.envelope?.snapshotId === "s-99" && cachedPlan.sourceAgeMs >= 0,
    "with the hub gone the last planning view comes back local-only, with its age and no dispatch token");
  const cachedText = await runCli(offline, ["--version", "1"]);
  ok(cachedText.code === 0 && /LOCAL ONLY: cached planning view \d+s old; no dispatch token/.test(cachedText.out), "the human run says local-only and how old the view is");
} finally {
  await hub.stop();
}

console.log(`\ntest-capacity-cli: ${passed} passed`);
process.exit(0);
