#!/usr/bin/env node
// #17933: where a lease guards the project, a person still answers and an asker still takes its question back.
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { instanceHeaders, loadOrCreate, loadOrCreateInstance, signRequest } from "../../lib/identity.mjs";
import { leaseClient } from "../../lib/orchestration.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

scrubIdentityEnv();
const dir = mkdtempSync(join(tmpdir(), "request-leases-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir });
const project = "demo", LEAD = "laptop:demo", SEAT = "codex:demo";
let hub, owner, lead, seat, phone, instance, lease;

async function post(who, path, payload) {
  const body = JSON.stringify(payload);
  const signer = who === lead && instance ? instance : who;
  const headers = { "content-type": "application/json", ...signRequest(signer, { method: "POST", path, body }) };
  if (signer !== who) Object.assign(headers, instanceHeaders(instance));
  const res = await fetch(hub.base + path, { method: "POST", body, headers });
  return { ok: res.ok, status: res.status, json: await res.json() };
}
async function ok(who, path, payload) {
  const res = await post(who, path, payload);
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return res.json;
}
async function enroll(name, { kind = "agent", role = "write", scope = project } = {}) {
  const identity = loadOrCreate(name, kind);
  const { token } = await ok(owner, "/invite", { scopes: [{ project: scope, role }], ttlSec: 600, kind });
  await ok(identity, "/enroll", { token, name, kind });
  return identity;
}
async function stored(ref) {
  const path = `/person-requests?project=${project}&state=all`;
  const res = await fetch(hub.base + path, { headers: signRequest(owner, { method: "GET", path }) });
  return (await res.json()).requests.find(row => row.ref === ref);
}

before(async () => {
  lead = loadOrCreate(LEAD, "agent");
  const hosts = [[LEAD, "laptop", lead], ["studio:demo", "studio", loadOrCreate("studio:demo", "agent")]]
    .map(([session, machine, { pubkey }]) => ({ machine, session, pubkey, checkout: dir, agent: "claude" }));
  const config = join(dir, "orchestration.json");
  writeFileSync(config, JSON.stringify({ projects: { [project]: { enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1, hosts } } }));
  hub = await startTestHub({ dir, env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu",
    TRANTOR_ORCHESTRATION_FILE: config } });
  owner = loadOrCreate("operator", "human");
  await ok(owner, "/enroll", { name: "operator", kind: "human" });
  await enroll(LEAD);
  instance = loadOrCreateInstance(lead, "one");
  await ok(lead, "/register", { session: LEAD, project, kind: "orch" });
  seat = await enroll(SEAT);
  await ok(seat, "/register", { session: SEAT, project, kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1", role: "seat" });
  phone = await enroll("phone", { kind: "human", role: "approver", scope: "*" });
  lease = leaseClient({ ...hosts[0], project }, (path, body) => post(lead, path, body));
  await lease.beat();
});
after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });

const leadPost = (path, payload) => post(lead, path, lease.decorate(path, payload));
async function ask(words) {
  const { task } = await ok(seat, "/task", { project, title: words, by: SEAT, assignee: SEAT, status: "doing" });
  return (await ok(seat, "/send", { from: SEAT, to: "owner", project, kind: "ask", text: `❓ ask on #${task.id}: ${words}` })).id;
}

test("the phone's approver key answers, on both routes", async () => {
  const one = await ask("Red?"), two = await ask("Blue?");
  await ok(phone, "/send", { from: "phone", to: SEAT, project, kind: "delivery", re: one, text: "Yes" });
  await ok(phone, "/person-requests/answer", { ask: two, state: "answered", text: "No" });
  assert.deepEqual([(await stored(one)).by, (await stored(two)).outcome.text], ["phone", "No"]);
});

test("an agent with the approver role and a person without it still answer nothing", async () => {
  const boss = await enroll("boss:demo", { role: "approver" }), writer = await enroll("writer", { kind: "human" });
  const id = await ask("Green?");
  for (const [who, from] of [[boss, "boss:demo"], [writer, "writer"]]) {
    assert.equal((await post(who, "/send", { from, to: SEAT, project, kind: "delivery", re: id, text: "Yes" })).status, 409);
    assert.equal((await post(who, "/person-requests/answer", { ask: id, state: "answered", text: "Yes" })).ok, false);
  }
  assert.equal((await stored(id)).state, "open");
});

test("the lead and a seat take their own question back", async () => {
  const { task } = await ok(lead, "/task", { project, title: "plan", by: LEAD });
  const sent = await leadPost("/send", { from: LEAD, to: "owner", project, kind: "ask", text: `❓ ask on #${task.id}: Which day?` });
  assert.equal(sent.status, 200, JSON.stringify(sent.json));
  const back = await leadPost("/person-requests/answer", { ask: sent.json.id, state: "withdrawn", by: LEAD });
  assert.equal(back.status, 200, JSON.stringify(back.json));
  const mine = await ask("Yellow?");
  await ok(seat, "/person-requests/answer", { ask: mine, state: "withdrawn", by: SEAT });
  assert.deepEqual([(await stored(sent.json.id)).state, (await stored(mine)).state], ["withdrawn", "withdrawn"]);
});
