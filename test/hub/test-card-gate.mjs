#!/usr/bin/env node
// #17851: a card's check is set by the orchestrator or the operator, never by the seat doing the work.
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

scrubIdentityEnv();
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "card-gate-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir });
const project = "gp", ORCH = "mac:gp", SEAT = "codex:gp";
let hub, owner, orch, seat;

async function call(identity, method, path, payload) {
  const body = payload && JSON.stringify(payload);
  const res = await fetch(hub.base + path, { method, body,
    headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
  return { status: res.status, json: await res.json() };
}
const post = (who, path, payload) => call(who, "POST", path, payload);
const card = async id => (await call(orch, "GET", `/card?project=${project}&id=${id}`)).json.task;

async function enroll(name, kind, extra = {}) {
  const identity = loadOrCreate(name, "agent");
  const inv = await post(owner, "/invite", { scopes: [{ project, role: "write" }], ttlSec: 600 });
  await post(identity, "/enroll", { token: inv.json.token, name, kind: "agent" });
  await post(identity, "/register", { session: name, project, kind, ...extra });
  return identity;
}
const boot = () => startTestHub({ dir, env: { AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });

before(async () => {
  hub = await boot();
  owner = loadOrCreate("operator", "human");
  assert.equal((await post(owner, "/enroll", { name: "operator", kind: "human" })).status, 200);
  orch = await enroll(ORCH, "orch");
  seat = await enroll(SEAT, "agent", { persona: "codex", agent: "codex", adapterVersion: "1" });
});
after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });

const make = async (extra = {}) => (await post(orch, "/task",
  { project, title: "work", assignee: SEAT, status: "doing", by: ORCH, gate: "node test/x.mjs", ...extra })).json.task;

test("the orchestrator and the operator set, change and remove the check, and the card log says so", async () => {
  const t = await make();
  assert.equal(t.gate, "node test/x.mjs");
  assert.equal((await post(owner, "/task/update", { id: t.id, gate: "npm test", by: "operator" })).json.task.gate, "npm test");
  const cleared = (await post(orch, "/task/update", { id: t.id, gate: "", by: ORCH })).json.task;
  assert.equal("gate" in cleared, false);
  assert.deepEqual(cleared.log.map(e => [e.by, e.text]), [[ORCH, "check set: node test/x.mjs"], ["operator", "check set: npm test"],
    [ORCH, "check removed"]]);
});

test("G4: the seat cannot set, change or remove a check, and nothing else in the request happens", async () => {
  const t = await make();
  for (const gate of ["true", "", null]) {
    const r = await post(seat, "/task/update", { id: t.id, gate, status: "testing", note: "n", by: SEAT });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.match(r.json.error, /only the orchestrator or the operator/);
  }
  const now = await card(t.id);
  assert.equal(now.gate, "node test/x.mjs");
  assert.equal(now.status, "doing");
  assert.equal((await post(seat, "/task", { project, title: "mine", gate: "true", by: SEAT })).status, 403);
  const plain = await post(seat, "/task/update", { id: t.id, status: "testing", note: "n", by: SEAT });
  assert.equal(plain.status, 200, "its other moves still work");
});

test("G4: signing as itself while claiming another name, or calling itself an orchestrator, does not help", async () => {
  const t = await make();
  await post(seat, "/task/update", { id: t.id, gate: "true", by: ORCH });
  assert.equal((await card(t.id)).gate, "node test/x.mjs");
  await post(seat, "/register", { session: SEAT, project, kind: "orch" });
  assert.equal((await post(seat, "/task/update", { id: t.id, gate: "true", by: SEAT })).status, 403);
  await post(seat, "/register", { session: SEAT, project, kind: "agent" });
});

test("G4: a seat that unregisters and comes back as an orchestrator is still a seat, also after a hub restart", async () => {
  const t = await make();
  const change = who => post(who, "/task/update", { id: t.id, gate: "true", by: SEAT });
  assert.equal((await post(seat, "/unregister", { session: SEAT, project })).json.removed, true);
  await post(seat, "/register", { session: SEAT, project, kind: "orch" });
  assert.equal((await change(seat)).status, 403);
  assert.equal((await post(seat, "/task", { project, title: "mine", gate: "true", by: ORCH })).status, 403);
  await new Promise(done => setTimeout(done, 1200));
  await hub.stop(); hub = await boot();
  await post(seat, "/unregister", { session: SEAT, project });
  await post(seat, "/register", { session: SEAT, project, kind: "orch" });
  assert.equal((await change(seat)).status, 403);
  assert.equal((await card(t.id)).gate, "node test/x.mjs");
  await post(seat, "/register", { session: SEAT, project, kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1" });
});

test("the project's orchestrator chooses on every card: its own, the operator's, and one from before the upgrade", async () => {
  const change = (who, by, id) => post(who, "/task/update", { id, gate: "npm test", by });
  const own = await make({ assignee: ORCH, status: "doing" });
  await post(orch, "/task/update", { id: own.id, status: "testing", by: ORCH });
  const theirs = (await post(owner, "/task", { project, title: "filed by the operator", assignee: ORCH, by: "operator" })).json.task;
  for (const id of [own.id, theirs.id]) assert.equal((await change(orch, ORCH, id)).status, 200);
});

test("G4: a key nobody knows as orchestrator may not, and seat wins over orchestrator", async () => {
  const t = await make();
  const change = (who, by) => post(who, "/task/update", { id: t.id, gate: "true", by });
  const fresh = await enroll("fresh:gp", "agent");
  assert.equal((await change(fresh, "fresh:gp")).status, 403);
  const both = await enroll("both:gp", "orch");
  assert.equal((await change(both, "both:gp")).status, 200);
  const run = { persona: "both", agent: "codex", adapterVersion: "1", role: "seat" };
  await post(both, "/register", { session: "both:gp", project, kind: "agent", ...run });
  await post(both, "/register", { session: "both:gp", project, kind: "orch" });
  assert.equal((await change(both, "both:gp")).status, 403);
});

test("an orchestrator started by the runner counts as one, and an older runner does not brand it a seat", async () => {
  const t = await make();
  const change = (who, by) => post(who, "/task/update", { id: t.id, gate: "npm test", by });
  const run = { persona: "codex", agent: "codex", adapterVersion: "1" };
  const older = await enroll("codex-orch:gp", "agent", run);
  assert.equal((await change(older, "codex-orch:gp")).status, 403, "it has not said so yet");
  await post(older, "/register", { session: "codex-orch:gp", project, kind: "agent", ...run, role: "orchestrator" });
  assert.equal((await change(older, "codex-orch:gp")).status, 200);
});

test("a key in a check is refused and shows up nowhere", async () => {
  const secret = "sk-" + "a1".repeat(12);
  const t = await make();
  for (const r of [await post(orch, "/task/update", { id: t.id, gate: "curl " + secret, by: ORCH }),
    await post(orch, "/task", { project, title: "x", gate: "curl " + secret, by: ORCH })]) {
    assert.equal(r.status, 400);
    assert.match(r.json.error, /looks like a key/);
    assert.doesNotMatch(JSON.stringify(r.json), /a1a1/);
  }
  assert.doesNotMatch(JSON.stringify(await card(t.id)), /a1a1/);
});

test("a bad check is refused whole", async () => {
  const t = await make();
  assert.equal((await post(orch, "/task/update", { id: t.id, gate: "a\nb", by: ORCH })).status, 400);
  assert.equal((await post(orch, "/task/update", { id: t.id, gate: "x".repeat(501), by: ORCH })).status, 400);
  assert.equal((await card(t.id)).gate, "node test/x.mjs");
});

function mcp(session) {
  const proc = spawn(process.execPath, [join(ROOT, "mcp.mjs")], { cwd: dir, stdio: ["pipe", "pipe", "ignore"],
    env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: busDir, RELAY_URL: hub.base, RELAY_SESSION: session, RELAY_PROJECT: project,
      RELAY_HEARTBEAT_MS: "600000" } });
  const waiting = new Map(); let buf = "", id = 0;
  proc.stdout.on("data", d => { buf += d; for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
    const m = JSON.parse(buf.slice(0, i)); waiting.get(m.id)?.(m); } });
  const send = (method, params) => new Promise((done, fail) => {
    setTimeout(() => fail(new Error(method + " timed out")), 20_000).unref();
    waiting.set(++id, done); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"); });
  return { proc, tool: async (name, args) => (await send("tools/call", { name, arguments: args })).result,
    start: () => send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } }) };
}

test("the tools set, show and change the check, and tell a refused seat why", async () => {
  const a = mcp(ORCH), b = mcp(SEAT);
  try {
    await Promise.all([a.start(), b.start()]);
    const added = await a.tool("relay_task_add", { title: "via tool", assignee: SEAT, status: "doing", gate: "npm test" });
    assert.match(added.content[0].text, /check: npm test/);
    const id = Number(/#(\d+)/.exec(added.content[0].text)[1]);
    const moved = await b.tool("relay_task_move", { id, status: "doing", gate: "true" });
    assert.equal(moved.isError, true);
    assert.match(moved.content[0].text, /REFUSED.*only the orchestrator/);
    assert.equal((await a.tool("relay_task_move", { id, status: "doing", gate: "node a.mjs" })).structuredContent.moved, true);
    const seen = await b.tool("relay_board", { card: id });
    assert.match(seen.content[0].text, /check: node a\.mjs/);
    assert.equal(seen.structuredContent.card.gate, "node a.mjs");
  } finally { a.proc.kill(); b.proc.kill(); }
});

test("G10: the switch is off by default, the owner turns it, a seat cannot, and one project does not touch another", async () => {
  const path = p => `/projects/${p}/checks`;
  assert.deepEqual((await call(seat, "GET", path(project))).json, { on: false, by: "", at: 0,
    counts: { rounds: 0, firstGreen: 0, fixed: 0, gaveUp: 0, notSeat: 0 } });
  for (const who of [seat, orch]) assert.equal((await call(who, "PUT", path(project), { on: true })).status, 403);
  assert.equal((await call(owner, "PUT", path(project), { on: "yes" })).status, 400);
  assert.equal((await call(owner, "PUT", path(project), { on: true })).json.by, "operator");
  assert.equal((await call(seat, "GET", path(project))).json.on, true);
  assert.equal((await call(owner, "GET", path("other"))).json.on, false);
  assert.equal((await call(seat, "GET", path("other"))).status, 403);
  assert.equal((await call(owner, "GET", path("__proto__"))).status, 400);
  const policy = (await call(owner, "GET", `/projects/${project}/git-policy`)).json;
  assert.equal("checks" in policy, false, "older clients read that one strictly");
});

test("G12: counts per project, and a repeated report counts once", async () => {
  const report = (who, result, key) => post(who, `/projects/${project}/checks`, { result, key });
  for (const [result, key] of [["first-green", "a"], ["red", "b"], ["red", "b"], ["fixed", "c"], ["gave-up", "d"], ["not-seat", "e"]]) {
    assert.equal((await report(seat, result, key)).status, 200);
  }
  assert.equal((await report(seat, "nonsense", "f")).status, 400);
  assert.equal((await post(seat, "/projects/other/checks", { result: "red", key: "x" })).status, 403);
  const { counts, on } = (await call(owner, "GET", `/projects/${project}/checks`)).json;
  assert.deepEqual(counts, { rounds: 4, firstGreen: 1, fixed: 1, gaveUp: 1, notSeat: 1 });
  assert.equal(on, true, "a report does not touch the switch");
});

test("the command line reads and turns the switch", async () => {
  writeFileSync(join(busDir, "config.json"), JSON.stringify({ ownerIdentity: "operator" }));
  const run = (...args) => spawnSync(process.execPath, [join(ROOT, "bin/cli.mjs"), "autonomy", "checks", ...args, "--project", project],
    { cwd: dir, encoding: "utf8", timeout: 20_000, env: drillEnv({ HOME: dir, AGENT_BUS_DIR: busDir, RELAY_URL: hub.base }) });
  assert.match(run("off").stdout, /off for gp/);
  assert.match(run("on").stdout, /on for gp/);
  assert.match(run().stdout, /on for gp\n4 rounds · 1 passed first time/);
  assert.equal(run("maybe").status, 1);
});

test("the check survives a hub restart", async () => {
  const t = await make();
  await new Promise(done => setTimeout(done, 1200));
  await hub.stop(); hub = await boot();
  assert.equal((await card(t.id)).gate, "node test/x.mjs");
});
