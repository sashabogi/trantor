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
import { ended, eventually } from "../lib/waits.mjs";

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

// The connection breaks at COMMIT, and only Postgres knows whether the change is in.
for (const [fault, status, works] of [["cut", 200, [401, 200]], ["lose", 503, [200, 401]]]) {
  pgTest(`Postgres: a commit whose answer is lost (${fault}) ends as it is stored`, async t => {
    const w = await world(t, true), next = generate();
    const { token } = (await invite(w, { name: "sam", replace: true })).body;
    w.fault(`${fault} ${next.pubkey}`);
    assert.equal((await enroll(w, next, "sam", token)).status, status);
    assert.deepEqual([await w.works(w.owner), await w.works(next)], works);
    // more changes are saved over it
    await w.call(status === 200 ? next : w.owner, "POST", "/task", { project: "home", title: "work" });
    await w.kill(); await w.start();
    assert.deepEqual([await w.works(w.owner), await w.works(next)], works, "and the restart changes nothing");
  });
}

pgTest("Postgres: the database keeps a rotation and can't be asked: the key is open until it can", async t => {
  const w = await world(t, true);
  const next = { ...w.owner, ...generate(), hub: w.base };
  writeFileSync(join(process.env.AGENT_BUS_DIR, "keys", "sam.json.next"), JSON.stringify(next));
  w.fault("cut-down " + next.pubkey);
  assert.equal((await rotateKey("sam", w.base)).ok, false);
  assert.deepEqual([await w.works(w.owner), await w.works(next)], [503, 503]);
  await w.kill(); w.fault(""); await w.start();
  assert.deepEqual(await finishRotations(), ["sam"]);
  assert.equal(w.keyFile().pubkey, next.pubkey);
  assert.deepEqual([await w.works(w.owner), await w.works(next)], [401, 200]);
});

// The phone app makes a new key for every try.
pgTest("Postgres: a phone that heard 503 pairs with the same invite, and nobody else does", async t => {
  const w = await world(t, true);
  const [first, second, stranger] = [generate(), generate(), generate()];
  const { token } = (await invite(w, { scopes: [{ project: "*", role: "approver" }] })).body;
  w.fault("stuck-saves");
  assert.equal((await enroll(w, first, "ios-iphone", token)).status, 503);
  w.fault("");
  assert.equal((await enroll(w, stranger, "other", token)).status, 403, "under another name it is spent");
  const paired = await enroll(w, second, "ios-iphone", token);
  assert.deepEqual([paired.status, paired.body.identity?.name], [200, "ios-iphone"]);
  const seen = async key => (await w.call(key, "GET", "/tasks")).status;
  assert.deepEqual([await seen(first), await seen(second)], [401, 200], "the key the phone threw away is ended");
  assert.equal((await enroll(w, stranger, "ios-iphone", token)).status, 403, "and a heard yes spends it");
});

pgTest("Postgres: an invite whose key was used is spent, whatever its first answer was", async t => {
  const w = await world(t, true), [first, stranger] = [generate(), generate()];
  const { token } = (await invite(w, { scopes: [{ project: "*", role: "approver" }] })).body;
  w.fault("stuck-saves");
  assert.equal((await enroll(w, first, "ios-iphone", token)).status, 503);
  w.fault("");
  assert.equal((await w.call(first, "GET", "/tasks")).status, 200);
  assert.equal((await enroll(w, stranger, "ios-iphone", token)).status, 403);
  assert.equal((await w.call(first, "GET", "/tasks")).status, 200);
});

// Postgres kept a commit and can't be asked: whoever is told yes now would lose it when the hub dies.
for (const dies of [false, true]) pgTest(`Postgres: an open commit gives nothing lasting a plain yes, ${dies ? "and the hub dies" : "and the database comes back"}`, async t => {
  const w = await world(t, true), orch = generate(), next = generate();
  const joined = (await invite(w, { kind: "agent", scopes: [{ project: "home", role: "write" }] })).body.token;
  assert.equal((await w.call(orch, "POST", "/enroll", { name: "mac:home", kind: "agent", token: joined })).status, 200);
  await w.call(orch, "POST", "/register", { session: "mac:home", project: "home", kind: "orch" });
  const card = async title => (await w.call(w.owner, "POST", "/task", { project: "home", title })).body.task.id;
  const ask = async id => (await w.call(orch, "POST", "/send", { from: "mac:home", to: "owner", project: "home", kind: "ask", text: `❓ ask on #${id}: Which color?` })).body.id;
  const work = await card("work"), questions = [await ask(await card("one")), await ask(await card("two"))];
  const { token } = (await invite(w, { kind: "human" })).body;
  const persist = async () => (await (await fetch(w.base + "/health")).json()).persist;
  await eventually(async () => (await persist()).ok, "a healthy hub");

  w.fault("cut-down " + next.pubkey);
  assert.equal((await enroll(w, next, "kim", token)).status, 503);
  const health = await persist();
  assert.equal(health.ok, false);
  assert.ok(health.failingSinceMs > 0);
  assert.match(health.lastError, /COMMIT/);
  const later = await eventually(async () => { const now = await persist(); return now.failingSinceMs > health.failingSinceMs && now; }, "the wait to grow");
  assert.equal(later.ok, false);

  const send = fields => w.call(w.owner, "POST", "/send", { from: "sam", to: "mac:home", project: "home", ...fields });
  const kinds = ["contract", "ask"], yes = [];
  for (const kind of kinds) yes.push(await send({ kind, text: kind + " without an id" }));
  yes.push(await w.call(w.owner, "POST", "/task/update", { id: work, status: "doing" }));
  yes.push(await send({ kind: "delivery", re: questions[0], text: "Blue" }));
  yes.push(await w.call(w.owner, "POST", "/person-requests/answer", { ask: questions[1], state: "answered", text: "Red" }));
  yes.push(await w.call(w.owner, "POST", "/task", { project: "home", title: "three" }), await send({ text: "by the way" }));
  assert.deepEqual(yes.map(answer => [answer.status, answer.body.saved]), yes.map(() => [200, false]));
  const again = () => Promise.all(kinds.map(kind => send({ kind, text: kind + " with an id", requestId: "r-" + kind })));
  assert.deepEqual((await again()).map(answer => [answer.status, answer.body.saved]), [[503, false], [503, false]]);

  if (dies) await w.kill();
  w.fault("");
  if (dies) await w.start();
  await eventually(async () => (await persist()).ok, "the hub to save again");
  for (let i = 0; i < 2; i++) assert.deepEqual((await again()).map(answer => [answer.status, answer.body.saved]), [[200, undefined], [200, undefined]]);
  await w.kill(); await w.start();
  const { messages } = (await w.call(w.owner, "GET", "/recent?limit=200")).body;
  for (const kind of kinds) assert.equal(messages.filter(message => message.text === kind + " with an id").length, 1, kind + " once and only once");
  if (!dies) {
    assert.equal((await w.call(w.owner, "GET", "/card?id=" + work)).body.task.status, "doing");
    assert.equal((await w.call(w.owner, "GET", "/person-requests?project=home&type=question")).body.requests.length, 0);
  }
});
