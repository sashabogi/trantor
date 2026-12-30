import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { snapshotInstances, createStoreRuntime } from "../../hub/store.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function recorder() {
  const queries = [];
  const client = {
    async query(sql, args) { queries.push({ sql, args }); return { rows: [], rowCount: 1 }; },
    release() {},
  };
  return { queries, store: new PgStore({ pool: { connect: async () => client } }) };
}
const metaWrite = queries => queries.find(q => q.sql.includes("INSERT INTO kv") && q.args[1] === "meta");
// Counts every look at a row, so a snapshot that goes over the registry more than a fixed number of times fails.
function countReads(rows) {
  const seen = { reads: 0 };
  seen.rows = new Proxy(rows, { get(target, key) { seen.reads++; return target[key]; } });
  return seen;
}
const state = instances => ({ instances, tasks: [], events: [], messages: [] });

test("snapshots preserve nested values, reuse unchanged rows and isolate later mutations", () => {
  const live = { a: { lastSeen: 1, extra: { value: 2 } }, b: { lastSeen: 2 } };
  const first = snapshotInstances(live);
  const second = snapshotInstances(live, first);
  assert.notEqual(first, second);
  assert.equal(first.a, second.a);
  live.a.lastSeen = 3;
  live.a.extra.value = 4;
  delete live.b;
  const third = snapshotInstances(live, second);
  assert.deepEqual(first.a, { lastSeen: 1, extra: { value: 2 } });
  assert.deepEqual(third, live);
  assert.notEqual(third.a, first.a);
  assert.equal(third.b, undefined);
});

test("18,482 retained instances produce a one-row heartbeat patch under 2 KB", async () => {
  const live = Object.fromEntries(Array.from({ length: 18482 }, (_, i) => [String(i), {
    durable: "d".repeat(64), instanceId: `instance-${i}`, name: "seat:project",
    firstSeen: 1, createdAt: 1, lastSeen: 1, superseded: false, detail: "x".repeat(120),
  }]));
  const before = state(snapshotInstances(live));
  const fixtureBytes = Buffer.byteLength(JSON.stringify(live));
  assert.ok(fixtureBytes > 5_500_000);
  live["10"].lastSeen = 2;
  const current = countReads(live), previous = countReads(before.instances);
  const after = state(snapshotInstances(current.rows, previous.rows));
  assert.ok(current.reads <= 18482, `${current.reads} reads of the live rows`);
  assert.ok(previous.reads <= 2 * 18482, `${previous.reads} reads of the last snapshot`);
  assert.deepEqual(Object.keys(after.instances).filter(key => after.instances[key] !== before.instances[key]), ["10"], "only the changed row is copied");
  const { queries, store } = recorder();
  assert.equal(await store.saveDelta("local", before, after), 1);
  const write = metaWrite(queries);
  assert.deepEqual(Object.keys(JSON.parse(write.args[2]).instances), ["10"]);
  assert.ok(Buffer.byteLength(write.args[2]) < 2000);
  assert.deepEqual(write.args[3], []);
  assert.equal(queries.filter(q => /^\s*(INSERT|UPDATE|DELETE)/.test(q.sql)).length, 1, "one row changed, one write");
  const sent = queries.reduce((sum, q) => sum + Buffer.byteLength(q.sql + JSON.stringify(q.args ?? [])), 0);
  assert.ok(sent < 4000, `the whole save sends ${sent} bytes`);
  const statements = queries.length;
  queries.length = 0;
  assert.equal(await store.saveDelta("local", after, after), 0);
  assert.equal(queries.length, 0);
  console.log(`instances=${fixtureBytes}B patch=${Buffer.byteLength(write.args[2])}B statements=${statements} sent=${sent}B`);
});

test("instance inserts, updates and deletes stay inside the persistence transaction", async () => {
  const { queries, store } = recorder();
  await store.saveDelta("local", state({ a: { lastSeen: 1 }, b: { lastSeen: 1 } }),
    state({ a: { lastSeen: 2 }, c: { lastSeen: 3 } }));
  const write = metaWrite(queries);
  assert.deepEqual(JSON.parse(write.args[2]).instances, { a: { lastSeen: 2 }, c: { lastSeen: 3 } });
  assert.deepEqual(write.args[3], ["b"]);
  assert.match(write.sql, /COALESCE\(NULLIF\(kv\.value->'instances', 'null'::jsonb\), '\{\}'::jsonb\) - \$4::text\[\]/);
  assert.equal(queries[0].sql, "BEGIN");
  assert.equal(queries[1], write);
  assert.equal(queries.some(q => q.sql.includes("pg_advisory_xact_lock")), false, "KV-only changes need no planning lock");
  assert.equal(queries.at(-1).sql, "COMMIT");
});

test("non-instance metadata changes preserve the existing instance registry", async () => {
  const { queries, store } = recorder();
  const before = { ...state({ a: { lastSeen: 1 } }), taskSeq: 1 };
  await store.saveDelta("local", before, { ...before, taskSeq: 2 });
  const write = metaWrite(queries);
  assert.equal(JSON.parse(write.args[2]).taskSeq, 2);
  assert.deepEqual(JSON.parse(write.args[2]).instances, {});
  assert.deepEqual(write.args[3], []);
});

test("initial persistence contains every instance and strips NULs from changed data", async () => {
  const { queries, store } = recorder();
  await store.saveDelta("local", null, state({ "a\u0000": { name: "se\u0000at" }, b: { lastSeen: 2 } }));
  assert.deepEqual(JSON.parse(metaWrite(queries).args[2]).instances, { a: { name: "seat" }, b: { lastSeen: 2 } });
  queries.length = 0;
  await store.saveDelta("local", state({ "a\u0000": { lastSeen: 1 } }), state({}));
  assert.deepEqual(metaWrite(queries).args[3], ["a"]);
});

test("JSON store still writes complete isolated instances on each persist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "instance-persist-"));
  const data = join(dir, "bus.json");
  const runtime = await createStoreRuntime({ STORE_KIND: "json", DATA: data, ORG_ID: "local" });
  runtime.state.instances = { a: { lastSeen: 1 }, b: { lastSeen: 2 } };
  runtime.markDirty(); runtime.persist();
  assert.deepEqual(JSON.parse(readFileSync(data, "utf8")).instances, runtime.state.instances);
  runtime.state.instances.a.lastSeen = 3;
  runtime.markDirty(); runtime.persist();
  assert.deepEqual(JSON.parse(readFileSync(data, "utf8")).instances, runtime.state.instances);
});
