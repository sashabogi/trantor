#!/usr/bin/env node
// #14678 D1/D13/D16 on the client side: a fake hub serves POST /advise from the REAL planner over one
// pinned snapshot, and the CLI (bin/advise.mjs, bin/dispatch.mjs) and the REAL mcp.mjs over stdio must
// return the identical decision, the same idempotency keys, cached advice when the hub is gone (and
// nothing launched), and a clear dispatch_unavailable from an advice-only hub.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { plan } from "../../lib/dispatcher/planner.mjs";
import { DEFAULT_POLICY, createPolicy } from "../../lib/dispatcher/policy.mjs";
import { canonicalHash, createSnapshot } from "../../lib/dispatcher/snapshot.mjs";
import { HDR } from "../../lib/identity.mjs";
import { orchestratorBrief, sessionBrief } from "../../lib/dispatcher/preflight.mjs";
import { CREW_ADAPTER_VERSION } from "../../lib/dispatcher/harness/contract.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
let passed = 0;
const ok = (condition, name) => { assert.ok(condition, name); passed++; console.log(`  ✓ ${name}`); };

// ---- the pinned inputs: one snapshot, one policy, three ready cards and one waiting on a dep ----
const HOUR = 3_600_000;
const NOW = 40 * 24 * HOUR;
const PROJ = "paritydrill";
const obs = (value) => ({ value, observedAtMs: NOW, receivedAtMs: NOW, source: "fixture", status: value === null ? "unknown" : "ok", reason: null, sourceRevision: "r1" });
const card = (id, deps = []) => ({ project: PROJ, card: id, revision: 1, kind: "cli", difficulty: "easy", subsystem: "planner", size: "s", deps,
  resources: [{ repoId: "repo", kind: "file", key: `src/${id}.mjs`, mode: "write" }], needs: ["node"], features: [], effectClass: "workspace",
  artifactKind: "commit", drillSpecId: "drill", featureRegistryHash: "registry", drill: "Check the artifact", readySinceMs: NOW - HOUR, pin: null });
function pinned() {
  const policy = structuredClone(DEFAULT_POLICY);
  delete policy.hash;
  Object.assign(policy, { version: "p-parity", modeByProject: { [PROJ]: "shadow" }, placementByKind: { cli: "host", default: "host" },
    roster: [0, 1, 2].map((i) => ({ seatId: `seat-${i}`, harness: "crew", enabled: true, host: "host" })),
    qualityPriors: [{ provider: "provider", model: "model", effort: "high", kind: "cli", difficulty: "easy", durationMs: 100, tokenEstimate: 1_000_000,
      capabilityScorePpm: 900_000, successPseudoCount: 9, failurePseudoCount: 1, priceVersion: "price-1", source: "fixture", sourceDateMs: NOW,
      rates: { usdMicrosPerMTok: 100, quotaMillionthsPerMTok: 100 }, rateSource: "operator:fixture", rateAsOfMs: NOW }] });
  const window = { id: "daily", accountId: "account", kind: "daily", unit: "usdMicros", startsAtMs: NOW, resetsAtMs: NOW + 24 * HOUR, capacity: 1_000_000,
    remaining: obs(1_000_000), accountedThroughEvent: "event", reserve: 0, heldLiability: 0, dailyTimeZone: "UTC" };
  const snapshot = { schemaVersion: 1, asOfMs: NOW, revision: 1, policyVersion: policy.version, plannerVersion: policy.plannerVersion,
    models: [{ provider: "provider", model: "model", accountId: "account", catalog: obs(true), entitlement: obs(true),
      invocation: obs({ model: "model", seatId: "seat-0", harness: "crew" }), liveUse: null, capabilities: ["code"], efforts: ["high"], breakerId: null }],
    accounts: [{ id: "account", provider: "provider", bindingRevision: "r1", status: "verified", orchestratorCount: 0, windows: [window] }],
    machines: [{ id: "host", health: obs({ cores: 8, cpuPct: 5, memUsed: 1e6, memTotal: 8e9, memPressurePct: 5, swapUsed: 0, swapTotal: 1e6, diskFree: 8e9, diskTotal: 16e9, seatsRunning: 0 }),
      tools: ["node", "git"], credentialBindings: ["account"], maxSeats: 3, activeSeats: 0, adapterVersions: [CREW_ADAPTER_VERSION] }],
    seats: [0, 1, 2].map((i) => ({ id: `seat-${i}`, machine: "host", accountId: "account", harness: "crew", model: "model", busy: false, lastBeatMs: NOW, lastTurnMs: NOW })),
    breakers: [], claims: [], fitness: [],
    projectScheduling: [{ project: PROJ, sidebarIndex: 0, priorityRevision: 1, deadlineMs: null, readySinceMs: NOW - HOUR, fairnessWaitSinceMs: NOW - HOUR }],
    readyQueue: [card(1), card(2), card(3)],
    schedulingCounters: { schedulingRevision: 1, admissions: 0, accounts: [{ accountId: "account", lowRiskCards24h: 9, explorationAdmissions24h: 0, admittedCardRevisions: [] }] },
    acceptedDependencies: [], degraded: [] };
  return { policy: createPolicy(policy), snapshot: createSnapshot(snapshot) };
}
const PINNED = pinned();
const CARDS = [card(1), card(2), card(3), card(4, [{ project: PROJ, card: 1 }])];

// ---- the fake hub: B5's route shapes (hub/routes/dispatcher.mjs), the real planner, counters ----
function fakeHub() {
  const seen = { advise: [], dispatch: [], capacity: [], unsigned: 0 };
  const attempts = new Map();
  let mode = "pg";
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : {};
    const url = new URL(req.url, "http://hub");
    const send = (status, value) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    const dispatcherRoute = url.pathname === "/advise" || url.pathname.startsWith("/dispatch") || url.searchParams.get("version") === "1";
    if (dispatcherRoute && (!req.headers[HDR.pubkey.toLowerCase()] || !req.headers[HDR.sig.toLowerCase()])) seen.unsigned++;
    if (mode === "legacy" && dispatcherRoute) return send(404, { error: "not found" });
    if (req.method === "POST" && url.pathname === "/advise") {
      seen.advise.push(body);
      let decision;
      try { decision = plan({ snapshot: PINNED.snapshot, policy: PINNED.policy, cards: [...body.cards, ...(body.drafts || [])] }); }
      catch (error) { return send(409, { schemaVersion: 1, code: error.message, reasons: [], retryable: false }); }
      return send(200, { schemaVersion: 1, dispatchable: !body.drafts?.length, decision });
    }
    if (req.method === "POST" && url.pathname === "/dispatch") {
      seen.dispatch.push(body);
      if (mode === "jsonstore") return send(503, { schemaVersion: 1, code: "dispatch_unavailable", reasons: [{ code: "dispatch_unavailable", resource: null, retryAtMs: null }], retryable: true });
      const prior = attempts.get(body.idempotencyKey);
      if (prior) return send(200, { ...prior, replayed: true });
      const receipt = { schemaVersion: 1, attemptId: `a-${attempts.size + 1}`, leaseId: `l-${attempts.size + 1}`, state: "reserved", generation: 1, replayed: false };
      attempts.set(body.idempotencyKey, receipt);
      return send(202, receipt);
    }
    const attempt = /^\/dispatch\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && attempt) {
      const found = [...attempts.values()].find((a) => a.attemptId === attempt[1]);
      return found ? send(200, { schemaVersion: 1, attemptId: found.attemptId, project: PROJ, card: 1, leaseId: found.leaseId, state: "reserved", generation: 1, artifact: mode === "large" ? "x".repeat(1024 * 1024) : null, acceptance: null, failure: null, endedAtMs: null })
        : send(404, { schemaVersion: 1, code: "attempt_missing", reasons: [], retryable: false });
    }
    if (req.method === "GET" && url.pathname === "/capacity" && url.searchParams.get("version") === "1") {
      // #14742: the projection (lib/dispatcher/snapshot.mjs projectSnapshot) carries the ready queue a card number resolves through.
      seen.capacity.push(url.searchParams.get("snapshotId"));
      const pinnedId = url.searchParams.get("snapshotId");
      if (pinnedId && pinnedId !== PINNED.snapshot.id) return send(410, { schemaVersion: 1, code: "snapshot_gone", reasons: [], retryable: false });
      return send(200, { schemaVersion: 1, snapshotId: PINNED.snapshot.id, snapshotHash: PINNED.snapshot.hash, policyVersion: PINNED.policy.version, localOnly: false,
        snapshot: { readyQueue: PINNED.snapshot.readyQueue }, degraded: [] });
    }
    return send(200, {});
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({
    base: `http://127.0.0.1:${server.address().port}`, seen, attempts, setMode: (m) => { mode = m; },
    stop: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  })));
}

const W = mkdtempSync(join(tmpdir(), "trantor-parity-"));
const env = (hub) => ({ ...drillEnv(), HOME: W, AGENT_BUS_DIR: join(W, ".agent-bus"), RELAY_URL: hub, RELAY_SESSION: `orch:${PROJ}`,
  RELAY_PROJECT: PROJ, CLAUDE_PROJECT_DIR: W, RELAY_HEARTBEAT_MS: "600000", TRANTOR_NO_UPDATE_CHECK: "1" });

function cli(file, args, hub, stdin = "") {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "bin", file), ...args], { cwd: W, env: env(hub), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
    child.stdin.end(stdin);
  });
}

function mcp(hub) {
  const proc = spawn(process.execPath, [join(ROOT, "mcp.mjs")], { cwd: W, env: env(hub), stdio: ["pipe", "pipe", "pipe"] });
  let buf = "", rpcId = 0;
  const pending = new Map();
  proc.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { const msg = JSON.parse(line); if (msg.id && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); } } catch {}
    }
  });
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++rpcId;
    pending.set(id, resolve);
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`rpc ${method} timed out`)); } }, 30000);
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const call = async (name, args) => {
    const r = await rpc("tools/call", { name, arguments: args });
    return JSON.parse(r?.result?.content?.[0]?.text ?? "null");
  };
  return { proc, rpc, call, stop: () => proc.kill() };
}

console.log("# dispatcher surface parity (D1, D13, D16)");
const hub = await fakeHub();
const deadHub = "http://127.0.0.1:1";
const expected = plan({ snapshot: PINNED.snapshot, policy: PINNED.policy, cards: CARDS });  // CARDS is already in (project, card) order
const pin = ["--json", "--snapshot", PINNED.snapshot.id, "--policy", PINNED.policy.version];
let server;
try {
  server = mcp(hub.base);
  await server.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "parity", version: "0" } });
  server.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  const tools = (await server.rpc("tools/list", {}))?.result?.tools || [];
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  ok(byName.relay_capacity && byName.relay_dispatch, "MCP lists relay_capacity and relay_dispatch");
  ok(byName.relay_advise?.inputSchema?.properties?.cards && byName.relay_advise?.inputSchema?.properties?.packages, "relay_advise takes cards and keeps the old packages shape");

  // ---- D1: the same pinned snapshot gives the identical plan through CLI (twice) and MCP ----
  const first = await cli("advise.mjs", pin, hub.base, JSON.stringify({ cards: CARDS }));
  ok(first.code === 0, `CLI advise exits 0 (${first.err.slice(0, 200)})`);
  const a = JSON.parse(first.out);
  const b = JSON.parse((await cli("advise.mjs", pin, hub.base, JSON.stringify({ cards: CARDS }))).out);
  const m = await server.call("relay_advise", { cards: CARDS, snapshotId: PINNED.snapshot.id, policyVersion: PINNED.policy.version });
  ok(a.source === "hub" && m.source === "hub", "both surfaces read the hub's decision");
  ok(a.decisionHash === canonicalHash(expected) && b.decisionHash === a.decisionHash && m.decisionHash === a.decisionHash,
    "CLI twice and MCP give the identical decision hash, equal to the planner's own");
  ok(canonicalHash(a.decision) === canonicalHash(m.decision), "the canonical decisions are byte-identical across surfaces");
  ok(hub.seen.advise.every((r) => r.snapshotId === PINNED.snapshot.id && r.policyVersion === PINNED.policy.version), "every surface pins the snapshot and policy it was given");
  ok(hub.seen.advise.length === 3 && hub.seen.unsigned === 0, "each advise went to the hub once and every request was signed");
  ok(a.decision.waiting.some((w) => w.card === 4), "the card whose dependency is unaccepted waits");
  const human = await cli("advise.mjs", pin.slice(1), hub.base, JSON.stringify({ cards: CARDS }));
  ok(/^ADVICE from hub: decision /.test(human.out) && human.out.includes(`snapshot ${PINNED.snapshot.id}`), "the human rendering names decision, snapshot and policy");

  const reordered = JSON.parse((await cli("advise.mjs", pin, hub.base, JSON.stringify({ cards: [...CARDS].reverse() }))).out);
  ok(reordered.decisionHash === a.decisionHash, "reordered card input gives the same decision");

  const invalid = await cli("advise.mjs", pin, hub.base, JSON.stringify({ cards: [{ ...CARDS[0], difficulty: "extreme" }] }));
  ok(invalid.code !== 0 && hub.seen.advise.length === 5, "an invalid card is rejected before anything reaches the hub");

  // ---- old relay_advise shape: legacy recommendation plus the hub's draft decision ----
  const legacy = await server.call("relay_advise", { task: "x", packages: [{ title: "engine", difficulty: "hard" }, { title: "docs", difficulty: "easy" }] });
  ok(["solo", "scrooge", "crew", "hybrid"].includes(legacy.mode) && Array.isArray(legacy.routing), "the old shape still returns the legacy recommendation");
  ok(legacy.dispatcher?.source === "hub" && legacy.dispatcher.dispatchable === false && hub.seen.advise.at(-1).drafts?.length === 2,
    "the translator sends packages as drafts and marks that decision not dispatchable");
  ok(hub.seen.advise.at(-1).drafts.every((d) => d.card >= 2 ** 40), "draft ids sit above any stored card id");

  // ---- dispatch: one request per assigned card, the same deterministic keys from CLI and MCP ----
  const assigned = a.decision.assignments.filter((x) => x.candidate).map((x) => x.card);
  ok(assigned.length > 0, `the pinned plan assigns at least one card (${assigned.length}), so dispatch parity is never vacuous`);
  const run = await cli("dispatch.mjs", ["--decision", a.decision.id, "--json"], hub.base);
  const outcome = JSON.parse(run.out);
  ok(run.code === 0 && outcome.admitted === assigned.length && assigned.length > 0, `CLI dispatch admits every assigned card (${outcome.admitted}/${assigned.length})`);
  ok(hub.seen.dispatch.every((r) => r.decisionId === a.decision.id && r.expectedPolicyVersion === PINNED.policy.version && r.idempotencyKey === `${PROJ}:${a.decision.id}:${r.card}:r${r.cardRevision}`),
    "each request names the decision, policy and a key derived from decision, card and revision");
  const viaMcp = await server.call("relay_dispatch", { decisionId: a.decision.id });
  ok(viaMcp.results.length === assigned.length && viaMcp.results.every((r) => r.admitted && r.receipt.replayed === true) && hub.attempts.size === assigned.length,
    "MCP dispatch of the same decision replays the same attempts, no second launch");
  const status = await cli("dispatch.mjs", ["status", outcome.results[0].receipt.attemptId, "--json"], hub.base);
  ok(status.code === 0 && JSON.parse(status.out).state === "reserved", "dispatch status reads the attempt");
  hub.setMode("large");
  const largeStatus = await cli("dispatch.mjs", ["status", outcome.results[0].receipt.attemptId, "--json"], hub.base);
  ok(largeStatus.code === 0 && JSON.parse(largeStatus.out).artifact.length === 1024 * 1024,
    "dispatch drains JSON larger than the stdout pipe before exiting");
  hub.setMode("pg");
  const unknown = await cli("dispatch.mjs", ["--decision", "d-not-planned", "--json"], hub.base);
  ok(unknown.code === 1 && JSON.parse(unknown.out).code === "decision_unknown", "a decision the hub never gave this client is refused locally");

  // ---- an advice-only hub (JSON store or auth off): 503 dispatch_unavailable, said plainly ----
  hub.setMode("jsonstore");
  const before = hub.attempts.size;
  const refused = await cli("dispatch.mjs", ["--decision", a.decision.id, "--json"], hub.base);
  const r503 = JSON.parse(refused.out);
  ok(refused.code === 3 && r503.admitted === 0 && r503.results.length === 1 && r503.results[0].code === "dispatch_unavailable",
    "an advice-only hub answers dispatch_unavailable and the batch stops at the first refusal");
  ok(/keeps advice only/.test(r503.results[0].message) && hub.attempts.size === before, "the refusal says the hub keeps advice only; nothing was admitted");
  hub.setMode("pg");

  // ---- D16: hub gone → cached advice, labelled with its age, and nothing launches ----
  const cachedCli = JSON.parse((await cli("advise.mjs", pin, deadHub, JSON.stringify({ cards: CARDS }))).out);
  ok(cachedCli.source === "cached" && cachedCli.dispatchable === false && cachedCli.decisionHash === a.decisionHash && cachedCli.ageMs >= 0,
    "with the hub down the CLI returns the cached decision, not dispatchable, with its age");
  const cachedText = await cli("advise.mjs", pin.slice(1), deadHub, JSON.stringify({ cards: CARDS }));
  ok(/^CACHED ADVICE, \S+ old: hub unavailable/.test(cachedText.out) && /nothing launches/.test(cachedText.out), "the human rendering labels cached advice and says nothing launches");
  const down = mcp(deadHub);
  try {
    await down.rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "parity", version: "0" } });
    const cachedMcp = await down.call("relay_advise", { cards: CARDS });
    ok(cachedMcp.source === "cached" && cachedMcp.decisionHash === a.decisionHash, "MCP gives the same cached decision with the hub down");
    const noLaunch = await down.call("relay_dispatch", { decisionId: a.decision.id });
    ok(noLaunch.admitted === 0 && noLaunch.results[0].code === "hub_unreachable", "MCP dispatch with the hub down admits nothing");
    const cap = await down.call("relay_capacity", {});
    ok(cap.localOnly === true && cap.dispatchToken === null && cap.envelope?.snapshotId === undefined, "relay_capacity with no cached view is localOnly with no token");
  } finally { down.stop(); }
  const deadDispatch = await cli("dispatch.mjs", ["--decision", a.decision.id, "--json"], deadHub);
  ok(deadDispatch.code === 3 && JSON.parse(deadDispatch.out).results[0].code === "hub_unreachable", "CLI dispatch with the hub down admits nothing and exits 3");

  // ---- a hub without the dispatcher routes (404) behaves as unavailable, not as a refusal ----
  hub.setMode("legacy");
  const old = JSON.parse((await cli("advise.mjs", pin, hub.base, JSON.stringify({ cards: CARDS }))).out);
  ok(old.source === "cached" && old.unavailable.status === 404, "an older hub's 404 falls back to cached advice");
  hub.setMode("pg");

  // ---- #14742 (after the cache checks: these replace the cached decision): card numbers resolve to the hub's own WorkCards, pinned to the snapshot they came from ----
  const ready = PINNED.snapshot.readyQueue;
  const byNumber = plan({ snapshot: PINNED.snapshot, policy: PINNED.policy, cards: ready });
  const sentBefore = hub.seen.advise.length;
  const flags = await cli("advise.mjs", ["--json", "--snapshot", PINNED.snapshot.id, "--card", "3", "--card", "1", "--card", "2"], hub.base);
  const viaFlags = JSON.parse(flags.out);
  const viaStdin = JSON.parse((await cli("advise.mjs", ["--json", "--snapshot", PINNED.snapshot.id], hub.base, JSON.stringify({ cards: [1, 2, 3] }))).out);
  const viaMcpNumbers = await server.call("relay_advise", { cards: [2, 3, 1], snapshotId: PINNED.snapshot.id });
  ok(flags.code === 0 && viaFlags.source === "hub" && viaFlags.decisionHash === canonicalHash(byNumber),
    `--card N resolves through the hub and plans the stored cards (${flags.err.slice(0, 200)})`);
  ok(viaStdin.decisionHash === viaFlags.decisionHash && viaMcpNumbers.decisionHash === viaFlags.decisionHash,
    "--card, {cards:[N]} on stdin and relay_advise with numbers give the identical decision hash (D1)");
  ok(hub.seen.advise.slice(sentBefore).every((r) => canonicalHash(r.cards) === canonicalHash(ready) && r.snapshotId === PINNED.snapshot.id),
    "every surface sent the hub's own WorkCards, byte for byte, pinned to the given snapshot");
  ok(hub.seen.capacity.slice(-3).every((id) => id === PINNED.snapshot.id), "the card lookup reads the pinned snapshot, not a fresh one");
  const unpinned = JSON.parse((await cli("advise.mjs", ["--json", "--card", "1"], hub.base)).out);
  ok(unpinned.source === "hub" && hub.seen.advise.at(-1).snapshotId === PINNED.snapshot.id,
    "with no --snapshot the advice is pinned to the snapshot the cards were read from");
  const sentNow = hub.seen.advise.length;
  const notReady = await cli("advise.mjs", ["--json", "--card", "1", "--card", "4"], hub.base);
  const nr = JSON.parse(notReady.out);
  ok(notReady.code === 1 && nr.code === "card_not_ready" && nr.cards.join() === "4" && hub.seen.advise.length === sentNow,
    "a card outside the ready queue is refused by number before anything is planned");
  const nrMcp = await server.call("relay_advise", { cards: [4] });
  ok(nrMcp.code === "card_not_ready" && hub.seen.advise.length === sentNow, "relay_advise refuses the same card the same way");
  const nrText = await cli("advise.mjs", ["--card", "4"], hub.base);
  ok(nrText.out.startsWith("ADVICE REFUSED: card_not_ready (HTTP 409) for #4"), "the human rendering names the card that is not ready");
  const gone = JSON.parse((await cli("advise.mjs", ["--json", "--snapshot", "s-gone", "--card", "1"], hub.base)).out);
  ok(gone.source === "refused" && gone.code === "snapshot_gone" && hub.seen.advise.length === sentNow, "a pinned snapshot the hub no longer has is refused as snapshot_gone");

  // ---- D13: one brief for every harness, no Claude-only step; connect writes it for Codex ----
  const brief = orchestratorBrief();
  ok(!/\b(Agent tool|Workflow|sub-?agent|skill|Claude-specific)\b/i.test(brief) && /Codex/.test(brief), "the brief names Codex and needs no Claude-only tool");
  ok(sessionBrief({ busDir: join(W, ".agent-bus"), now: NOW }).endsWith(brief), "the session brief ends with the same dispatch rule");
  const stubBin = join(W, "stub-bin");
  mkdirSync(stubBin, { recursive: true });
  writeFileSync(join(stubBin, "codex"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(stubBin, "codex"), 0o755);
  const connectEnv = { ...env(hub.base), PATH: `${stubBin}:${dirname(process.execPath)}:/usr/bin:/bin` };
  const connect = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [join(ROOT, "bin", "connect.mjs")], { cwd: W, env: connectEnv, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.on("close", (code) => resolve({ code, out }));
  });
  const c1 = await connect();
  const agentsMd = readFileSync(join(W, ".codex", "AGENTS.md"), "utf8");
  ok(c1.code === 0 && agentsMd.includes(brief) && /orchestrator brief written/.test(c1.out), "connect writes the same brief into Codex's AGENTS.md");
  await connect();
  ok(readFileSync(join(W, ".codex", "AGENTS.md"), "utf8") === agentsMd, "a second connect leaves the brief block unchanged");
} finally {
  server?.stop();
  await hub.stop();
}

console.log(`\ntest-parity: ${passed} passed`);
process.exit(0);
