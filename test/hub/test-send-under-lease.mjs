#!/usr/bin/env node
// Many sends of a leader at once: none may hold what its own save needs.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { generate, loadOrCreateInstance } from "../../lib/identity.mjs";
import { createPersistHealth } from "../../lib/persist-health.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

const PROJECTS = ["one", "two"];

async function leadingHub(t, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "send-lease-"));
  mkdirSync(join(dir, ".agent-bus"));
  const owner = { name: "owner", ...generate() };
  const leads = Object.fromEntries(PROJECTS.map(project => [project, { name: `main:${project}`, ...generate() }]));
  const config = join(dir, "orchestration.json");
  const host = (project, machine, pubkey) => ({ machine, session: `${machine}:${project}`, pubkey, checkout: dir, agent: "claude" });
  writeFileSync(config, JSON.stringify({ projects: Object.fromEntries(PROJECTS.map(project => [project, { enabled: true, hub: "http://127.0.0.1",
    mode: "ask", concurrency: 1, hosts: [host(project, "main", leads[project].pubkey), host(project, "spare", generate().pubkey)] }])) }));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", AGENT_BUS_DIR: join(dir, ".agent-bus"), TRANTOR_ORCHESTRATION_FILE: config, ...env } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const post = async (identity, path, payload) => {
    const r = await sfetchJson(hub.base + path, { payload, identity });
    return { status: r.status, json: await r.json() };
  };
  assert.equal((await post(owner, "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] })).status, 200);
  const instance = {}, generation = {};
  for (const project of PROJECTS) {
    const lead = leads[project];
    const invite = await post(owner, "/invite", { scopes: [{ project, role: "write" }] });
    assert.equal((await post(lead, "/enroll", { token: invite.json.token, name: lead.name, kind: "agent" })).status, 200);
    instance[project] = loadOrCreateInstance(lead, lead.pubkey.slice(0, 12));
    const lease = await post(instance[project], "/orchestrator/lease", { project, machine: "main" });
    assert.equal(lease.status, 200, JSON.stringify(lease.json));
    generation[project] = lease.json.generation;
  }
  const contract = (i, extra = { requestId: `job-${i}` }) => {
    const project = PROJECTS[i % 2];
    return post(instance[project], "/send", { project, from: leads[project].name, to: `s${i}:${project}`, kind: "contract", text: `Contract: job ${i}`,
      orchestratorGeneration: generation[project], ...extra });
  };
  return { hub, contract };
}

async function fortyAtOnce({ contract }) {
  const answers = await Promise.all(Array.from({ length: 40 }, (_, i) => contract(i)));
  assert.deepEqual([...new Set(answers.map(a => a.status))], [200], JSON.stringify(answers.find(a => a.status !== 200)?.json));
  assert.equal(new Set(answers.map(a => a.json.id)).size, 40);
  assert.equal((await contract(40)).status, 200, "and the hub goes on");
  return answers.map(a => a.json.id);
}

const pgUrl = c => c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;

test("JSON: forty contracts at once on two led projects", async t => { await fortyAtOnce(await leadingHub(t)); });

pgTest("Postgres: forty contracts at once on two led projects are all stored", async t => {
  const c = await postgresConnection();
  const org = `lease-${process.pid}`;
  const led = await leadingHub(t, { RELAY_STORE: "pg", RELAY_DATABASE_URL: pgUrl(c), RELAY_ORG_ID: org });
  const ids = await fortyAtOnce(led);
  const db = new pg.Client(c);
  await db.connect();
  t.after(() => db.end());
  const rows = (await db.query("SELECT id FROM messages WHERE org_id=$1", [org])).rows.map(r => Number(r.id));
  assert.deepEqual(ids.filter(id => !rows.includes(id)), []);

  // A save that gets no answer: the sender hears it, health says it, and the hub recovers by itself.
  await db.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`dispatcher:${org}`]);
  const waiting = await led.contract(41);
  assert.equal(waiting.status, 503);
  assert.equal(waiting.json.saved, false);
  const asked = Date.now();
  const old = await led.contract(42, {});
  assert.deepEqual([old.status, old.json.saved], [200, false], "a client without request ids must not send it again");
  assert.ok(Date.now() - asked < 4500, "and hears it before it stops waiting");
  const health = async () => (await (await fetch(led.hub.base + "/health")).json()).persist;
  const stuck = await eventually(async () => { const h = await health(); return !h.ok && h; }, "health to report the stuck save");
  assert.match(stuck.lastError, /database/);
  await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`dispatcher:${org}`]);
  await eventually(async () => (await health()).ok, "the hub to save again");
  const stored = async () => (await db.query("SELECT 1 FROM messages WHERE org_id=$1 AND id=ANY($2)", [org, [waiting.json.id, old.json.id]])).rowCount;
  await eventually(async () => await stored() === 2, "both messages to be stored");
});

test("health counts a save without an answer as a failure after ten seconds", () => {
  const health = createPersistHealth();
  health.started(1000);
  assert.equal(health.view(10_999).ok, true);
  const stuck = health.view(11_000);
  assert.equal(stuck.ok, false);
  assert.equal(stuck.failingSinceMs, 10_000);
  assert.match(stuck.lastError, /waiting for the database for 10 s/);
  health.succeeded();
  assert.deepEqual(health.view(20_000), { ok: true, failingSinceMs: 0, lastError: "", retries: 0 });
});
