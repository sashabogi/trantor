#!/usr/bin/env node
// What the hub keeps when others write, when connections break and when it dies in the middle of a save.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { nextMessageId, trackMessageIds, idBound } from "../../hub/message-ids.mjs";
import { createStoreRuntime } from "../../hub/store.mjs";
import { patient, upsertRows } from "../../lib/pg-connection.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const url = c => c.connectionString || `postgres://${c.user}@localhost:${c.port}/${c.database}?host=${encodeURIComponent(c.host)}`;
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), "store-conn-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
async function database(t) {
  const c = await postgresConnection();
  const db = new pg.Client(c);
  await db.connect();
  t.after(() => db.end());
  return { c, db };
}
async function hubOn(t, c, org) {
  const dir = tempDir(t);
  const hubs = [];
  t.after(async () => { for (const hub of hubs) await hub.stop(); });
  const boot = async () => {
    const hub = await startTestHub({ dir, env: { RELAY_STORE: "pg", RELAY_DATABASE_URL: url(c), RELAY_ORG_ID: org } });
    hubs.push(hub);
    const get = async path => (await fetch(hub.base + path)).json();
    const send = async body => {
      const r = await fetch(hub.base + "/send", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", ...body }) });
      return { status: r.status, json: await r.json() };
    };
    return { proc: hub.proc, get, send };
  };
  return boot;
}

pgTest("what was accepted while a reload was loading is not thrown away", async t => {
  const { c } = await database(t);
  const store = await createStoreRuntime({ STORE_KIND: "pg", PG_URL: url(c), ORG_ID: `reload-${process.pid}`, DATA: join(tempDir(t), "bus.json") });
  t.after(() => store.durableStore.close());
  const load = store.durableStore.loadSnapshot.bind(store.durableStore);
  let loads = 0;
  const held = [];
  store.durableStore.loadSnapshot = async org => {
    held.push(!!store.ready());
    const old = await load(org);
    if (++loads <= 4) {
      store.state.messages.push({ id: nextMessageId(store.state), ts: Date.now(), from: "a:demo", to: "b:demo", project: "demo", text: `m${loads}` });
      store.markDirty();
      await store.stored();
    }
    return old;
  };
  assert.equal(await store.reload(), false, "state changed, so the loaded copy is not used");
  assert.deepEqual(store.state.messages.map(m => m.text), ["m1"]);
  await eventually(() => loads === 5 && !store.ready(), "the reload to be done");
  assert.deepEqual(held, [false, false, false, true, true], "after a few tries new requests wait for it");
  assert.deepEqual(store.state.messages.map(m => m.text), ["m1", "m2", "m3", "m4"]);
  const last = store.state.messages.at(-1).id;
  assert.equal(nextMessageId(store.state), last + 1, "a reload leaves no gap in the ids");
});

pgTest("a reload that waits for failing saves holds up no request", async t => {
  const { c } = await database(t);
  const store = await createStoreRuntime({ STORE_KIND: "pg", PG_URL: url(c), ORG_ID: `reload-fail-${process.pid}`, DATA: join(tempDir(t), "bus.json") });
  t.after(() => store.durableStore.close());
  const load = store.durableStore.loadSnapshot.bind(store.durableStore);
  const save = store.durableStore.saveDelta.bind(store.durableStore);
  let loads = 0;
  const held = [];
  t.after(() => { store.durableStore.saveDelta = save; });
  store.durableStore.loadSnapshot = async org => {
    const old = await load(org);
    if (++loads <= 3) store.markDirty();
    if (loads === 3) store.durableStore.saveDelta = async () => { held.push(!!store.ready()); throw new Error("disk full"); };
    return old;
  };
  await store.reload();
  await eventually(() => held.length === 3, "three failed saves");
  assert.deepEqual(held.slice(1), [false, false], "once a save has failed nobody waits");
  store.durableStore.saveDelta = save;
  await eventually(() => loads >= 4 && store.persistHealth.view().ok, "the reload once saves work again");
});

pgTest("cut connections: the hub lives on, saves, and still hears of changes by others", async t => {
  const { c, db } = await database(t);
  const org = `cut-${process.pid}`;
  const hub = await (await hubOn(t, c, org))();
  const cut = () => db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()");
  assert.equal((await hub.send({ from: "a:demo", to: "b:demo", kind: "alert", text: "before" })).status, 200);
  assert.ok((await cut()).rowCount > 0);
  const after = await eventually(async () => {
    const r = await hub.send({ from: "a:demo", to: "b:demo", kind: "alert", text: "after", requestId: "r-after" });
    return r.status === 200 && r;
  }, "a save over a new connection");
  assert.equal(hub.proc.exitCode, null);
  assert.equal((await db.query("SELECT 1 FROM messages WHERE org_id=$1 AND id=$2", [org, after.json.id])).rowCount, 1);
  await cut();
  await db.query("INSERT INTO messages(id,org_id,ts,from_session,to_session,project,text) VALUES($1,$2,1,'x:demo','b:demo','demo','by another writer')", [after.json.id + 100_000, org]);
  await eventually(async () => (await hub.get("/recent?limit=50")).messages.some(m => m.text === "by another writer"), "the change that came while nobody listened");
});

pgTest("an id a reader has seen is never given to another message", async t => {
  const { c, db } = await database(t);
  const org = `ids-${process.pid}`;
  const boot = await hubOn(t, c, org);
  let hub = await boot();
  const poll = since => hub.get(`/poll?session=r:demo&since=${since}&wait=2`);
  await hub.send({ from: "z:demo", to: "r:demo", kind: "alert", text: "start" });
  let cursor = (await poll(0)).cursor;
  await db.query("SELECT pg_advisory_lock(hashtextextended($1,0))", [`dispatcher:${org}`]);
  const unsaved = hub.send({ from: "a:demo", to: "r:demo", kind: "alert", text: "A", requestId: "A" }).catch(() => null);
  const seen = await eventually(async () => { const r = await poll(cursor); return r.messages.length && r; }, "the reader to see the unsaved message");
  cursor = seen.cursor;
  hub.proc.kill("SIGKILL");
  await ended(hub.proc);
  await unsaved;
  await db.query("SELECT pg_advisory_unlock(hashtextextended($1,0))", [`dispatcher:${org}`]);
  hub = await boot();
  const next = await hub.send({ from: "b:demo", to: "r:demo", kind: "contract", text: "B" });
  assert.ok(next.json.id > cursor, `${next.json.id} after ${cursor}`);
  assert.deepEqual((await poll(cursor)).messages.map(m => m.text), ["B"]);
});

test("the bound moves on in the file while nothing can be saved", t => {
  const file = join(tempDir(t), "bus.json.ids");
  const state = { seq: 10, messages: [] };
  trackMessageIds(state, file);
  let last;
  for (let i = 0; i < 1200; i++) last = nextMessageId(state);
  assert.equal(last, 1210, "one after the other");
  assert.ok(idBound(state) > last);
  const next = { seq: 10, messages: [] };
  trackMessageIds(next, file);
  assert.ok(nextMessageId(next) > last);
});

const row = (id, text) => ({ id, ts: 1, from: "a", to: "b", project: "p", text });
test("messages that wait together are one statement", async () => {
  const log = [];
  const client = { query: async (sql, values) => { log.push({ sql, values }); return { rows: [], rowCount: 1 }; }, release() {} };
  const store = new PgStore({ pool: { connect: async () => client } });
  await store.saveDelta("local", {}, { messages: Array.from({ length: 1200 }, (_, i) => row(i + 1, `m${i}`)) });
  const inserts = log.filter(l => l.sql.includes("INSERT INTO messages"));
  assert.deepEqual(inserts.map(l => l.values.length / 12), [500, 500, 200]);
  assert.equal(inserts[2].values[6 + 12], "m1001");
});

test("the same row twice in one save is written once, with its last value", async () => {
  const log = [];
  await upsertRows({ query: async (sql, values) => { log.push(values); return {}; } }, "INSERT INTO t(a,b) VALUES($1,$2::jsonb) ON CONFLICT(a) DO NOTHING",
    [["x", 1], ["y", 2], ["x", 3]], r => r[0]);
  assert.deepEqual(log, [["x", 3, "y", 2]]);
});

test("a statement without an answer ends, and its connection is closed instead of used again", async () => {
  let released;
  const client = patient({ query: () => new Promise(() => {}), release: error => { released = error; } }, 20);
  await assert.rejects(client.query("SELECT 1"), /has not answered/);
  await client.rollback();
  client.release();
  assert.ok(released instanceof Error);
});
