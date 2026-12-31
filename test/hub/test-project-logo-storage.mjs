import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import pg from "pg";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { createStoreRuntime } from "../../hub/store.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const art = { data: "drawn-fixture-pixels", hash: "fixture-hash", mode: "found", source: "app/icon.png" };

test("JSON migration moves pictures out of hot snapshots and survives old writes and restart", async () => {
  mkdirSync(join(ROOT, ".agent-bus-out"), { recursive: true });
  const dir = mkdtempSync(join(ROOT, ".agent-bus-out/logo-storage-"));
  const DATA = join(dir, "bus.json");
  const legacy = { projectMeta: { orchard: { name: "Orchard", logo: art, automaticLogo: art } } };
  writeFileSync(DATA, JSON.stringify(legacy));
  try {
    const runtime = await createStoreRuntime({ STORE_KIND: "json", DATA, ORG_ID: "test" });
    assert.equal(runtime.state.projectMeta.orchard.logo, undefined);
    assert.equal(runtime.state.projectMeta.orchard.automaticLogo, undefined);
    await runtime.flush();
    assert.equal(readFileSync(DATA, "utf8").includes(art.data), false);
    const files = readdirSync(DATA + ".logos");
    const saved = readFileSync(join(DATA + ".logos", files.find(f => f.endsWith(".json"))), "utf8");
    assert.equal(saved.split(art.data).length - 1, 1, "automatic picture stored once");
    assert.deepEqual((await runtime.projectLogos.read("orchard")).automatic, art);
    runtime.state.messages.push({ id: 1, text: "ordinary chat" }); runtime.markDirty(); await runtime.flush();
    assert.equal(readFileSync(join(DATA + ".logos", files[0]), "utf8"), saved);
    await runtime.projectLogos.update("orchard", previous => ({ ...previous, finder: "original-finder" }));
    // An older hub knows only bus.json and can overwrite it without erasing the sidecar.
    writeFileSync(DATA, JSON.stringify(legacy));
    const restarted = await createStoreRuntime({ STORE_KIND: "json", DATA, ORG_ID: "test" });
    assert.deepEqual((await restarted.projectLogos.read("orchard")).automatic, art);
    assert.equal((await restarted.projectLogos.read("orchard")).finder, "original-finder");
    assert.equal(restarted.state.projectMeta.orchard.logo, undefined);
    await restarted.flush();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

pgTest("Postgres isolates logos from snapshots, preserves them across old writers, and serializes contenders", async t => {
  const { createPgStore } = await import("../../lib/store-pg.mjs");
  const { createLogoStore } = await import("../../hub/logo-store.mjs");
  const { pendingSchemaSteps, SCHEMA_STEPS } = await import("../../lib/store-schema.mjs");
  const dir = mkdtempSync(join(ROOT, ".agent-bus-out/logo-pg-"));
  let pool, durable, runtime;
  try {
    const connection = await postgresConnection();
    const admin = new pg.Client(connection);
    await admin.connect();
    const database = `logo_storage_${process.pid}`;
    t.after(async () => {
      try { await admin.query(`DROP DATABASE IF EXISTS ${database}`); }
      finally { await admin.end(); }
    });
    await admin.query(`CREATE DATABASE ${database}`);
    const url = new URL(connection.connectionString || `postgres://${connection.user}@localhost:${connection.port}/`);
    url.pathname = `/${database}`;
    if (connection.host) url.searchParams.set("host", connection.host);
    const databaseUrl = String(url);
    pool = new pg.Pool({ connectionString: databaseUrl });
    durable = createPgStore({ url: databaseUrl }); await durable.init();
    const legacy = { projectMeta: { orchard: { name: "Orchard", logo: art, automaticLogo: art } } };
    await durable.saveSnapshot("test", legacy);
    runtime = await createStoreRuntime({ STORE_KIND: "pg", PG_URL: databaseUrl, ORG_ID: "test", DATA: join(dir, "bus.json") });
    assert.equal(runtime.state.projectMeta.orchard.logo, undefined);
    await runtime.flush();
    const hot = await durable.getKV("test", "projectMeta");
    assert.equal(JSON.stringify(hot).includes(art.data), false);
    const saved = (await pool.query("SELECT value::text AS value FROM project_logos WHERE org_id='test' AND project='orchard'")).rows[0].value;
    assert.equal(saved.split(art.data).length - 1, 1);
    // The pre-change snapshot writer neither knows nor deletes this table; older schema readers can boot.
    await durable.saveSnapshot("test", legacy);
    assert.deepEqual(await pendingSchemaSteps(pool, SCHEMA_STEPS.filter(step => step.version <= 9)), []);
    await runtime.flush(); await runtime.durableStore.close(); runtime = null;
    runtime = await createStoreRuntime({ STORE_KIND: "pg", PG_URL: databaseUrl, ORG_ID: "test", DATA: join(dir, "bus.json") });
    assert.deepEqual((await runtime.projectLogos.read("orchard")).automatic, art);
    const other = createLogoStore({ pool: pool, orgId: "test" });
    const contenders = await Promise.all([runtime.projectLogos, other].map((store, i) =>
      store.update("race", previous => previous || { version: 1, automatic: { ...art, hash: `candidate-${i}` }, chosen: null, finder: `finder-${i}` })));
    assert.deepEqual(contenders[0], contenders[1]);
    await runtime.projectLogos.update("orchard", previous => ({ ...previous, chosen: { ...art, mode: "chosen", hash: "chosen" } }));
    await runtime.flush(); await runtime.durableStore.close(); runtime = null;
    runtime = await createStoreRuntime({ STORE_KIND: "pg", PG_URL: databaseUrl, ORG_ID: "test", DATA: join(dir, "bus.json") });
    const restored = await runtime.projectLogos.read("orchard");
    assert.equal(restored.chosen.hash, "chosen"); assert.equal(restored.automatic.hash, art.hash);
  } finally {
    await runtime?.flush(); await runtime?.durableStore.close(); await durable?.close(); await pool?.end();
    rmSync(dir, { recursive: true, force: true });
  }
});
