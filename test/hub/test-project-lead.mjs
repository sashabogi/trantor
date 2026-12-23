// Work and answers for a project go to the session that holds its lease, never to one that only calls itself orchestrator.
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { instanceHeaders, loadOrCreate, loadOrCreateInstance, signRequest } from "../../lib/identity.mjs";
import { registeredOrchestrator } from "../../lib/orchestrator-target.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

scrubIdentityEnv();
const dir = mkdtempSync(join(tmpdir(), "project-lead-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir });
const project = "demo", LAPTOP = "laptop:demo", STUDIO = "studio-mac:demo", NEWER = "newer:demo", SEAT = "codex:demo";
const leased = new Map();
let hub, owner, newer, seat;

async function call(identity, method, path, payload) {
  const body = payload && JSON.stringify(payload);
  const instance = leased.get(identity.name)?.instance;
  const res = await fetch(hub.base + path, { method, body, headers: { "content-type": "application/json",
    ...signRequest(instance || identity, { method, path, body }), ...(instance ? instanceHeaders(instance) : {}) } });
  return { status: res.status, json: await res.json() };
}
const post = (who, path, payload) => call(who, "POST", path, payload);
async function ok(promise) {
  const result = await promise;
  assert.equal(result.status, 200, JSON.stringify(result.json));
  return result.json;
}
async function enroll(name) {
  const identity = loadOrCreate(name, "agent");
  const { token } = await ok(post(owner, "/invite", { scopes: [{ project, role: "write" }], ttlSec: 600 }));
  await ok(post(identity, "/enroll", { token, name, kind: "agent" }));
  return identity;
}
const heard = async (who, name, words) => (await ok(call(who, "GET", `/inbox?session=${encodeURIComponent(name)}&since=0&peek=1`)))
  .messages.filter(m => m.to === name && m.text.includes(words));

async function takeLease(name, extra = {}) {
  const { identity, machine } = leased.get(name);
  return (await ok(post(identity, "/orchestrator/lease", { project, machine, ...extra }))).generation;
}
const approvedTicket = async id => {
  const { task } = await ok(post(owner, "/task", { project, title: id, source: "capture", note: `capture:${id}/1`, by: "operator" }));
  await ok(post(owner, "/capture/approve", { id: task.id }));
  return task.id;
};

before(async () => {
  const hosts = [[LAPTOP, "laptop"], [STUDIO, "studio-mac"]].map(([session, machine]) => {
    const identity = loadOrCreate(session, "agent");
    leased.set(session, { identity, machine });
    return { machine, session, pubkey: identity.pubkey, checkout: dir, agent: "codex" };
  });
  const config = join(dir, "orchestration.json");
  writeFileSync(config, JSON.stringify({ projects: { [project]: { enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1, hosts } } }));
  hub = await startTestHub({ dir, env: { ...drillEnv(), HOME: dir, AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu",
    TRANTOR_ORCHESTRATION_FILE: config } });
  owner = loadOrCreate("operator", "human");
  await ok(post(owner, "/enroll", { name: "operator", kind: "human" }));
  for (const [name, row] of leased) {
    await enroll(name);
    row.instance = loadOrCreateInstance(row.identity, "one");
    // A Codex session does not say that it is the orchestrator.
    await ok(post(row.identity, "/register", { session: name, project }));
  }
  seat = await enroll(SEAT);
  await ok(post(seat, "/register", { session: SEAT, project, kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1", role: "seat" }));
  leased.get(LAPTOP).generation = await takeLease(LAPTOP);
  newer = await enroll(NEWER);
  await ok(post(newer, "/register", { session: NEWER, project, kind: "orch" }));
});
after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });

test("an approved ticket wakes the holder, not the newer session", async () => {
  const id = await approvedTicket("wake");
  assert.equal((await heard(leased.get(LAPTOP).identity, LAPTOP, `#${id}`)).length, 1);
  assert.equal((await heard(newer, NEWER, `#${id}`)).length, 0);
});

test("the peer list names the holder, so every client asks the same session", async () => {
  const { peers } = await ok(call(seat, "GET", `/peers?project=${project}`));
  assert.equal(registeredOrchestrator(peers, { project, session: SEAT }), LAPTOP);
  assert.equal(registeredOrchestrator(peers.filter(p => p.session !== LAPTOP), { project }), "", "nor is the newer one second best");
});

test("the holder sets a card's check though it never said it is the orchestrator, and a new key that says so may not", async () => {
  const add = (who, by) => post(who, "/task", { project, title: "check", gate: "npm test", by });
  assert.equal((await add(leased.get(LAPTOP).identity, LAPTOP)).status, 200);
  for (const [who, by] of [[newer, NEWER], [leased.get(STUDIO).identity, STUDIO], [seat, SEAT]]) {
    assert.equal((await add(who, by)).status, 403, by);
  }
});

test("a new key that says it is the orchestrator can't move a seat's contracts", async () => {
  const read = who => call(who, "GET", `/contracts/transfer?project=${project}&from=${encodeURIComponent(SEAT)}&to=kimi:${project}`);
  assert.equal((await read(newer)).status, 403);
  assert.equal((await read(leased.get(LAPTOP).identity)).status, 200);
});

test("when the lease moves, the operator's answer, a recorder's question and the next ticket go to the new holder", async () => {
  const { identity, generation } = leased.get(LAPTOP);
  const { task } = await ok(post(identity, "/task", { project, title: "try", status: "testing", tryIt: { what: "Open it", lookFor: "It opens" }, by: LAPTOP }));
  await takeLease(LAPTOP, { generation, release: true });
  await takeLease(STUDIO);
  await ok(post(newer, "/register", { session: NEWER, project, kind: "orch" }));
  assert.equal((await ok(post(owner, "/task/try-answer", { id: task.id, ok: true }))).told, STUDIO);
  const id = await approvedTicket("moved");
  await ok(post(owner, "/capture/ask", { project, card: id, from: "operator", by: "Sam", text: "how far is it", key: randomUUID() }));
  const studio = leased.get(STUDIO).identity;
  assert.equal((await heard(studio, STUDIO, "ready for hand-off")).length, 1);
  assert.equal((await heard(studio, STUDIO, "how far is it")).length, 1);
  for (const words of ["how far is it", `#${id}`, `#${task.id}`]) assert.equal((await heard(newer, NEWER, words)).length, 0, words);
});
