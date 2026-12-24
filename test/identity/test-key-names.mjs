import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { ensureEnrolled } from "../../lib/enroll.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";

const CLI = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));

// The hub gives a name to one live key. These are the ways a key changes hands in real use, with the real client code.
async function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), "key-names-"));
  const start = port => startTestHub({ dir, port, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  let hub = await start();
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const bus = join(dir, ".agent-bus");
  mkdirSync(join(bus, "keys"), { recursive: true });
  const owner = { name: "sam", kind: "human", ...generate() };
  writeFileSync(join(bus, "keys", "sam.json"), JSON.stringify(owner));
  writeFileSync(join(bus, "config.json"), JSON.stringify({ url: hub.base, ownerIdentity: "sam" }));
  const call = async (identity, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const answer = await fetch(hub.base + path, { method, body, headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    return { status: answer.status, body: await answer.json() };
  };
  await call(owner, "POST", "/enroll", { name: "sam", kind: "human" });
  const env = drillEnv({ HOME: dir, AGENT_BUS_DIR: bus });
  const cliRun = (...args) => {
    let child;
    const done = new Promise(resolve => { child = execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) =>
      resolve({ code: error?.code || 0, text: stdout + stderr })); });
    return { child, done };
  };
  const cli = (...args) => cliRun(...args).done;
  const config = value => writeFileSync(join(bus, "config.json"), JSON.stringify(value));
  const waits = name => existsSync(join(bus, "keys", name + ".json.next"));
  // Stops the hub, lets the test change what it saved, and starts it on the same port.
  const restart = async change => {
    const file = join(dir, "bus.json"), port = Number(new URL(hub.base).port);
    await eventually(() => readFileSync(file, "utf8").includes(owner.pubkey), "the hub to save the owner");
    await hub.stop();
    const state = JSON.parse(readFileSync(file, "utf8"));
    change(state);
    writeFileSync(file, JSON.stringify(state));
    hub = await start(port);
  };
  const keyOf = name => JSON.parse(readFileSync(join(bus, "keys", name + ".json"), "utf8"));
  return { hub, bus, owner, call, cli, cliRun, config, keyOf, restart, waits };
}

test("a seat started on another machine takes its name along", async t => {
  const m = await machine(t);
  process.env.AGENT_BUS_DIR = m.bus;
  t.after(() => { delete process.env.AGENT_BUS_DIR; });
  const here = { name: "glm:demo", kind: "agent", ...generate() }, there = { name: "glm:demo", kind: "agent", ...generate() };
  assert.equal((await ensureEnrolled(m.hub.base, here, "demo")).reason, "enrolled");
  assert.equal((await ensureEnrolled(m.hub.base, here, "demo")).reason, "already-enrolled", "a restart changes nothing");
  assert.equal((await ensureEnrolled(m.hub.base, there, "demo")).reason, "enrolled");
  assert.equal((await m.call(there, "POST", "/register", { session: "glm:demo", project: "demo" })).status, 200);
  assert.equal((await m.call(here, "GET", "/tasks?project=demo")).status, 401);
  assert.equal((await ensureEnrolled(m.hub.base, here, "demo")).reason, "enrolled", "and back again");
});

test("the owner keeps the name when the key is rotated", async t => {
  const m = await machine(t);
  const rotated = await m.cli("identity", "rotate", "sam");
  assert.equal(rotated.code, 0, rotated.text);
  assert.notEqual(m.keyOf("sam").pubkey, m.owner.pubkey);
  assert.equal((await m.call(m.keyOf("sam"), "GET", "/keys/usage")).status, 200);
  assert.equal((await m.call(m.owner, "GET", "/keys/usage")).status, 401);
});

test("a key the hub would lock out is not rotated", async t => {
  const m = await machine(t);
  const invited = await m.cli("invite", "--name", "kim", "--scope", "demo:write");
  const token = /Invite token: (\w+)/.exec(invited.text)[1];
  assert.match(invited.text, /--name kim/);
  assert.match((await m.cli("enroll", token)).text, /this invite is for kim/);
  assert.match((await m.cli("enroll", token, "--name", "kim")).text, /Enrolled/);
  // on a machine without the owner's key nobody could let the new one in
  rmSync(join(m.bus, "keys", "sam.json"));
  const before = m.keyOf("kim").pubkey;
  const refused = await m.cli("identity", "rotate", "kim");
  assert.equal(refused.code, 1);
  assert.match(refused.text, /Not rotated/);
  assert.equal(m.keyOf("kim").pubkey, before);
  assert.equal((await m.call(m.keyOf("kim"), "GET", "/tasks?project=demo")).status, 200);
  assert.equal(m.waits("kim"), false);
});

test("an agent's key is rotated through the owner's key and stays an agent's", async t => {
  const m = await machine(t);
  writeFileSync(join(m.bus, "keys", "glm_demo.json"), JSON.stringify({ name: "glm:demo", kind: "agent", ...generate() }));
  process.env.AGENT_BUS_DIR = m.bus;
  t.after(() => { delete process.env.AGENT_BUS_DIR; });
  const before = m.keyOf("glm_demo");
  assert.equal((await ensureEnrolled(m.hub.base, before, "demo")).reason, "enrolled");
  const rotated = await m.cli("identity", "rotate", "glm:demo");
  assert.equal(rotated.code, 0, rotated.text);
  const after = m.keyOf("glm_demo");
  assert.deepEqual([after.name, after.kind, after.pubkey === before.pubkey], ["glm:demo", "agent", false]);
  assert.equal((await m.call(before, "GET", "/tasks?project=demo")).status, 401);
  const held = (await m.call(after, "POST", "/enroll", { name: "glm:demo" })).body;
  assert.deepEqual([held.identity.kind, held.scopes], ["agent", [{ project: "demo", role: "write" }]]);
});

test("of two keys under one name a rotation leaves none or one, and says which", async t => {
  const m = await machine(t);
  const other = { name: "sam", kind: "human", ...generate() };
  await m.restart(state => { state.identities[other.pubkey] = { ...state.identities[m.owner.pubkey], pubkey: other.pubkey }; });
  assert.equal((await m.call(other, "GET", "/keys/usage")).status, 200, "a pair from before one name meant one key");
  for (const flags of [[], ["--force"]]) {
    const refused = await m.cli("identity", "rotate", "sam", ...flags);
    assert.equal(refused.code, 1);
    assert.ok(refused.text.includes(other.pubkey.slice(0, 16)), refused.text);
    assert.match(refused.text, /--replace/);
    for (const key of [m.owner, other]) assert.equal((await m.call(key, "GET", "/keys/usage")).status, 200);
  }
  const rotated = await m.cli("identity", "rotate", "sam", "--replace");
  assert.equal(rotated.code, 0, rotated.text);
  assert.equal((await m.call(m.keyOf("sam"), "GET", "/keys/usage")).status, 200);
  for (const key of [m.owner, other]) assert.equal((await m.call(key, "GET", "/keys/usage")).status, 401);
});

test("a rotation that dies after the hub took the key is finished by the next command", async t => {
  const m = await machine(t);
  let running;
  // The hub takes the new key, and the command is killed before it hears so.
  const between = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const answer = await fetch(m.hub.base + request.url, { method: request.method, headers: { ...request.headers, host: "127.0.0.1" }, body: body || undefined });
    const text = await answer.text();
    if (request.url === "/enroll" && body.includes('"token"') && answer.ok) return running.child.kill("SIGKILL");
    response.writeHead(answer.status, { "content-type": "application/json" }).end(text);
  });
  await new Promise(resolve => between.listen(0, "127.0.0.1", resolve));
  t.after(() => between.close());
  m.config({ url: `http://127.0.0.1:${between.address().port}`, ownerIdentity: "sam" });
  running = m.cliRun("identity", "rotate", "sam");
  await running.done;
  assert.equal(m.keyOf("sam").pubkey, m.owner.pubkey, "the file still has the old key");
  assert.equal((await m.call(m.owner, "GET", "/keys/usage")).status, 401, "which the hub ended");
  assert.equal(m.waits("sam"), true);
  const next = await m.cli("policy", "set", "demo", "3");
  assert.equal(next.code, 0, next.text);
  assert.match(next.text, /finished the key rotation of sam/);
  assert.notEqual(m.keyOf("sam").pubkey, m.owner.pubkey);
  assert.equal((await m.call(m.keyOf("sam"), "GET", "/keys/usage")).status, 200);
  assert.equal(m.waits("sam"), false);
});

test("a rotation the hub never heard of changes nothing and can be tried again", async t => {
  const m = await machine(t);
  m.config({ url: "http://127.0.0.1:9", ownerIdentity: "sam" });
  for (const flags of [[], ["--force"]]) {
    const refused = await m.cli("identity", "rotate", "sam", ...flags);
    assert.equal(refused.code, 1);
    assert.match(refused.text, /did not answer/);
    assert.equal(m.keyOf("sam").pubkey, m.owner.pubkey);
  }
  m.config({ url: m.hub.base, ownerIdentity: "sam" });
  assert.equal((await m.cli("identity", "rotate", "sam")).code, 0);
  assert.equal((await m.call(m.keyOf("sam"), "GET", "/keys/usage")).status, 200);
});

test("the operator's commands use the key that owns the hub, not one they make up", async t => {
  const m = await machine(t);
  m.config({ url: m.hub.base });
  // left behind by an older version, and never let in by this hub
  writeFileSync(join(m.bus, "keys", "admin.json"), JSON.stringify({ name: "admin", kind: "human", ...generate() }));
  const set = await m.cli("policy", "set", "demo", "3");
  assert.equal(set.code, 0, set.text);
  assert.equal((await m.call(m.owner, "GET", "/policy")).body.autonomy.demo, 3);
});
