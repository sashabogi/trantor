import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

// Each test is an attack that worked on the hub before its fix, next to the real use that must keep working.
async function hubWith(t, people) {
  const dir = mkdtempSync(join(tmpdir(), "access-holes-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const send = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  const keys = {};
  for (const [key, [name, kind, ...scopes]] of Object.entries({ owner: ["sam", "human", "owner *"], ...people })) {
    keys[key] = generate();
    const enrolled = await send(keys[key], "POST", "/enroll", { name, kind,
      scopes: scopes.map(scope => ({ role: scope.split(" ")[0], project: scope.split(" ")[1] })) });
    assert.equal(enrolled.status, 200, JSON.stringify(enrolled.body));
  }
  return { ...keys, send };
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
