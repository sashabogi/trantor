#!/usr/bin/env node
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { loadOrCreate, loadOrCreateInstance, instanceHeaders, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
let passed = 0;
let failed = 0;
async function check(name, run) {
  try { await run(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.message}`); }
}
async function request(identity, method, path, payload) {
  const body = payload === undefined ? undefined : JSON.stringify(payload);
  const headers = { "content-type": "application/json", ...signRequest(identity, { method, path, body }) };
  if (identity.endorsement) Object.assign(headers, instanceHeaders(identity));
  const response = await fetch(hub.base + path, { method, headers, body });
  return { status: response.status, body: await response.json() };
}
const post = (identity, path, payload) => request(identity, "POST", path, payload);
const get = (identity, path) => request(identity, "GET", path);
const owner = loadOrCreate("operator", "human");
const phone = loadOrCreate("phone", "human");
const writer = loadOrCreate("phone-writer", "human");
const victim = loadOrCreate("seat:project-b", "agent");

// Only the first person enrolls without an invite.
const invited = async (identity, scopes) => {
  const { token } = (await post(owner, "/invite", { scopes, kind: "human" })).body;
  return (await post(identity, "/enroll", { name: identity.name, kind: "human", token })).status;
};
try {
  for (const [identity, kind, project, role] of [
    [owner, "human", "*", "owner"], [phone, "human", "project-a", "owner"],
    [writer, "human", "project-a", "write"], [victim, "agent", "project-b", "write"],
  ]) {
    const scopes = [{ project, role }];
    const status = kind === "human" && identity !== owner ? await invited(identity, scopes) : (await post(identity, "/enroll", { name: identity.name, kind, scopes })).status;
    assert.equal(status, 200);
  }
  assert.equal((await post(victim, "/register", { session: victim.name, project: "project-b" })).status, 200);
  const instance = loadOrCreateInstance(victim, "old-instance");
  assert.equal((await get(instance, `/inbox?session=${victim.name}&peek=1`)).status, 200);
  for (const project of ["project-a", "project-b"]) {
    assert.equal((await post(owner, "/session/prompt", { project, text: `private ${project}` })).status, 200);
  }

  await check("project writer cannot replace or clear the fleet duty seat", async () => {
    const results = [];
    for (const session of [writer.name, ""]) results.push((await post(writer, "/overseer/duty", { session })).status);
    assert.deepEqual(results, [403, 403]);
  });
  await check("project-scoped human cannot send an unlinked cross-project DM", async () => {
    const result = await post(phone, "/send", { from: phone.name, to: victim.name, project: "project-a", text: "cross-project probe" });
    assert.equal(result.status, 403);
  });
  await check("project owner cannot list another project's queued prompts without a project", async () => {
    const result = await get(phone, "/session/prompts");
    assert(result.status === 403 || (result.status === 200 && result.body.prompts.every(p => p.project === "project-a")), JSON.stringify(result));
  });
  await check("project-scoped human cannot supersede another identity", async () => {
    const result = await post(phone, "/instance/supersede", { name: victim.name, exceptInstanceId: "replacement" });
    assert.equal(result.status, 403);
    assert.equal((await get(instance, `/inbox?session=${victim.name}&peek=1`)).body.superseded, undefined);
  });
  await check("wildcard operator retains all four abilities", async () => {
    assert.equal((await post(owner, "/overseer/duty", { session: "duty:project-b" })).status, 200);
    assert.equal((await post(owner, "/overseer/duty", { session: "" })).status, 200);
    assert.equal((await post(owner, "/send", { from: owner.name, to: victim.name, project: "project-a", text: "operator DM" })).status, 200);
    const prompts = await get(owner, "/session/prompts");
    assert.equal(prompts.status, 200);
    assert.deepEqual(new Set(prompts.body.prompts.map(p => p.project)), new Set(["project-a", "project-b"]));
    assert.equal((await post(owner, "/instance/supersede", { name: victim.name, exceptInstanceId: "replacement" })).status, 200);
    assert.equal((await get(instance, `/inbox?session=${victim.name}&peek=1`)).body.superseded, true);
  });
  await check("a supplied project cannot disguise fleet duty or policy changes", async () => {
    assert.equal((await post(phone, "/overseer/duty", { project: "project-a", session: phone.name })).status, 403);
    assert.equal((await post(phone, "/policy", { project: "project-a", link: { projects: ["project-a", "project-b"], reason: "probe" } })).status, 403);
  });
  await check("scoped prompt listing preserves own queue and rejects another project", async () => {
    const listing = await get(phone, "/session/prompts");
    assert.equal(listing.status, 200);
    assert.deepEqual(listing.body.prompts.map(p => p.project), ["project-a"]);
    assert.equal((await get(phone, "/session/prompts?project=project-b")).status, 403);
    assert.equal((await get(phone, "/session/prompts?project=project-a")).status, 200);
  });
  await check("scoped humans retain same-project delivery", async () => {
    assert.equal((await post(phone, "/send", { from: phone.name, to: "seat:project-a", project: "project-a", text: "local message" })).status, 200);
  });
  await check("durable and endorsed keys retain self-supersession", async () => {
    assert.equal((await post(victim, "/instance/supersede", { name: victim.name, exceptInstanceId: instance.instanceId })).status, 200);
    assert.equal((await post(instance, "/instance/supersede", { name: victim.name, exceptInstanceId: instance.instanceId })).status, 200);
  });
  await check("human writers and owners can transfer only within their project scopes", async () => {
    const payload = { from: "old:project-a", to: "new:project-a", project: "project-a" };
    const query = new URLSearchParams(payload);
    assert.equal((await get(writer, `/contracts/transfer?${query}`)).status, 200);
    assert.equal((await get(phone, `/contracts/transfer?${query}`)).status, 200);
    const outside = new URLSearchParams({ from: "old:project-b", to: "new:project-b", project: "project-b" });
    assert.equal((await get(writer, `/contracts/transfer?${outside}`)).status, 403);
    assert.equal((await get(phone, `/contracts/transfer?${outside}`)).status, 403);
  });
  await check("project owner cannot publish a fleet roster", async () => {
    assert.equal((await post(phone, "/crew/roster", { project: "project-a", machine: "phone", seats: [] })).status, 403);
  });
  await check("a project-scoped session still publishes and reads the shared fleet figures", async () => {
    const budgets = { ts: Date.now(), by: victim.name, machine: "seat-machine", balances: [{ provider: "claude", ok: true, pct: 51 }] };
    assert.equal((await post(victim, "/balances", budgets)).status, 200);
    assert.equal((await post(victim, "/usage/claude", { sevenDay: { used_percentage: 51 }, fable: { used_percentage: 40 } })).status, 200);
    assert.equal((await post(victim, "/subagent-recost", { entries: [] })).status, 200);
    for (const path of ["/balances", "/economics", "/overseer/status"]) {
      assert.equal((await get(victim, path)).status, 200, `scoped agent GET ${path}`);
      assert.equal((await get(writer, path)).status, 200, `scoped human GET ${path}`);
    }
    const unsigned = await fetch(hub.base + "/balances");
    assert.equal(unsigned.status, 401);
  });
  await check("fleet duty and policy stay wildcard-only after the shared figures reopen", async () => {
    assert.equal((await post(victim, "/overseer/duty", { session: victim.name })).status, 403);
    assert.equal((await post(writer, "/policy", { project: "project-a", level: 4 })).status, 403);
    assert.equal((await post(phone, "/crew/roster", { project: "project-a", machine: "phone", seats: [] })).status, 403);
  });
  await check("wildcard agent owner retains its home-project fence", async () => {
    const service = loadOrCreate("service:project-a", "agent");
    const { token } = (await post(owner, "/invite", { scopes: [{ project: "*", role: "owner" }], kind: "agent" })).body;
    assert.equal((await post(service, "/enroll", { name: service.name, kind: "agent", token })).status, 200);
    assert.equal((await post(service, "/overseer/duty", { session: "" })).status, 200);
    assert.equal((await post(service, "/send", { from: service.name, to: victim.name, project: "project-a", text: "owner service DM" })).status, 403);
    assert.equal((await post(service, "/task", { project: "project-b", title: "cross-project probe" })).status, 403);
    assert.equal((await post(service, "/register", { project: "project-b", session: "service:project-b" })).status, 403);
    assert.equal((await post(service, "/invite", { scopes: [{ project: "project-b", role: "write" }] })).status, 403);
    assert.equal((await get(service, "/session/prompts")).body.prompts.length, 2);
    assert.equal((await post(service, "/instance/supersede", { name: victim.name })).status, 200);
  });
  await check("multiple project scopes cannot use an empty home to send outside their scopes", async () => {
    const multi = loadOrCreate("multi-phone", "human");
    const scopes = ["project-a", "project-c"].map(project => ({ project, role: "owner" }));
    assert.equal(await invited(multi, scopes), 200);
    assert.equal((await post(multi, "/send", { from: multi.name, to: victim.name, project: "project-a", text: "multi-scope probe" })).status, 403);
    assert.equal((await post(multi, "/send", { from: multi.name, to: "seat:project-c", project: "project-c", text: "authorized scope" })).status, 200);
  });
  const turn = (project, id) => ({
    id: String(id).padStart(32, "0"), v: 1, ts: Date.now(), persona: "seat", agent: "codex", project,
    machine: "test", turn: 1, trigger: "contract", card: 14986, model: "test", duration_ms: 1,
    tokens: 1, usage: { input: 1, output: 0 }, exit: 0, effExit: 0, outcome: "completed", verdict: "done",
  });
  await check("project owner cannot backfill another project's telemetry", async () => {
    assert.equal((await post(phone, "/telemetry/turns", { rows: [turn("project-b", 1)] })).status, 403);
  });
  await check("learning without a project filters telemetry and lessons before aggregation", async () => {
    const result = await post(owner, "/telemetry/turns", { rows: [turn("project-a", 2), turn("project-b", 3)] });
    assert.equal(result.body.stored, 2);
    for (const project of ["project-a", "project-b"]) {
      assert.equal((await post(owner, "/lesson", { project, by: `seat:${project}`, scope: "global", role: "seat", text: `private lesson ${project}` })).status, 200);
    }
    const scoped = await get(phone, "/learning");
    assert.equal(scoped.status, 200);
    assert.equal(scoped.body.totals.turns, 1);
    assert.deepEqual(Object.keys(scoped.body.agentsByProject), ["project-a"]);
    assert(!JSON.stringify(scoped.body).includes("project-b"));
    const global = await get(owner, "/learning");
    assert.equal(global.body.totals.turns, 2);
    assert(JSON.stringify(global.body).includes("private lesson project-b"));
  });
  await check("missing-card update returns 404 without letting a declared project authorize an existing foreign card", async () => {
    assert.equal((await post(writer, "/task/update", { id: 999999, project: "project-a", status: "done" })).status, 404);
    assert.equal((await post(writer, "/task/update", { id: 999999, project: "project-b", status: "done" })).status, 403);
    const created = await post(owner, "/task", { project: "project-b", title: "foreign card" });
    assert.equal(created.status, 200);
    assert.equal((await post(writer, "/task/update", { id: created.body.task.id, project: "project-a", status: "doing" })).status, 403);
  });
  await check("an agent key cannot speak for the operator: no prompt, no answer, no cancel (#17873)", async () => {
    const agent = [victim, instance], person = owner, project = "project-b";
    const queued = await post(person, "/session/prompt", { project, text: "from a person" });
    assert.equal(queued.status, 200);
    for (const key of agent) {
      assert.equal((await post(key, "/session/prompt", { project, text: "yes, push it" })).status, 403);
      assert.equal((await post(key, "/session/answer", { project, session: "s", toolId: "t", picks: [0] })).status, 403);
      assert.equal((await post(key, "/session/prompt/cancel", { id: queued.body.id })).status, 403);
    }
    assert.equal((await post(person, "/session/answer", { project, session: "s", toolId: "t", picks: [0] })).status, 200);
    assert.equal((await post(person, "/session/prompt/cancel", { id: queued.body.id })).status, 200);
    assert.equal((await post(writer, "/session/prompt", { project: "project-a", text: "a person with write" })).status, 200);
    const agentOwner = loadOrCreate("codex:project-b", "agent");
    const { token } = (await post(owner, "/invite", { scopes: [{ project, role: "owner" }], kind: "agent" })).body;
    assert.equal((await post(agentOwner, "/enroll", { name: agentOwner.name, kind: "agent", token })).status, 200);
    for (const path of ["/session/prompt", "/session/control"]) assert.equal((await post(agentOwner, path, { project, text: "x" })).status, 403);
  });
  await check("an invite made for an agent cannot enroll a person (#17873)", async () => {
    const invite = async kind => (await post(owner, "/invite", { scopes: [{ project: "project-a", role: "write" }], kind })).body.token;
    const enroll = (name, kind, token) => post(loadOrCreate(name, kind), "/enroll", { name, kind, token });
    const forAgent = await invite("agent");
    assert.equal((await enroll("posing", "human", forAgent)).status, 403);
    assert.equal((await enroll("seat-9:project-a", "agent", forAgent)).status, 200);
    assert.equal((await enroll("second phone", "human", await invite("human"))).status, 200);
    assert.equal((await enroll("a colleague", "human", await invite())).status, 200);
  });
  await check("seat policy reads expose only links touching its scopes; owner and wildcard readers see all", async () => {
    const pairs = [["project-a", "project-b"], ["project-c", "project-d"], ["project-b", "project-e"]];
    for (const projects of pairs) {
      assert.equal((await post(owner, "/policy", { link: { projects, reason: "policy read fixture" } })).status, 200);
    }
    const seat = await get(victim, "/policy");
    assert.equal(seat.status, 200);
    assert.deepEqual(seat.body.links.map(link => link.projects), [pairs[0], pairs[2]]);
    assert.deepEqual((await get(victim, "/policy?project=project-c")).body.links, seat.body.links);
    assert.deepEqual((await get(phone, "/policy")).body.links.map(link => link.projects), [pairs[0]]);
    assert.deepEqual((await get(owner, "/policy")).body.links.map(link => link.projects), pairs);
    const wildcard = loadOrCreate("policy-reader", "human");
    assert.equal(await invited(wildcard, [{ project: "*", role: "read" }]), 200);
    assert.deepEqual((await get(wildcard, "/policy")).body.links.map(link => link.projects), pairs);
    assert.equal((await post(victim, "/policy", { unlink: { projects: pairs[0] } })).status, 403);
    assert.equal((await post(wildcard, "/policy", { unlink: { projects: pairs[0] } })).status, 403);
    assert.equal((await fetch(hub.base + "/policy")).status, 401);
  });
} finally {
  await hub.stop();
}
console.log(`${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
