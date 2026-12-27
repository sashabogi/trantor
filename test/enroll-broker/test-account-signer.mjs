import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { projectSigner } from "../../lib/enroll.mjs";
import { keyPath } from "../../lib/identity.mjs";
import { accountSignerName } from "../../lib/account-signer.mjs";
import { sendHeartbeat } from "../../lib/machine-heartbeat.mjs";
import { account, enrollWorld, seatKey } from "../lib/enroll-world.mjs";

async function invite(w, project = "demo") {
  const result = await w.call(w.owner, "POST", "/invite", { kind: "agent", scopes: [{ project, role: "write" }], replace: false, ttlSec: 300 });
  assert.equal(result.status, 200);
  return result.body.token;
}

test("two isolated caller accounts share a project without taking its first account's name", async t => {
  const w = await enrollWorld(t);
  const accounts = [w.seatBus, account(w.dir, "second", { enrollBy: "caller" })];
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollBy: "caller" }));
  const identities = [];
  for (const bus of accounts) {
    process.env.AGENT_BUS_DIR = bus;
    const signer = await projectSigner(w.hub.base, "demo", { invite: await invite(w) });
    const saved = readFileSync(keyPath(signer.name), "utf8");
    assert.deepEqual(await projectSigner(w.hub.base, "demo"), signer, "repeat needs no invite");
    assert.equal(readFileSync(keyPath(signer.name), "utf8"), saved, "repeat keeps the key file");
    identities.push(signer);
  }
  assert.notEqual(identities[0].name, identities[1].name);
  assert.notEqual(identities[0].pubkey, identities[1].pubkey);
  for (const signer of identities) {
    assert.equal((await w.call(signer, "GET", "/peers?project=demo")).status, 200);
    assert.equal((await w.call(signer, "GET", "/peers?project=other")).status, 403);
    assert.equal((await w.call(signer, "POST", "/invite", { scopes: [{ project: "demo", role: "write" }] })).status, 403);
    assert.deepEqual((await w.held(signer)).scopes, [{ project: "demo", role: "write" }]);
  }
  for (const [index, bus] of accounts.entries()) {
    process.env.AGENT_BUS_DIR = bus;
    assert.equal(await sendHeartbeat("demo", { config: { enrollBy: "caller" }, host: `worker-${index}`, hub: w.hub.base }), true);
  }
});

test("a stale legacy key can choose a free name without changing either old key", async t => {
  const w = await enrollWorld(t), holder = seatKey("crew:demo"), stale = seatKey("crew:demo");
  await w.takeAsOwner(holder);
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollBy: "caller" }));
  writeFileSync(keyPath(stale.name), JSON.stringify(stale), { mode: 0o600 });
  const before = readFileSync(keyPath(stale.name), "utf8");
  const signer = await projectSigner(w.hub.base, "demo", { invite: await invite(w) });
  assert.notEqual(signer.name, stale.name);
  assert.equal(readFileSync(keyPath(stale.name), "utf8"), before);
  assert.equal((await w.call(holder, "GET", "/peers?project=demo")).status, 200);
  assert.deepEqual(await projectSigner(w.hub.base, "demo"), signer);
});

test("a refused project saves no unusable key and a correct invitation can recover", async t => {
  const w = await enrollWorld(t);
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollBy: "caller" }));
  await assert.rejects(projectSigner(w.hub.base, "demo", { invite: await invite(w, "other") }), /does not have access to the project/);
  assert.deepEqual(readdirSync(join(w.seatBus, "keys")), []);
  const signer = await projectSigner(w.hub.base, "demo", { invite: await invite(w) });
  assert.equal((await w.call(signer, "GET", "/peers?project=demo")).status, 200);
});

test("an unavailable legacy key is preserved and never replaced by a new account identity", async t => {
  const w = await enrollWorld(t);
  const path = keyPath("crew:demo");
  writeFileSync(path, "{unreadable");
  await assert.rejects(projectSigner(w.hub.base, "demo"), /saved signing key is unavailable/);
  assert.equal(readFileSync(path, "utf8"), "{unreadable");
  assert.equal(existsSync(join(w.seatBus, "account-signers/demo.json")), false);
});

test("more accounts than the seat search limit share a hub without walking occupied names", async t => {
  const w = await enrollWorld(t), names = new Set();
  for (let n = 0; n < 12; n++) {
    process.env.AGENT_BUS_DIR = account(w.dir, `account-${n}`, { enrollSocket: w.socket });
    const signer = await projectSigner(w.hub.base, "demo");
    assert.equal(names.has(signer.name), false);
    names.add(signer.name);
    assert.equal(accountSignerName("demo"), signer.name);
    assert.deepEqual(await projectSigner(w.hub.base, "demo"), signer);
  }
  assert.equal(w.log.filter(line => line.startsWith("issued")).length, 12);
});

test("overlapping starts in one account enroll once and keep the same name and key", async t => {
  const w = await enrollWorld(t);
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollBy: "caller" }));
  const tokens = [await invite(w), await invite(w)];
  const signers = await Promise.all(tokens.map(token => projectSigner(w.hub.base, "demo", { invite: token })));
  assert.deepEqual(signers[0], signers[1]);
  assert.deepEqual(await projectSigner(w.hub.base, "demo"), signers[0]);
  assert.equal(readdirSync(join(w.seatBus, "keys")).length, 1);
  assert.deepEqual(readdirSync(join(w.seatBus, "account-signers")), ["demo.json"]);
});

test("an invalid saved name stops without allocating another identity", async t => {
  const w = await enrollWorld(t);
  const signer = await projectSigner(w.hub.base, "demo");
  const file = join(w.seatBus, "account-signers/demo.json"), before = readFileSync(keyPath(signer.name), "utf8");
  for (const value of [{}, { name: "" }, { name: "crew:other" }, { name: "sam" }]) {
    writeFileSync(file, JSON.stringify(value));
    await assert.rejects(projectSigner(w.hub.base, "demo"), /Invalid saved account signer name/);
    assert.equal(readFileSync(keyPath(signer.name), "utf8"), before);
    assert.equal(readdirSync(join(w.seatBus, "keys")).length, 1);
  }
});

test("a shared broker preserves legacy account keys and never replaces an account holder", async t => {
  const w = await enrollWorld(t);
  const legacy = seatKey("crew:demo");
  assert.equal((await w.enroll(legacy)).ok, true);
  writeFileSync(keyPath(legacy.name), JSON.stringify(legacy), { mode: 0o600 });
  assert.deepEqual(await projectSigner(w.hub.base, "demo"), legacy);
  const second = account(w.dir, "second", { enrollSocket: w.socket });
  process.env.AGENT_BUS_DIR = second;
  const signer = await projectSigner(w.hub.base, "demo");
  assert.notEqual(signer.name, legacy.name);
  assert.equal((await w.call(legacy, "GET", "/peers?project=demo")).status, 200);
  const refused = await w.enroll(seatKey(legacy.name));
  assert.deepEqual(refused, { ok: false, reason: "name-held" });
  assert.equal((await w.call(legacy, "GET", "/peers?project=demo")).status, 200);
  assert.deepEqual(await projectSigner(w.hub.base, "demo"), signer);
});
