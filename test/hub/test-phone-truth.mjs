import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { verifyGateStale } from "../../lib/verify-gate-state.mjs";
import { seatUsageProvider } from "../../lib/seat-usage-provider.mjs";

const root = new URL("../../", import.meta.url).pathname;
mkdirSync(resolve(root, ".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(resolve(root, ".agent-bus-out/phone-truth-"));
const previousBus = process.env.AGENT_BUS_DIR;
process.env.AGENT_BUS_DIR = dir;
writeFileSync(resolve(dir, "config.json"), JSON.stringify({ frozenProjects: ["paused-demo"] }));
after(() => {
  if (previousBus === undefined) delete process.env.AGENT_BUS_DIR;
  else process.env.AGENT_BUS_DIR = previousBus;
  rmSync(dir, { recursive: true, force: true });
});

async function routeModule(file) {
  if (!process.env.TRUTH_BASE) return import(pathToFileURL(resolve(root, file)).href);
  const source = execFileSync("git", ["show", `${process.env.TRUTH_BASE}:${file}`], { cwd: root, encoding: "utf8" })
    .replace(/from "(\.\.?\/[^\"]+)"/g, (_, path) => `from "${pathToFileURL(resolve(root, dirname(file), path)).href}"`);
  return import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
}
const { routeCards } = await routeModule("hub/routes/cards.mjs");
const { routeAdmin } = await routeModule("hub/routes/admin.mjs");
const now = Date.UTC(2026, 11, 19);
const day = 86_400_000;
const gate = (extra = {}) => ({ id: 1, project: "demo", status: "open", claim: "Verify #42", ts: now - 48 * day, ...extra });

test("gate lifecycle covers paused, closed, idle, recent work, multiple refs and unknown timestamps", () => {
  const classify = (g, extra = {}) => verifyGateStale(g, { now, ...extra });
  assert.equal(classify(gate(), { frozenProjects: ["demo"] }).reason, "project paused");
  assert.equal(classify(gate(), { projectMeta: { demo: { paused: true } } }).reason, "project paused");
  for (const status of ["done", "failed", "stale", "cancelled"]) {
    assert.equal(classify(gate(), { cards: [{ id: 42, project: "demo", status }] }).reason, "card closed");
  }
  assert.equal(classify(gate()).reason, "no activity for 14 days");
  assert.equal(classify(gate(), { cards: [{ id: 42, project: "demo", status: "doing", updated: now }] }), null);
  assert.equal(classify(gate({ ts: now - 14 * day })), null);
  assert.equal(classify(gate({ ts: 0 })), null);
  assert.equal(classify(gate({ status: "verified" })), null);
  assert.equal(classify(gate({ ts: now, claim: "#42 and #43" }), {
    cards: [{ id: 42, project: "demo", status: "done" }, { id: 43, project: "demo", status: "doing" }],
  }), null);
  assert.equal(classify(gate({ ts: now }), { cards: [{ id: 42, project: "elsewhere", status: "done" }] }), null);
});

test("verify-gates returns derived staleness without deciding or modifying gates", async () => {
  const gates = [gate(), gate({ id: 2, project: "paused-demo", ts: now }), gate({ id: 3, ts: now }),
    gate({ id: 4, project: "closed-demo", ts: now })];
  const before = structuredClone(gates);
  let response;
  await routeCards({ req: { method: "GET" }, P: "/verify-gates", q: {}, ctx: {
    state: { verifyGates: gates, tasks: [{ id: 42, project: "closed-demo", status: "done" }], projectMeta: {} },
    canon: x => x, filterReadable: (_, rows) => rows, now: () => now,
    json: (_, code, body) => { assert.equal(code, 200); response = body; },
  } });
  assert.deepEqual(response.gates.map(g => g.stale?.reason ?? null),
    ["no activity for 14 days", "project paused", null, "card closed"]);
  assert.deepEqual(gates, before);
});

test("peer read supplies normalized provider and newest readable assigned card, never a status title", async () => {
  let response;
  const tasks = [
    { id: 1, project: "demo", assignee: "glm-2:demo", title: "Old", status: "done", updated: now },
    { id: 2, project: "demo", assignee: "glm-2:demo", title: "Build", status: "doing", updated: now - 100 },
    { id: 3, project: "demo", assignee: "glm-2:demo", title: "Verify", status: "testing", updated: now },
    { id: 4, project: "hidden", assignee: "glm:hidden", title: "Private", status: "doing", updated: now },
  ];
  await routeAdmin({ req: { method: "GET" }, P: "/peers", q: {}, ctx: {
    state: { tasks, peers: {
      "glm-2:demo": { llm: "glm-2", project: "demo", machine: "linuxbox", status: "active in demo", lastSeen: now },
      "glm:hidden": { agent: "glm", project: "hidden", lastSeen: now },
    } },
    filterReadable: (_, rows) => rows.filter(row => row.project !== "hidden"), filterDiscoverable: (_, rows) => rows,
    prunePeers() {}, now: () => now, ONLINE_MS: day, PEER_TTL_MS: day, healthOf: () => "ok",
    overseer: { peerKindOf: () => "agent" },
    json: (_, code, body) => { assert.equal(code, 200); response = body; },
  } });
  assert.equal(response.peers[0].provider, "glm");
  assert.equal(response.peers[0].machine, "linuxbox");
  assert.equal(response.peers[0].currentCard.id, 3);
  assert.equal(response.peers[0].currentCard.title, "Verify");
  assert.equal(response.peers[1].provider, "glm");
  assert.equal(response.peers[1].currentCard, null);
});

test("desktop provider mapping handles numbered seats, agent metadata and aliases", () => {
  for (const llm of ["glm", "glm-2", "GLM (Z.AI)", "z.ai", "zai-coding-plan", "zhipu"]) {
    assert.equal(seatUsageProvider({ llm }), "glm");
  }
  assert.equal(seatUsageProvider({ session: "glm-2:demo" }), "glm");
  assert.equal(seatUsageProvider({ session: "other:demo", agent: "codex-15" }), "codex");
  assert.equal(seatUsageProvider({ llm: "moonshot" }), "kimi");
  assert.equal(seatUsageProvider({ llm: "unknown-provider" }), "unknown-provider");
});
