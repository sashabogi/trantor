#!/usr/bin/env node
// A key the hub said yes to is a key it still knows after it died, and whoever rotates always has one that works.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { finishRotations, rotateKey } from "../../lib/key-rotation.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { freePort, startTestHub } from "../lib/test-hub.mjs";
import { ended } from "../lib/waits.mjs";

const FAULTS = fileURLToPath(new URL("../lib/hub-faults.mjs", import.meta.url));
let count = 0;

async function world(t, pg) {
  const dir = mkdtempSync(join(tmpdir(), "key-durability-")), port = await freePort();
  const fault = join(dir, "fault"), bus = join(dir, ".agent-bus");
  const env = { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", HUB_FAULT: fault, NODE_OPTIONS: "--import " + FAULTS, RELAY_PERSIST_RETRY_BASE_MS: "50" };
  if (pg) {
    const c = await postgresConnection();
    const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
    Object.assign(env, { RELAY_STORE: "pg", RELAY_DATABASE_URL: url, RELAY_ORG_ID: `keys-${process.pid}-${++count}` });
  }
  const w = { base: `http://127.0.0.1:${port}`, fault: word => writeFileSync(fault, word) };
  w.start = async () => { w.hub = await startTestHub({ dir, port, env }); };
  w.kill = async () => { w.hub.proc.kill("SIGKILL"); await ended(w.hub.proc); };
  w.call = async (key, method, path, payload) => {
    const body = payload && JSON.stringify(payload);
    const answer = await fetch(w.base + path, { method, body, headers: { "content-type": "application/json", ...signRequest(key, { method, path, body }) } });
    return { status: answer.status, body: await answer.json() };
  };
  w.works = async key => (await w.call(key, "GET", "/keys/usage")).status;
  w.owner = { name: "sam", kind: "human", ...generate() };
  w.keyFile = () => JSON.parse(readFileSync(join(bus, "keys", "sam.json"), "utf8"));
  t.after(async () => { delete process.env.AGENT_BUS_DIR; await w.hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  mkdirSync(join(bus, "keys"), { recursive: true });
  writeFileSync(join(bus, "keys", "sam.json"), JSON.stringify(w.owner));
  process.env.AGENT_BUS_DIR = bus;
  w.fault("");
  await w.start();
  assert.equal((await w.call(w.owner, "POST", "/enroll", { name: "sam", kind: "human" })).status, 200);
  return w;
}

const invite = (w, fields) => w.call(w.owner, "POST", "/invite", { scopes: [{ project: "*", role: "owner" }], kind: "human", ...fields });
const enroll = (w, key, name, token) => w.call(key, "POST", "/enroll", { name, kind: "human", token });

for (const [store, on] of [["JSON", test], ["Postgres", pgTest]]) {
  const pg = store === "Postgres";
  on(store + ": what the hub answered outlives a kill right after", async t => {
    const w = await world(t, pg), next = generate();
    await w.kill(); await w.start();
    assert.equal(await w.works(w.owner), 200, "the first owner");
    const { token } = (await invite(w, { name: "sam", replace: true })).body;
    await w.kill(); await w.start();
    assert.equal((await enroll(w, next, "sam", token)).status, 200, "the invite");
    await w.kill(); await w.start();
    assert.deepEqual([await w.works(next), await w.works(w.owner)], [200, 401], "the new key, and the end of the old one");
  });

  on(store + ": a key that can't be saved is refused and leaves everything as it was", async t => {
    const w = await world(t, pg), next = generate();
    const { token } = (await invite(w, { name: "sam", replace: true })).body;
    w.fault("fail-saves");
    assert.equal((await invite(w, {})).status, 503);
    const refused = await enroll(w, next, "sam", token);
    assert.equal(refused.status, 503);
    assert.equal(refused.body.identity, undefined);
    assert.deepEqual([await w.works(w.owner), await w.works(next)], [200, 401]);
    w.fault("");
    await w.kill(); await w.start();
    assert.deepEqual([await w.works(w.owner), await w.works(next)], [200, 401]);
    assert.equal((await enroll(w, next, "sam", token)).status, 200, "the same key and invite once saving works");
    assert.deepEqual([await w.works(w.owner), await w.works(next)], [401, 200]);
  });

  for (const path of ["/invite", "/enroll"]) for (const step of ["arrives", "before-save", "after-save", "before-answer", "after-answer"]) {
    on(`${store}: the hub dies in a rotation, ${path} ${step}`, async t => {
      const w = await world(t, pg);
      w.fault(path + ":" + step);
      const rotated = await rotateKey("sam", w.base);
      await ended(w.hub.proc);
      assert.equal(w.hub.proc.signalCode, "SIGKILL");
      w.fault("");
      await w.start();
      await finishRotations();
      const held = w.keyFile();
      assert.equal(await w.works(held), 200, "the key on this machine works");
      if (rotated.ok) assert.equal(held.pubkey, rotated.pubkey);
      if (held.pubkey !== w.owner.pubkey) assert.equal(await w.works(w.owner), 401, "and it is the only one");
      const again = await rotateKey("sam", w.base);
      assert.equal(again.ok, true, again.reason);
      assert.deepEqual([await w.works(w.keyFile()), await w.works(held)], [200, 401]);
    });
  }
}

test("two hand-overs of one name at once leave one key", async t => {
  const w = await world(t, false);
  const tokens = [];
  for (let i = 0; i < 2; i++) tokens.push((await invite(w, { name: "sam", replace: true })).body.token);
  const keys = [generate(), generate()];
  await Promise.all(keys.map((key, i) => enroll(w, key, "sam", tokens[i])));
  const answers = [];
  for (const key of [w.owner, ...keys]) answers.push(await w.works(key));
  assert.deepEqual(answers.sort(), [200, 401, 401]);
});

pgTest("Postgres: while a save hangs nobody hears yes or no, and the rotation gets through", async t => {
  const w = await world(t, true);
  const { token } = (await invite(w, { name: "sam", replace: true })).body, next = generate();
  w.fault("stuck-saves");
  assert.equal((await enroll(w, next, "sam", token)).status, 503);
  assert.deepEqual([await w.works(w.owner), await w.works(next)], [503, 503], "neither key is called unknown while it is open");
  w.fault("");
  assert.equal((await enroll(w, next, "sam", token)).status, 200, "the same key again");
  assert.deepEqual([await w.works(next), await w.works(w.owner)], [200, 401]);
});
