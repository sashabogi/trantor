#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { aggregateFitness, formatFitness, isInfraFailure, providerForModel } from "../../lib/fitness.mjs";

const root = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const output = join(root, ".agent-bus-out");
mkdirSync(output, { recursive: true });
const start = Date.now() - 10000;
const attempt = (outcome, duration, tokens, extra = {}) => ({
  id: `${outcome}-${duration}-${tokens}`, card: 14654, seat: "codex-8:trantor", project: "trantor",
  provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "code",
  difficulty: "hard", machine: "netcup", start: new Date(start).toISOString(),
  end: new Date(start + duration).toISOString(), commit: "", outcome, infraFailure: false, tokens, ...extra,
});
const attempts = [
  attempt("completed", 100, 10), attempt("no-delivery", 300, 20),
  attempt("asked", 200, 30), attempt("api-error", 400, 40),
  attempt("api-error", 9000, 999, { infraFailure: true }),
];

test("fitness groups every dimension, excludes infrastructure, and computes medians", () => {
  const report = aggregateFitness(attempts);
  assert.equal(report.attempts, 5);
  assert.equal(report.samples, 4);
  assert.equal(report.excludedInfra, 1);
  assert.equal(report.rows.length, 1);
  assert.deepEqual(report.rows[0], {
    provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "code",
    difficulty: "hard", machine: "netcup", samples: 4, successRate: 0.5, bounceRate: 0.25,
    medianDurationMs: 250, medianTokens: 25,
  });
  assert.equal(isInfraFailure("api-error", "backend-error"), true);
  assert.equal(isInfraFailure("api-error", "crashed"), false);
  assert.equal(providerForModel("kimi", "kimi-code/k4"), "moonshot");
  assert.equal(providerForModel("openrouter", "openrouter/vendor/model"), "openrouter");
  const empty = aggregateFitness([attempt("completed", 100, 10, { model: "", taskKind: "", machine: "" })]);
  assert.equal(empty.rows[0].model, "unknown");
  assert.equal(empty.rows[0].taskKind, "unknown");
  assert.equal(empty.rows[0].machine, "unknown");
});

async function serve(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeHead(200, { "content-type": "application/json" });
    if (req.method === "POST") return req.resume(), res.end("{}");
    res.end(JSON.stringify({ attempts }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { base: `http://127.0.0.1:${server.address().port}`, requests };
}

function run(t, hub, args) {
  const dir = mkdtempSync(join(output, "fitness-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(root, "bin/cli.mjs"), "fitness", ...args], {
      env: drillEnv({ HOME: dir, AGENT_BUS_DIR: dir, RELAY_URL: hub, RELAY_SESSION: "owner:fitness-drill", RELAY_PROJECT: "fitness-drill" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("exit", status => resolve({ status, stdout, stderr }));
  });
}

test("trantor fitness --json reads attempts and returns the aggregate", async t => {
  const hub = await serve(t);
  const result = await run(t, hub.base, ["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.samples, 4);
  assert.equal(report.excludedInfra, 1);
  assert.equal(report.rows[0].medianDurationMs, 250);
  assert.ok(hub.requests.some(request => request.method === "GET" && request.url === "/telemetry/attempts?limit=1000"));
});

test("trantor fitness prints sample, success, bounce and median columns", async t => {
  const hub = await serve(t);
  const result = await run(t, hub.base, ["--project", "trantor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /4 quality sample\(s\), 1 infrastructure failure\(s\) excluded/);
  assert.match(result.stdout, /provider\s+model\s+effort\s+harness\s+taskKind\s+difficulty\s+machine\s+samples\s+success\s+bounce\s+median/);
  assert.match(result.stdout, /openai\s+gpt-5\.5\s+high\s+codex\s+code\s+hard\s+netcup\s+4\s+50%\s+25%\s+250ms/);
  assert.ok(hub.requests.some(request => request.url === "/telemetry/attempts?limit=1000&project=trantor"));
  assert.equal(formatFitness(aggregateFitness([])).includes("0 quality sample(s)"), true);
});
