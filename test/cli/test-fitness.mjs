#!/usr/bin/env node
// #14672 (B2): verified fitness — drills D9/D21 at the CLI:
// `trantor fitness` shows verified samples only (an independent verifier's acceptance is the
// sole success; producer exit 0 stays pending; forged producer acceptance is rejected), while
// the hub's operational "completed" stats are untouched. Cells, pooling, beta prior, card-cycle.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import http from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { aggregateFitness, formatFitness, isInfraFailure, providerForModel, modelOf, cardCycleMetrics } from "../../lib/fitness.mjs";
import { completeTurnRow } from "../../lib/telemetry-ship.mjs";

const root = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const output = join(root, ".agent-bus-out");
mkdirSync(output, { recursive: true });
const nowMs = 1796300000000;
const start = nowMs - 60000;
const acceptance = (id, over = {}) => ({
  id: `acc-${id}`, verifier: "mac:trantor", cardRevision: 3, attemptId: "a1",
  artifactHash: "sha256:report-1", testedSha: null, drill: "D9", result: "pass",
  evidenceRef: "evidence://drills/1", atMs: nowMs - 5000, ...over,
});
const attempt = (id, outcome, duration, tokens, extra = {}) => ({
  id, card: 14672, seat: "codex-8:trantor", project: "trantor",
  provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "backend",
  difficulty: "hard", machine: "remotehost", start: new Date(start).toISOString(),
  end: new Date(start + duration).toISOString(), commit: "", outcome, infraFailure: false, tokens, ...extra,
});

// The D9-shaped fixture: exit-0 completions, a bounce, an infrastructure failure, one forged
// producer acceptance, a failed drill, and verified passes — one card, every attempt costed.
const verified = [
  attempt("a1", "completed", 100, 10, { acceptance: acceptance("1") }),
  attempt("a2", "completed", 200, 30),
  attempt("a3", "asked", 150, 35),
  attempt("a4", "no-delivery", 300, 20),
  attempt("a5", "api-error", 9000, 999, { infraFailure: true }),
  attempt("a6", "completed", 120, 15, { acceptance: acceptance("6", { verifier: "codex-8:trantor" }) }),
  attempt("a7", "completed", 400, 40, { acceptance: acceptance("7", { attemptId: "a7", result: "fail", atMs: nowMs - 4000 }) }),
  attempt("a8", "completed", 110, 12, { acceptance: acceptance("8", { attemptId: "a8", atMs: nowMs - 3000 }) }),
  attempt("a9", "completed", 90, 8, { acceptance: acceptance("9", { attemptId: "a9", atMs: nowMs - 1000 }) }),
];

test("fitness judges only through verified acceptance: pending is not success (D9)", () => {
  const report = aggregateFitness(verified, { nowMs });
  assert.equal(report.attempts, 9);
  assert.equal(report.samples, 5);            // a1, a4, a7, a8, a9 — verified samples only
  assert.equal(report.pending, 3);            // a2 exit 0, a3 asked, a6 forged acceptance
  assert.equal(report.excludedInfra, 1);
  assert.equal(report.rows.length, 1);
  const row = report.rows[0];
  assert.deepEqual(row, {
    provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "backend",
    contract: "unknown", clockProfile: "unknown",
    difficulty: "hard", machine: "remotehost", samples: 5, pending: 3, infra: 1, poolLevel: "exact",
    judged: 5, passes: 3, failures: 2, probability: 0.571, probabilityPpm: 571429,
    medianDurationMs: 110, medianTokens: 12, sourceVersion: "dispatcher-verified-1",
  });
  // beta(1,1): (passes+1)/(judged+2) — pending never enters the denominator as zero.
  assert.equal(aggregateFitness([attempt("x", "completed", 10, 1)], { nowMs }).samples, 0);
  assert.equal(aggregateFitness([attempt("x", "completed", 10, 1)], { nowMs }).pending, 1);
  assert.equal(aggregateFitness([attempt("x", "asked", 10, 1)], { nowMs }).rows.length, 0);
});

test("the full card cost and cycle time include every attempt, waits and rescues (D9)", () => {
  const report = aggregateFitness(verified, { nowMs });
  const card = report.cards[0];
  assert.equal(report.cards.length, 1);
  assert.equal(card.project, "trantor");
  assert.equal(card.card, 14672);
  assert.equal(card.attempts, 9);
  assert.equal(card.judged, 5);
  assert.equal(card.failures, 2);
  assert.equal(card.cumulativeTokens, 1169);  // a1..a9 — the infra failure is costed too
  assert.equal(card.unknownTokens, 0);
  assert.equal(card.readyMs, start);
  assert.equal(card.acceptedAtMs, nowMs - 1000);
  assert.equal(card.cycleMs, 59000);
  assert.equal(card.wallMs, 9000);
  assert.equal(card.status, "accepted");
  assert.equal(card.acceptedBy, "mac:trantor");

  // A failed drill stays failed; the rescue on another model carries only its own outcome.
  const rescue = attempt("r2", "completed", 200, 50, {
    card: 14673, model: "kimi-k4", provider: "moonshot", harness: "kimi", machine: "mac",
    parentAttemptId: "r1", acceptance: acceptance("r2", { attemptId: "r2", verifier: "kimi-9:trantor" }),
  });
  const failed = attempt("r1", "completed", 100, 60, {
    card: 14673, model: "kimi-k4", provider: "moonshot", harness: "kimi", machine: "mac",
    acceptance: acceptance("r1", { attemptId: "r1", result: "fail", verifier: "mac:trantor" }),
  });
  const rescued = aggregateFitness([failed, rescue], { nowMs });
  assert.equal(rescued.rows.length, 1);       // one cell: the rescuer shares the failed attempt's dims
  assert.equal(rescued.rows[0].samples, 2);   // both judged: the rescue's pass and the drill's fail
  assert.equal(rescued.rows[0].poolLevel, "prior");
  const rescuedCard = rescued.cards[0];
  assert.equal(rescuedCard.attempts, 2);
  assert.equal(rescuedCard.rescues, 1);
  assert.equal(rescuedCard.cumulativeTokens, 110);
  assert.equal(rescuedCard.status, "accepted");
  assert.equal(cardCycleMetrics([failed])[0].status, "failed");

  // Unknown tokens never read as zero cost.
  const unknownTokens = cardCycleMetrics([attempt("u", "completed", 10, null)])[0];
  assert.equal(unknownTokens.cumulativeTokens, 0);
  assert.equal(unknownTokens.unknownTokens, 1);
});

test("cells pool machine, then kind, then effort, then the versioned prior (§4)", () => {
  const dims = { provider: "openai", model: "gpt-6", effort: "high", harness: "codex",
    taskKind: "backend", difficulty: "hard", machine: "remotehost" };
  const at = (id, over = {}) => attempt(id, "completed", 100, 10, { ...dims, ...over,
    acceptance: acceptance(id, { attemptId: id }) });
  // Four judged on the exact cell, a fifth on another machine: the exact cell has <5, the
  // without-machine pool has 5 — the estimate comes from the pool, the sample count from the cell.
  const pooled = aggregateFitness([at("p1"), at("p2"), at("p3"), at("p4"), at("p5", { machine: "mac" })], { nowMs });
  assert.equal(pooled.rows.length, 2);
  const exactRow = pooled.rows.find(r => r.machine === "remotehost");
  assert.equal(exactRow.samples, 4);
  assert.equal(exactRow.poolLevel, "without-machine");
  assert.equal(exactRow.judged, 5);
  assert.equal(exactRow.probability, 0.857);  // (4+1)/(5+2)
  assert.equal(pooled.rows.find(r => r.machine === "mac").samples, 1);

  // Unknown task kinds skip kind-specific cells and pool without kind (§4).
  const unknownKind = aggregateFitness([at("k1", { taskKind: "code" }), at("k2", { taskKind: "code" }),
    at("k3", { taskKind: "code" }), at("k4", { taskKind: "code" }), at("k5", { taskKind: "code" })], { nowMs });
  assert.equal(unknownKind.rows.length, 1);
  assert.equal(unknownKind.rows[0].taskKind, "(unknown)");
  assert.equal(unknownKind.rows[0].samples, 5);
  assert.equal(unknownKind.rows[0].probability, 0.857);

  // Fewer than five anywhere: the versioned capability prior estimates, or nothing — never a guess.
  const sparse = aggregateFitness([at("s1"), at("s2")], { nowMs });
  assert.equal(sparse.rows[0].poolLevel, "prior");
  assert.equal(sparse.rows[0].probability, null);
  assert.equal(sparse.rows[0].judged, null);
  const prior = { provider: "openai", model: "gpt-6", effort: "high", kind: "backend", difficulty: "hard",
    durationMs: 40000, tokenEstimate: 900, capabilityScorePpm: 500000, successPseudoCount: 4,
    failurePseudoCount: 6, priceVersion: "p1", source: "advisor-2026-12", sourceDateMs: nowMs - 86400e3 };
  const withPrior = aggregateFitness([at("s1"), at("s2")], { nowMs, priors: [prior] });
  assert.equal(withPrior.rows[0].probability, 0.5);
  assert.equal(withPrior.rows[0].judged, 10);
  assert.equal(withPrior.rows[0].passes, 4);
  assert.equal(withPrior.rows[0].failures, 6);
  assert.equal(withPrior.rows[0].medianDurationMs, 40000);
  assert.equal(withPrior.rows[0].medianTokens, 900);
  assert.equal(withPrior.rows[0].sourceVersion, "advisor-2026-12");

  // A trailing 30-day window: older judged attempts drop out of the cells entirely.
  const stale = attempt("old", "completed", 100, 10, {
    start: new Date(nowMs - 40 * 86400e3).toISOString(),
    end: new Date(nowMs - 40 * 86400e3 + 100).toISOString(),
    acceptance: acceptance("old", { attemptId: "old", atMs: nowMs - 40 * 86400e3 }),
  });
  const windowed = aggregateFitness([stale, at("w1")], { nowMs });
  assert.equal(windowed.outsideWindow, 1);
  assert.equal(windowed.rows.length, 1);
  assert.equal(windowed.rows[0].samples, 1);
  assert.equal(windowed.rows[0].poolLevel, "prior");
});

test("attribution keeps slice 3's order: an unknown actual model is not guessed (D9)", () => {
  assert.equal(modelOf({ model: "gpt-5.5" }), "gpt-5.5");
  assert.equal(modelOf({ actualModel: "kimi-k4", model: "gpt-5.5", candidate: { model: "gpt-5.5" } }), "kimi-k4");
  assert.equal(modelOf({ candidate: { model: "gpt-5.5" } }), "unknown");
  const executor = [{ id: "e1", card: 80, project: "trantor", outcome: "completed", infraFailure: false,
    actualModel: null, candidate: { model: "gpt-5.5", provider: "openai" }, start: new Date(start).toISOString(),
    end: new Date(start + 100).toISOString(), tokens: 5, taskKind: "backend", difficulty: "hard",
    harness: "codex", effort: "high", machine: "remotehost", provider: "openai",
    acceptance: acceptance("e1", { attemptId: "e1" }) }];
  const report = aggregateFitness(executor, { nowMs });
  assert.equal(report.rows[0].model, "unknown");
  assert.equal(providerForModel("kimi", "kimi-code/k4"), "moonshot");
  assert.equal(providerForModel("openrouter", "openrouter/vendor/model"), "openrouter");
  assert.equal(isInfraFailure("api-error", "backend-error"), true);
  assert.equal(isInfraFailure("api-error", "crashed"), false);
});

test("the shipper transports v2 rows with the same dedupe id and never downgrades them (§5.2)", () => {
  const base = { persona: "seat-a", project: "trantor", ts: start, turn: 3, agent: "codex",
    trigger: "contract", card: 14672, model: "gpt-5.5", duration_ms: 100, tokens: 5, exit: 0,
    effExit: 0, outcome: "completed", verdict: "done" };
  const v2 = completeTurnRow({ ...base, v: 2, executionAttemptId: "exec-1", executionGeneration: 1,
    executionSegmentId: null });
  assert.equal(v2.v, 2);
  assert.equal(v2.executionAttemptId, "exec-1");
  assert.equal(v2.executionGeneration, 1);
  assert.equal(v2.executionSegmentId, null);
  assert.equal(v2.id, completeTurnRow({ ...base }).id);   // same turn-row dedupe id
  const v1 = completeTurnRow({ ...base });
  assert.equal(v1.v, 1);
  assert.equal("executionAttemptId" in v1, false);
});

async function serve(t, attempts) {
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

test("trantor fitness --json reports verified samples, pending and card-cycle from the hub", async t => {
  const now = Date.now();
  const live = verified.map(row => ({
    ...row, start: new Date(now - 60000).toISOString(), end: new Date(now - 60000 + (Date.parse(row.end) - Date.parse(row.start))).toISOString(),
    acceptance: row.acceptance === undefined ? undefined : { ...row.acceptance,
      atMs: now - (nowMs - row.acceptance.atMs) },
  }));
  const hub = await serve(t, live);
  const result = await run(t, hub.base, ["--json"]);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.samples, 5);
  assert.equal(report.pending, 3);
  assert.equal(report.excludedInfra, 1);
  assert.equal(report.rows[0].probability, 0.571);
  assert.equal(report.rows[0].poolLevel, "exact");
  assert.equal(report.cards[0].attempts, 9);
  assert.equal(report.cards[0].cumulativeTokens, 1169);
  assert.ok(Math.abs(report.cards[0].cycleMs - 59000) < 3000);
  assert.equal(report.cards[0].status, "accepted");
  assert.ok(hub.requests.some(request => request.method === "GET" && request.url === "/telemetry/attempts?limit=1000"));
});

test("trantor fitness prints verified samples only, pending separate, and the card cycle (D9)", async t => {
  const now = Date.now();
  const live = verified.map(row => ({
    ...row, start: new Date(now - 60000).toISOString(), end: new Date(now - 60000 + (Date.parse(row.end) - Date.parse(row.start))).toISOString(),
    acceptance: row.acceptance === undefined ? undefined : { ...row.acceptance,
      atMs: now - (nowMs - row.acceptance.atMs) },
  }));
  const hub = await serve(t, live);
  const result = await run(t, hub.base, ["--project", "trantor"]);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /5 verified sample\(s\), 3 pending, 0 unbound verdict\(s\), 1 infrastructure failure\(s\) excluded/);
  assert.match(result.stdout, /provider\s+model\s+effort\s+harness\s+taskKind\s+difficulty\s+machine\s+contract\s+clockProfile\s+samples\s+pass\s+fail\s+pending\s+pool\s+median/);
  assert.match(result.stdout, /openai\s+gpt-5\.5\s+high\s+codex\s+backend\s+hard\s+remotehost\s+unknown\s+unknown\s+5\s+3\s+2\s+3\s+exact\s+110ms/);
  assert.match(result.stdout, /card cycle: 1 card\(s\)/);
  assert.match(result.stdout, /trantor\s+14672\s+9\s+1169\s+59\.\ds/);
  assert.ok(hub.requests.some(request => request.url === "/telemetry/attempts?limit=1000&project=trantor"));
  const empty = formatFitness(aggregateFitness([], { nowMs: Date.now() }));
  assert.ok(empty.includes("0 verified sample(s)"));
  assert.ok(empty.includes("card cycle: 0 card(s)"));
});
