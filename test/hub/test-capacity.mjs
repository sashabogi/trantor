#!/usr/bin/env node
// #14653: GET /capacity on an enforce hub — the merged ledger: budgets from the balance snapshots,
// burn rate from turn telemetry (aggregates for totals, per-seat rows scoped to the reader),
// machine rows from the /machines/health MIRROR (extended fields, core-field parity with the
// owner's 400s, staleness), and seats with their last turn.

// Hermetic: temp data dir, no provider network.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrCreate } from "../../lib/identity.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const outDir = join(ROOT, ".agent-bus-out");
mkdirSync(outDir, { recursive: true });

let passed = 0;
const ok = (condition, name, detail = "") => {
  assert.ok(condition, `${name}${detail ? ` — ${detail}` : ""}`);
  passed++;
  console.log(`  ✓ ${name}`);
};
const dir = mkdtempSync(join(outDir, "capacity-hub-"));
const project = "projA";
const other = "projB";
const now = Date.now();
const owner = loadOrCreate("capacity-owner", "human");
const seatA = loadOrCreate(`glm-5:${project}`, "agent");
const seatB = loadOrCreate(`kimi-9:${other}`, "agent");
const macSession = loadOrCreate(`Workstation-A:${project}`, "agent");
const reader = loadOrCreate("watcher-cap", "human");

async function request(base, identity, path, payload, method = "POST") {
  const response = await sfetchJson(`${base}${path}`, { identity, payload, method });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

const GiB = 2 ** 30;
let sequence = 0;
function turnRow(overrides = {}) {
  sequence++;
  return {
    id: sequence.toString(16).padStart(32, "0"), v: 1, ts: now - 1000, persona: "glm-5", agent: "glm",
    project, machine: "remotehost", turn: sequence, trigger: "contract", card: 14653, model: "glm-5.3",
    duration_ms: 1250, tokens: 42, usage: { input: 40, output: 2 }, exit: 0, effExit: 0,
    outcome: "completed", verdict: "done", ...overrides,
  };
}

let hub;
try {
  hub = await startTestHub({ ticks: true, dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_HEALTH_STALE_MS: "400" } });
  const base = hub.base;
  ok((await request(base, owner, "/enroll", { name: owner.name, kind: "human", scopes: [{ project: "*", role: "owner" }] })).status === 200, "owner enrolls");
  for (const seat of [seatA, seatB, macSession]) {
    ok((await request(base, seat, "/enroll", { name: seat.name, kind: "agent" })).status === 200, `${seat.name} enrolls tofu with its default write scope`);
  }
  const { token } = (await request(base, owner, "/invite", { kind: "human", scopes: [{ project, role: "read" }] })).body;
  ok((await request(base, reader, "/enroll", { name: reader.name, kind: "human", token })).status === 200, "projA read-only reader enrolls");

  // ---- the mirror: beats land in the capacity registry with the extended fields -----------
  const beat = { machine: "remotehost", cpuPct: 34, memUsed: 21 * GiB, memTotal: 62 * GiB, cores: 16,
    memPressurePct: 19, swapUsed: 1 * GiB, swapTotal: 4 * GiB, diskFree: 120 * GiB, diskTotal: 480 * GiB, project };
  ok((await request(base, seatA, "/machines/health", beat)).status === 200, "an extended beat posts through the owner unchanged");

  let capacity = await request(base, reader, "/capacity", undefined, "GET");
  ok(capacity.status === 200, "GET /capacity answers a signed read");
  let remotehost = (capacity.body.machines || []).find((m) => m.machine === "remotehost");
  ok(remotehost && remotehost.cpuPct === 34 && remotehost.memUsed === 21 * GiB && remotehost.memTotal === 62 * GiB,
    "the mirrored beat carries the core numbers");
  ok(remotehost?.cores === 16 && remotehost?.memPressurePct === 19 && remotehost?.swapUsed === 1 * GiB
    && remotehost?.swapTotal === 4 * GiB && remotehost?.diskFree === 120 * GiB && remotehost?.diskTotal === 480 * GiB,
    "the extended fields (cores, pressure, swap, disk) survive the mirror");
  ok(remotehost?.heartbeat === true && remotehost?.stale === false && (remotehost?.ageMs ?? -1) >= 0, "a fresh beat is not stale and carries its age");

  // #19119: the desktop's machine screens read this route, which used to drop the disk.
  const health = await request(base, reader, "/machines/health", undefined, "GET");
  const seen = (health.body.machines || []).find((m) => m.machine === "remotehost");
  ok(seen?.diskFree === 120 * GiB && seen?.diskTotal === 480 * GiB && seen?.memPressurePct === 19 && seen?.stale === false,
    "GET /machines/health carries the disk and the memory pressure of the beat");
  ok(seen && !("guardian" in seen), "GET /machines/health leaves the guardian's names out");

  // Core-field parity: what the owner 400s, the mirror refuses too.
  ok((await request(base, seatA, "/machines/health", { ...beat, cpuPct: "lots" })).status === 400, "the owner still 400s a bad beat");
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  ok((capacity.body.machines || []).every((m) => m.cpuPct !== "lots" && Number.isFinite(m.cpuPct)),
    "a 400'd beat never reaches the capacity registry");

  // Lenient new fields: an implausible swap nulls, the beat itself survives.
  ok((await request(base, seatA, "/machines/health", { ...beat, swapUsed: 5 * GiB })).status === 200,
    "an implausible swap field does not sink the beat");
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  remotehost = (capacity.body.machines || []).find((m) => m.machine === "remotehost");
  ok(remotehost?.swapUsed === null && remotehost?.swapTotal === null, "implausible swap reads null, not a wrong number");

  // ---- seats: presence + last turn, scoped to the reader ----------------------------------
  ok((await request(base, seatA, "/register", { session: seatA.name, status: "working", project, machine: "remotehost", model: "glm-5.3", llm: "glm", kind: "agent" })).status === 200, "seatA registers with its machine and model");
  ok((await request(base, seatB, "/register", { session: seatB.name, status: "idle", project: other, machine: "macbook", model: "kimi", llm: "kimi", kind: "agent" })).status === 200, "seatB registers on the macbook");

  ok((await request(base, owner, "/send", { from: owner.name, to: seatA.name, text: "Contract #14662: keep the seat honest", project })).status === 200,
    "a direct wake-worthy message waits on seatA's delivery ledger");

  const rowsA = [turnRow(), turnRow({ tokens: 1000, outcome: "api-error", verdict: "exit 1", stderrTail: "mystery: frobnicate failed" })];
  const rowsB = [turnRow({ persona: "kimi-9", project: other, agent: "kimi", model: "kimi", machine: "macbook" })];
  const shippedA = await request(base, seatA, "/telemetry/turns", { rows: rowsA });
  const shippedB = await request(base, seatB, "/telemetry/turns", { rows: rowsB });
  ok(shippedA.status === 200 && shippedA.body.stored === 2 && shippedB.status === 200 && shippedB.body.stored === 1,
    "turn rows land in telemetry under each seat's signature");

  // ---- budgets: the pushed snapshot, windows and prepaid ----------------------------------
  const snap = {
    machine: "remotehost", ts: now, by: seatA.name,
    balances: [
      { provider: "claude", label: "Claude", kind: "windows", ok: true,
        windows: [{ name: "5h", usedPct: 40, resetsAt: now + 2 * 3600e3 }, { name: "7d", usedPct: 71, resetsAt: now + 4 * 86400e3 }] },
      { provider: "deepseek", label: "DeepSeek", kind: "prepaid", ok: true, remaining: 13.2, currency: "USD" },
      { provider: "openrouter", label: "OpenRouter", kind: "prepaid", ok: true, remaining: 2.1, currency: "USD" },
    ],
  };
  ok((await request(base, owner, "/balances", snap)).status === 200, "the balance snapshot posts");

  // ---- the merged ledger, as the projA reader sees it --------------------------------------
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  const providers = capacity.body.budgets?.providers || [];
  const claude = providers.find((p) => p.provider === "claude");
  const deepseek = providers.find((p) => p.provider === "deepseek");
  const openrouter = providers.find((p) => p.provider === "openrouter");
  ok(claude?.machine === "remotehost" && claude?.windows?.length === 2
    && claude.windows[0].name === "5h" && claude.windows[0].usedPct === 40 && claude.windows[0].resetsAt === now + 2 * 3600e3
    && claude.windows[1].name === "7d", "Claude lists every window with its reset");
  ok(deepseek?.remaining === 13.2 && deepseek?.currency === "USD", "prepaid balances ride along");
  ok(openrouter?.low === true && deepseek?.low === false, "low flags use the balances thresholds");

  const burn24 = capacity.body.burn?.windows?.["24h"];
  ok(burn24?.turns === 3 && burn24?.tokens === 1084, "burn totals aggregate every project's rows");
  ok((burn24?.bySeat || []).length === 1 && burn24.bySeat[0].persona === "glm-5" && burn24.bySeat[0].turns === 2,
    "per-seat burn is scoped to the reader's project");
  ok(burn24?.bySeat?.[0]?.failures === 1, "failed turns count as failures");

  let machines = capacity.body.machines || [];
  remotehost = machines.find((m) => m.machine === "remotehost");
  const macbook = machines.find((m) => m.machine === "macbook");
  ok(machines.length === 2 && machines[0].machine === "macbook", "machines sort by label");
  ok(remotehost?.seats === 1 && remotehost?.seatsOnline === 1, "remotehost counts its online seat");
  ok(macbook?.heartbeat === false && macbook?.cpuPct == null && macbook?.memUsed == null,
    "a machine presence knows but no runner beats lists with nulls");
  ok(macbook?.seats === 1, "the macbook's seat still counts");

  // ---- #14702: the operator's Mac, whose clients carry no machine label ---------------------
  // The grammar rejects "Workstation-A", so its sessions register with no machine; the hub still
  // knows the host from its balances snapshot and the "host:project" session id.
  ok((await request(base, macSession, "/register", { session: macSession.name, status: "orchestrating", project, kind: "orch" })).status === 200,
    "the Mac's orchestrator session registers with no machine label");
  ok((await request(base, owner, "/balances", { machine: "Workstation-A", ts: now, by: seatA.name, balances: [] })).status === 200,
    "the Mac's balances snapshot posts under its host name");
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  machines = capacity.body.machines || [];
  const macHost = machines.find((m) => m.machine === "Workstation-A");
  ok(machines.length === 3, "the Mac lists beside remotehost and macbook — no balances-only host row", JSON.stringify(machines.map((m) => m.machine)));
  ok(macHost?.heartbeat === false && macHost?.cpuPct == null && macHost?.ageMs == null && macHost?.stale === true,
    "the Mac row carries null health with no beat");
  ok(macHost?.seats === 1 && macHost?.seatsOnline === 1 && (macHost?.presenceAgeMs ?? -1) >= 0,
    "the Mac's unlabeled session counts via its host prefix");

  let seats = capacity.body.seats || [];
  const seatRow = seats.find(s => s.session === seatA.name);
  ok(seatRow && !seats.some(s => s.session === seatB.name), "the reader sees seatA and no projB seat", JSON.stringify(seats));
  ok(seatRow?.model === "glm-5.3" && seatRow?.machine === "remotehost" && seatRow?.online === true, "the seat row carries model, machine and liveness");
  ok(seatRow?.lastTurn?.ts === now - 1000 && seatRow?.lastTurn?.outcome === "api-error" && seatRow?.lastTurn?.model === "glm-5.3",
    "the seat's last turn carries ts, outcome and the real model");
  ok(seatRow?.lastTurn?.stderrTail === "mystery: frobnicate failed", "capacity retains the unrecognized failure's stderr tail");
  ok(seatRow?.unconsumedWork?.count === 1 && seatRow?.flags.length === 0,
    "young direct work is visible but is not yet a turnless fault");
  const projects = await request(base, reader, "/projects", undefined, "GET");
  const boardAgent = (projects.body.projects || []).find(p => p.project === project)?.agents.find(a => a.session === seatA.name);
  ok(boardAgent?.unconsumedWork?.count === 1 && boardAgent.health === "ok" && boardAgent.flags.length === 0,
    "the board shares the same delivery-ledger view without flagging young work");

  // ---- the owner sees everything ------------------------------------------------------------
  capacity = await request(base, owner, "/capacity", undefined, "GET");
  seats = capacity.body.seats || [];
  ok(seats.length === 4 && seats.some((s) => s.session === seatB.name) && seats.some((s) => s.session === "Workstation-A:projA"),
    "the owner sees both projects' seats, the human sender and the Mac's unlabeled session");
  const bySeat24 = capacity.body.burn?.windows?.["24h"]?.bySeat || [];
  ok(bySeat24.length === 2 && bySeat24.some((s) => s.persona === "kimi-9"), "the owner's per-seat burn spans projects");

  // ---- crew spend: scrooge one-shot receipts join the burn view (#14671) ---------------------
  // Real dollars only — the hub host's ledger, the same file /economics reads; failures cost
  // nothing and never appear. The hub's HOME is this test dir, so the fixture is hermetic.
  const ledgerDir = join(dir, ".token-scrooge");
  mkdirSync(ledgerDir, { recursive: true });
  const nowS = Math.floor(now / 1000);
  writeFileSync(join(ledgerDir, "calls.jsonl"), [
    JSON.stringify({ ts: nowS - 600, provider: "deepseek", model: "deepseek-v4-pro", task: "code", project, cwd: dir, tokens_in: 1000, tokens_out: 200, cost_usd: 0.00123, duration_ms: 5000, ok: true }),
    JSON.stringify({ ts: nowS - 5000, provider: "openrouter", model: "or-model", task: "code", project: other, cwd: dir, tokens_in: 500, tokens_out: 100, cost_usd: 0.0005, duration_ms: 3000, ok: true }),
    JSON.stringify({ ts: nowS - 700, provider: "deepseek", model: "deepseek-v4-pro", task: "code", project, cwd: dir, ok: false, error: "HTTP 429", duration_ms: 100 }),
    "not-json",
  ].join("\n") + "\n");
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  const spend24 = capacity.body.burn?.windows?.["24h"];
  const spend1h = capacity.body.burn?.windows?.["1h"];
  ok(spend24?.spendUsdMicros === 1730, "crew USD spend joins the burn totals ($0.00123 + $0.0005, failures and junk lines excluded)");
  ok(spend24?.spendBilledUsdMicros === 0 && spend24?.spendEstimatedUsdMicros === 1730, "scrooge receipts are labelled estimated, never billed");
  ok(spend24?.spendUnknownCount === 0, "unknown receipts count separately and never sum as zero");
  ok(spend1h?.spendUsdMicros === 1230, "the 1h window counts only recent receipts");
  const oneShotSeat = (spend1h?.bySeat || []).find((s) => s.persona === "");
  ok(oneShotSeat && oneShotSeat.spendUsdMicros === 1230 && oneShotSeat.project === project && oneShotSeat.spendCalls === 1,
    "the one-shot seat row carries its project's spend");
  ok((spend24?.bySeat || []).every((s) => s.project !== other), "the projA reader never sees projB's spend rows");
  ok(spend24?.turns === 3 && spend24?.tokens === 1084, "adding spend leaves the turn/token burn untouched");

  // ---- staleness and auth -------------------------------------------------------------------
  await hub.later(500);   // > RELAY_HEALTH_STALE_MS=400
  capacity = await request(base, reader, "/capacity", undefined, "GET");
  machines = capacity.body.machines || [];
  ok(machines.every((m) => m.stale === true) && capacity.body.staleAfterMs === 400,
    "a beat older than the stale window reads stale with the window echoed");

  const unsigned = await fetch(`${base}/capacity`);
  ok(unsigned.status === 401, "an unsigned read is refused under enforce");
} finally {
  await hub.stop();
}

// #17509 — the pure views. Kimi answers ISO reset strings, which a Number() read dropped to null
// (the ledger never printed a Kimi reset); and a collector re-serving a dead last-good row published
// ok:true over it, which read "2% left" for three days after the login died.
{
  const { providerBudgetState, budgetsView } = await import("../../lib/capacity.mjs");
  const nowMs = Date.now();
  const live = { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 96, resetTime: new Date(nowMs + 5 * 86400e3).toISOString() };
  const [row] = budgetsView({ state: { balancesByMachine: { remotehost: { ts: nowMs, entries: [live] } } }, nowMs }).providers;
  ok(row.resetTime === nowMs + 5 * 86400e3, "an ISO resetTime (Kimi's shape) reaches the ledger as epoch ms");
  ok(providerBudgetState(row, { nowMs }).usable === true && row.low === false, "a live quota row is a budget");

  const REJECTED = "Kimi Code token refresh rejected (HTTP 400 invalid_grant); log in to Kimi Code again";
  const mac = { provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 2,
    resetTime: new Date(nowMs - 2 * 86400e3).toISOString(), stale: true, observedAt: nowMs - 3 * 86400e3, ageMs: 3 * 86400e3,
    probeError: REJECTED, error: REJECTED };
  const [macRow] = budgetsView({ state: { balancesByMachine: { MacBook: { ts: nowMs, entries: [mac] } } }, nowMs }).providers;
  ok(macRow.probeError === REJECTED && macRow.observedAt === mac.observedAt, "the collector's last-good marker rides along to the ledger");
  const dead = providerBudgetState(macRow, { nowMs });
  ok(dead.usable === false && dead.state === "signed_out" && dead.detail.startsWith("Kimi Code token refresh rejected"),
    `a kept row outlived by its window is the probe failure it carries — never "2% left" (got ${JSON.stringify(dead)})`);
  const fresh = providerBudgetState({ ...mac, observedAt: nowMs - 60e3, resetTime: nowMs + 5 * 86400e3 }, { nowMs });
  ok(fresh.usable === true, "a kept reading inside its horizon with its window still open remains a budget");
  const expiredRow = { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, via: "oauth", reason: "token_expired", error: "Kimi Code login token expired; open Kimi Code to refresh" };
  ok(providerBudgetState(expiredRow, { nowMs }).state === "signed_out", "an expired Kimi token reads signed out — no seat is routed there");
}

console.log(`\ntest-capacity: ${passed} passed`);
process.exit(0);
