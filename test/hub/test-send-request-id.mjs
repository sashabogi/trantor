#!/usr/bin/env node
// A send with a requestId happens once, and "ok" for a lasting message means it survives a crash.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { findRequest, rememberRequest, REQUEST_ID_KEPT_MS, REQUEST_IDS_PER_SENDER } from "../../hub/request-ids.mjs";
import { createStoreRuntime } from "../../hub/store.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const A = "lead:demo", B = "seat:demo";
const post = async (hub, body) => {
  const r = await fetch(hub.base + "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", ...body }) });
  return { status: r.status, json: await r.json() };
};
const recent = async hub => (await (await fetch(hub.base + "/recent?limit=200")).json()).messages;
const crash = async hub => { hub.proc.kill("SIGKILL"); await ended(hub.proc); };

async function withHub(run, env = {}) {
  const dir = mkdtempSync(join(tmpdir(), "send-id-"));
  const hubs = [];
  const boot = async () => { hubs.push(await startTestHub({ dir, env })); return hubs.at(-1); };
  try { await run(boot, dir); }
  finally {
    for (const hub of hubs) await hub.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

test("the same requestId answers with the first message and sends nothing", () => withHub(async boot => {
  const hub = await boot();
  const first = await post(hub, { from: B, to: A, text: "result one", kind: "receipt", requestId: "r-1" });
  const again = await post(hub, { from: B, to: A, text: "result one", kind: "receipt", requestId: "r-1" });
  assert.equal(first.status, 200);
  assert.deepEqual(again, { status: 200, json: { ok: true, id: first.json.id, deduped: true } });
  const other = await post(hub, { from: A, to: B, text: "mine", requestId: "r-1" });
  assert.notEqual(other.json.id, first.json.id, "an id belongs to its sender");
  assert.equal((await recent(hub)).length, 2);
  for (const changed of [{ text: "result two" }, { to: "other:demo" }]) {
    const refused = await post(hub, { from: B, to: A, text: "result one", kind: "receipt", requestId: "r-1", ...changed });
    assert.equal(refused.status, 409);
    assert.match(refused.json.error, new RegExp(`belongs to message #${first.json.id},.*Nothing was sent`));
  }
  for (const requestId of ["", "two words", 7, "x".repeat(201)]) {
    assert.equal((await post(hub, { from: B, to: A, text: "bad id", requestId })).status, 400);
  }
  await post(hub, { from: B, to: A, text: "no id" });
  await post(hub, { from: B, to: A, text: "no id" });
  assert.equal((await recent(hub)).length, 4, "a client without an id sends as before");
  await post(hub, { from: B, to: A, text: "old news", requestId: "r-late", writtenAt: Date.now() - 3_600_000 });
  assert.match((await recent(hub)).at(-1).text, /^old news\n\(written \S+, delivered late\)$/);
  assert.equal((await post(hub, { from: B, to: A, text: "old news", requestId: "r-late", writtenAt: 1 })).json.deduped, true);
  assert.equal((await (await fetch(hub.base + "/health")).json()).sendIds, true);
}));

async function survivesCrash(boot, bodies) {
  let hub = await boot();
  for (const body of bodies) {
    const sent = await post(hub, { from: B, to: A, text: "keep me", ...body });
    await crash(hub);
    assert.equal(sent.status, 200);
    hub = await boot();
    assert.ok((await recent(hub)).some(m => m.id === sent.json.id), `${JSON.stringify(body)} is there after a crash`);
    if (body.requestId) assert.equal((await post(hub, { from: B, to: A, text: "keep me", ...body })).json.id, sent.json.id);
  }
  await crash(hub);
}

test("JSON: an answered lasting message is there after a crash", () => withHub(boot =>
  survivesCrash(boot, [{ kind: "contract" }, { text: "contract: build it" }, { kind: "status", requestId: "after-crash" }])));

test("JSON: no ok while saving fails, and a status message does not wait for it", () => withHub(async (boot, dir) => {
  const hub = await boot();
  const blocker = join(dir, `bus.json.${hub.proc.pid}.tmp`);
  await eventually(() => { mkdirSync(blocker); return true; }, "a moment without a running save");
  const alert = { from: B, to: A, text: "disk is full", kind: "alert", requestId: "r-disk" };
  const refused = await post(hub, alert);
  assert.equal(refused.status, 503);
  assert.equal(refused.json.saved, false);
  const op = { from: B, to: A, text: "same call", kind: "alert", _op: "op-1" };
  const calls = [await post(hub, op), await post(hub, op)];
  assert.deepEqual(calls.map(c => [c.status, c.json.saved]), [[200, false], [200, false]], "it would send a refused one again as a new message");
  assert.equal(calls[0].json.id, calls[1].json.id, "a repeated call of an older client is one message too");
  assert.equal((await post(hub, { from: B, to: "all", text: "working", kind: "status" })).status, 200);
  rmSync(blocker, { recursive: true });
  const saved = await eventually(async () => { const r = await post(hub, alert); return r.status === 200 && r; }, "the hub to save again");
  assert.equal(saved.json.id, refused.json.id);
  assert.equal((await recent(hub)).filter(m => m.text === alert.text).length, 1);
}));

test("calls that come together share one save, and later changes do not hold them up", async () => {
  const dir = mkdtempSync(join(tmpdir(), "send-id-store-"));
  let saves = 0;
  try {
    const store = await createStoreRuntime({ STORE_KIND: "json", ORG_ID: "local", DATA: join(dir, "bus.json"),
      diagnostics: { recordStep: name => { if (name === "json.persist.serialize") saves++; } } });
    store.markDirty();
    await Promise.all(Array.from({ length: 20 }, () => store.stored().then(() => store.markDirty())));
    assert.equal(saves, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

pgTest("Postgres: ok waits for the row, a status message does not, and a crash loses nothing", async () => {
  const c = await postgresConnection();
  const url = c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
  const org = `send-id-${process.pid}`;
  const db = new pg.Client(c);
  await db.connect();
  try {
    await withHub(async boot => {
      const hub = await boot();
      const rows = async () => (await db.query("SELECT id FROM messages WHERE org_id=$1", [org])).rows.map(r => Number(r.id));
      await db.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`dispatcher:${org}`]);
      let answered = false;
      const contract = post(hub, { from: A, to: B, text: "build it", kind: "contract", requestId: "build" }).then(r => { answered = true; return r; });
      await eventually(async () => (await recent(hub)).length === 1, "the hub to have the contract");
      for (let i = 0; i < 5; i++) assert.equal((await post(hub, { from: B, to: "all", text: "working", kind: "status" })).status, 200);
      assert.equal(answered, false, "no ok before the row is stored");
      assert.deepEqual(await rows(), []);
      await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`dispatcher:${org}`]);
      const sent = await contract;
      assert.equal(sent.status, 200);
      assert.ok((await rows()).includes(sent.json.id));
      await crash(hub);
      await survivesCrash(boot, [{ kind: "status", requestId: "after-crash" }]);
    }, { RELAY_STORE: "pg", RELAY_DATABASE_URL: url, RELAY_ORG_ID: org });
  } finally { await db.end(); }
});

test("ids are forgotten after their time and beyond the number per sender", () => {
  const state = {};
  rememberRequest(state, B, { id: "other" }, 1, 0);
  for (let i = 0; i <= REQUEST_IDS_PER_SENDER; i++) rememberRequest(state, A, { id: `k${i}` }, i + 2, 1);
  assert.equal(findRequest(state, A, "k0", 1), null);
  assert.equal(findRequest(state, A, "k1", 1).id, 3);
  assert.equal(findRequest(state, B, "other", 1).id, 1, "one sender does not push out another");
  assert.equal(findRequest(state, A, "k1", 1 + REQUEST_ID_KEPT_MS), null);
});
