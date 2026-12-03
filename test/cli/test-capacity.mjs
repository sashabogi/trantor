#!/usr/bin/env node
// #14653: the `trantor capacity` CLI against a real (auth-off) test hub — the happy path renders
// every section from GET /capacity, --json round-trips the ledger, and a dead hub degrades to
// LOCAL-BALANCES-ONLY output with a zero exit. Hermetic: temp home (no profile, no keychain), a
// stub PATH so no provider binary is probed, no provider network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
  await post(base, "/machines/health", { machine: "netcup", cpuPct: 34, memUsed: 21 * GiB, memTotal: 62 * GiB, cores: 16, memPressurePct: 19, swapUsed: 1 * GiB, swapTotal: 4 * GiB, diskFree: 120 * GiB, diskTotal: 480 * GiB, project: "proj" });
  await post(base, "/register", { session: "glm-5:proj", status: "working", project: "proj", machine: "netcup", model: "glm-5.3", llm: "glm", kind: "agent" });
  await post(base, "/register", { session: "host:proj", status: "idle", project: "proj", machine: "macbook", model: "", kind: "genesis" });
  await post(base, "/telemetry/turns", { rows: [{ id: "0".repeat(31) + "1", v: 1, ts: now - 2000, persona: "glm-5", agent: "glm", project: "proj", machine: "netcup", turn: 1, trigger: "contract", card: 14653, model: "glm-5.3", duration_ms: 1250, tokens: 4200, exit: 0, effExit: 0, outcome: "completed", verdict: "done" }] });
  await post(base, "/balances", { machine: "netcup", ts: now, by: "cli", balances: [
    { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [{ name: "5h", usedPct: 40, resetsAt: now + 2 * 3600e3 }] },
    { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, remaining: 13.2, currency: "USD" },
  ] });

  const env = { HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: base, CLAUDE_PROJECT_DIR: projectDir };
  const human = await runCli(env);
  ok(human.code === 0 && !human.err, `the CLI exits zero against a live hub (err: ${human.err.slice(0, 200)})`);
  ok(/TRANTOR CAPACITY — hub/.test(human.out), "the header names the hub");
  ok(/Claude[^\n]*5h 40% used[^\n]*resets/.test(human.out), "windows print with their resets");
  ok(/DeepSeek[^\n]*\$13\.20 USD left/.test(human.out), "prepaid balances print");
  ok(/24h: 1 turns · 4\.2k tokens/.test(human.out), "the burn rate prints turns and tokens");
  ok(/netcup\s+· beat/.test(human.out) && /load 34% on 16 cores/.test(human.out) && /swap 1\.0 GiB\/4\.0 GiB/.test(human.out),
    "the beat machine prints load, cores and swap");
  ok(/macbook\s+· no beat/.test(human.out) && /load unknown/.test(human.out), "a machine without a beat prints unknown");
  ok(/glm-5:proj\s+online · glm-5\.3 · last turn/.test(human.out), "the seat row prints liveness, model and last turn");

  const json = await runCli(env, ["--json"]);
  ok(json.code === 0, "the JSON run exits zero");
  const ledger = JSON.parse(json.out);
  ok(ledger.ts > 0 && Array.isArray(ledger.machines) && ledger.machines.length === 2, "the JSON ledger round-trips");
  ok(ledger.budgets?.providers?.some((p) => p.provider === "claude" && p.windows?.length === 1), "the JSON carries the windows");
  ok(ledger.seats?.some((s) => s.session === "glm-5:proj" && s.lastTurn?.model === "glm-5.3"), "the JSON carries the seat and its last turn");

  const dead = await runCli({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: projectDir });
  ok(dead.code === 0, "a dead hub still exits zero (degraded, not failed)");
  ok(/hub unreachable.*LOCAL BALANCES ONLY/i.test(dead.out), "the degraded run says it is local-only");
  ok(/machines, seats and burn rate unknown/i.test(dead.out), "the degraded run names what it cannot know");

  const deadJson = await runCli({ HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus"), RELAY_URL: "http://127.0.0.1:1", CLAUDE_PROJECT_DIR: projectDir }, ["--json"]);
  const degraded = JSON.parse(deadJson.out);
  ok(degraded.degraded === "local-only" && degraded.machines === null && degraded.burn === null && Array.isArray(degraded.balances),
    "the degraded JSON marks itself local-only with null machines and burn");
} finally {
  await hub.stop();
}

console.log(`\ntest-capacity-cli: ${passed} passed`);
process.exit(0);
