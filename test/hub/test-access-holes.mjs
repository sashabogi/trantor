import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accessTo, decide } from "../../hub/access-table.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

// Each test is an attack that worked on the hub before its fix, next to the real use that must keep working.
async function hubWith(t, people, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "access-holes-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", ...env } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const send = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  const stream = (identity, path, signal) => fetch(hub.base + path, { signal, headers: signRequest(identity, { method: "GET", path }) });
  const keys = {};
  for (const [key, [name, kind, ...scopes]] of Object.entries({ owner: ["sam", "human", "owner *"], ...people })) {
    keys[key] = generate();
    const enrolled = await send(keys[key], "POST", "/enroll", { name, kind,
      scopes: scopes.map(scope => ({ role: scope.split(" ")[0], project: scope.split(" ")[1] })) });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  }
  return { ...keys, send, stream };
}

test("only a person who owns both projects merges them", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], agentOwner: ["mac:home", "agent", "owner *"],
    homeOwner: ["kim", "human", "owner home"], both: ["lee", "human", "owner home", "owner foreign"] });
  const card = await hub.send(hub.owner, "POST", "/task", { project: "foreign", title: "not yours" });
  assert.equal(card.status, 200);
  for (const key of ["seat", "agentOwner", "homeOwner"]) {
    assert.equal((await hub.send(hub[key], "POST", "/project/merge", { from: "foreign", to: "home" })).status, 403, key + " takes a project");
    assert.equal((await hub.send(hub[key], "POST", "/project/merge", { from: "home", to: "foreign" })).status, 403, key + " pushes into a project");
  }
  assert.deepEqual((await hub.send(hub.seat, "GET", "/tasks?project=home")).body.tasks, []);
  assert.equal((await hub.send(hub.both, "POST", "/project/merge", { from: "foreign", to: "home" })).body.moved.cards, 1);
});

test("the stored reply of a write is for the key that made it", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], other: ["glm:foreign", "agent", "write foreign"] });
  const written = await hub.send(hub.other, "POST", "/task", { project: "foreign", title: "not yours", _op: "op-1" });
  assert.equal(written.status, 200);
  for (const path of ["/_op?id=op-1", "/_op?id=op-1&project=home"]) {
    assert.deepEqual((await hub.send(hub.seat, "GET", path)).body, { status: "unknown" });
  }
  // the same id on a write of its own is that write, not a way to the other one's reply
  const own = await hub.send(hub.seat, "POST", "/task", { project: "home", title: "mine", _op: "op-1" });
  assert.equal(own.body.task.project, "home");
  assert.deepEqual((await hub.send(hub.other, "GET", "/_op?id=op-1")).body, { status: "committed", code: 200, body: written.body },
    "a client that lost the reply asks without naming a project");
  assert.deepEqual((await hub.send(hub.other, "POST", "/task", { project: "foreign", title: "not yours", _op: "op-1" })).body, written.body);
});

test("a key changes its own row among the peers and no other", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], orch: ["mac:home", "agent", "write home"],
    other: ["glm:foreign", "agent", "write foreign"], phone: ["phone", "human", "approver *"] });
  for (const [key, session, project] of [["orch", "mac:home", "home"], ["other", "glm:foreign", "foreign"]]) {
    assert.equal((await hub.send(hub[key], "POST", "/register", { session, project, status: "working" })).status, 200);
  }
  const rows = async () => Object.fromEntries((await hub.send(hub.owner, "GET", "/peers")).body.peers
    .filter(p => ["glm:foreign", "mac:home"].includes(p.session)).map(p => [p.session, [p.project, p.status, p.identity?.name, p.lastSeen]]));
  const before = await rows();
  assert.deepEqual(before["glm:foreign"].slice(0, 3), ["foreign", "working", "glm:foreign"]);
  const attacks = [["/status", { status: "taken" }], ["/register", { status: "taken", kind: "orch", model: "x" }], ["/focus", { title: "taken" }],
    ["/todos", { todos: [{ content: "taken", status: "pending" }] }]];
  for (const [path, fields] of attacks) for (const session of ["glm:foreign", "mac:home"]) {
    assert.equal((await hub.send(hub.seat, "POST", path, { session, project: "home", ...fields })).status, 403, path + " as " + session);
  }
  assert.deepEqual(await rows(), before);
  // Real use where the name in the body is not the signer: a sub-agent card of a seat names the orchestrator,
  // the phone settles a check under a person's name. The work is recorded and nobody's row moves.
  const card = await hub.send(hub.seat, "POST", "/task", { project: "home", title: "Explore: map it", status: "doing", agentType: "Explore",
    assignee: "Explore:home", by: "mac:home", source: "cc-subagent", costKind: "subagent-notional", phase: "sub-agents" });
  assert.equal(card.body.task.by, "mac:home");
  const gate = await hub.send(hub.seat, "POST", "/verify-gate", { project: "home", claim: "it works", by: "glm:foreign" });
  assert.equal(gate.status, 200);
  assert.equal((await hub.send(hub.phone, "POST", "/verify-gate", { project: "home", resolve: true, id: gate.body.gate.id, status: "verified", by: "Sam" })).status, 200);
  const stream = new AbortController();
  await hub.stream(hub.seat, "/stream?session=glm%3Aforeign&status=taken", stream.signal);
  stream.abort();
  assert.deepEqual(await rows(), before);
  // and each still keeps its own row
  assert.equal((await hub.send(hub.other, "POST", "/status", { session: "glm:foreign", project: "foreign", status: "done" })).status, 200);
  assert.equal((await hub.send(hub.other, "POST", "/focus", { session: "glm:foreign", project: "foreign", title: "my own work" })).status, 200);
  assert.equal((await rows())["glm:foreign"][1], "done");
});

test("a warning is explained by those who may write in its project", async t => {
  const hub = await hubWith(t, { seat: ["glm:home", "agent", "write home"], one: ["glm:foreign", "agent", "write foreign"],
    two: ["mac:foreign", "agent", "write foreign"] }, { RELAY_OVERSEER_TICK_MS: "300" });
  for (const [key, session] of [["one", "glm:foreign"], ["two", "mac:foreign"]]) {
    assert.equal((await hub.send(hub[key], "POST", "/register", { session, project: "foreign" })).status, 200);
  }
  const warning = () => hub.send(hub.owner, "GET", "/events?type=overseer.&limit=10")
    .then(answer => answer.body.events.find(event => event.type === "overseer.warn" && event.project === "foreign"));
  const { id } = await eventually(warning, "the warning about two sessions in one project");
  for (const project of ["home", "foreign", undefined]) {
    assert.equal((await hub.send(hub.seat, "POST", "/overseer/narrate", { eventId: id, project, text: "all fine" })).status, 403);
  }
  assert.equal((await warning()).narration, undefined);
  assert.equal((await hub.send(hub.one, "POST", "/overseer/narrate", { eventId: id, text: "two of us here" })).status, 200);
  assert.equal((await warning()).narration, "two of us here");
  assert.equal((await hub.send(hub.owner, "POST", "/overseer/narrate", { eventId: id, text: "talk first" })).status, 200);
});

test("the table itself asks for the owner to change a project's git policy and checks", () => {
  for (const setting of ["git-policy", "checks"]) {
    const ask = (role, method) => decide({ mode: "enforce", method, entry: accessTo(method, "/projects/home/" + setting), project: "home",
      signer: { identity: { kind: "agent" }, duty: role === "duty", home: "home", grants: [{ project: "home", role: role === "duty" ? "read" : role }] } }).ok;
    assert.deepEqual(["read", "write", "approver", "duty", "owner"].map(role => ask(role, "PUT")), [false, false, false, false, true], setting);
    assert.equal(ask("read", "GET"), true);
  }
});
