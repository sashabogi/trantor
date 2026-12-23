import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { ensureEnrolled } from "../../lib/enroll.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const CLI = fileURLToPath(new URL("../../bin/cli.mjs", import.meta.url));

// The hub gives a name to one live key. These are the ways a key changes hands in real use, with the real client code.
async function machine(t) {
  const dir = mkdtempSync(join(tmpdir(), "key-names-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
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
  const env = drillEnv({ HOME: dir, AGENT_BUS_DIR: bus, RELAY_URL: hub.base });
  const cli = (...args) => new Promise(resolve => execFile(process.execPath, [CLI, ...args], { env }, (error, stdout, stderr) =>
    resolve({ code: error?.code || 0, text: stdout + stderr })));
  const keyOf = name => JSON.parse(readFileSync(join(bus, "keys", name + ".json"), "utf8"));
  return { hub, bus, owner, call, cli, keyOf };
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
  const before = m.keyOf("kim").pubkey;
  const refused = await m.cli("identity", "rotate", "kim");
  assert.equal(refused.code, 1);
  assert.match(refused.text, /Not rotated/);
  assert.equal(m.keyOf("kim").pubkey, before);
});
