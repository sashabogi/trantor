// The Postgres schema moves in numbered steps: all or nothing, once each, and never backwards.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import pg from "pg";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { IDENTITY_KINDS } from "../../lib/store-contract.mjs";
import { SCHEMA_STEPS, SCHEMA_VERSION } from "../../lib/store-schema.mjs";

// pg_dump of the schema the last release before the numbered steps created.
const V1_SCHEMA = readFileSync(new URL("../fixtures/hub-schema-v1.sql", import.meta.url), "utf8");
const V1_ROWS = `
INSERT INTO orgs VALUES ('local','Local','local-owner',1);
INSERT INTO org_members VALUES ('local','local-owner','owner',1);
INSERT INTO identities VALUES ('pk1','local','seat','agent','{"p":"write"}','pk0',5,NULL);
INSERT INTO events(id,org_id,ts,type,project,by_session,task_id,payload) VALUES (41,'local',7,'created','p','seat',3,'{"title":"card"}');
INSERT INTO tasks(id,org_id,project,title,status,cost_usd,history,created,updated) VALUES (3,'local','p','card','doing',1.5,'[{"to":"doing","ts":7}]',7,8);
INSERT INTO messages(id,org_id,ts,from_session,to_session,project,text) VALUES (9,'local',7,'a','b','p','hello');
INSERT INTO peers(session,org_id,project,status,last_seen,delivered_up_to) VALUES ('seat:p','local','p','working',9,4);
INSERT INTO kv VALUES ('local','meta','{"taskSeq":3}');
INSERT INTO schema_meta VALUES (1,1700000000000);
`;
const TODAY_ROWS = `
UPDATE identities SET kind='tool';
UPDATE tasks SET extra='{"costKind":"notional"}';
UPDATE messages SET re=8, wake=false, kind='receipt', options='["yes","no"]';
UPDATE peers SET kind='agent', machine='mac', llm='kimi', model='k2', account_identity='{"id":1}', adapter_version='v3';
INSERT INTO devices VALUES ('local','pk1','token','sandbox','app','phone',1,2,'private','["p"]');
INSERT INTO turns(org_id,id,ts,project,agent,persona,machine,outcome,model,row) VALUES ('local','t1',1,'p','a','a','m','completed','x','{"id":"t1"}');
`;
// What later steps add to that schema; the dump itself stays as it was.
const LATER_STEPS = SCHEMA_STEPS.filter(step => step.version > 7).map(step => step.sql).join("\n");
const UNDO_ADDITIONS = `
DROP TABLE devices, turns;
ALTER TABLE tasks DROP COLUMN extra;
ALTER TABLE messages DROP COLUMN re, DROP COLUMN wake, DROP COLUMN kind, DROP COLUMN options;
ALTER TABLE peers DROP COLUMN kind, DROP COLUMN machine, DROP COLUMN llm, DROP COLUMN model, DROP COLUMN account_identity, DROP COLUMN adapter_version;
ALTER TABLE identities DROP CONSTRAINT identities_kind_check;
ALTER TABLE identities ADD CONSTRAINT identities_kind_check CHECK (kind IN ('human','agent'));
`;

async function database(t, name, ...setup) {
  const connection = await postgresConnection();
  const admin = new pg.Client(connection);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  let settings = { ...connection, database: name };
  if (connection.connectionString) {
    const url = new URL(connection.connectionString);
    url.pathname = `/${name}`;
    settings = { connectionString: String(url) };
  }
  const pool = new pg.Pool(settings);
  t.after(() => pool.end());
  for (const sql of setup) await pool.query(sql);
  return pool;
}

const query = async (pool, sql) => (await pool.query(sql)).rows;
const versions = async pool => (await query(pool, "SELECT version FROM schema_meta ORDER BY version")).map(r => r.version);

async function catalog(pool, { positions = true } = {}) {
  return {
    columns: await query(pool, `SELECT table_name, column_name, ${positions ? "ordinal_position," : ""} data_type, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema='public' AND table_name<>'schema_meta' ORDER BY table_name, ${positions ? "ordinal_position" : "column_name"}`),
    constraints: await query(pool, `SELECT conrelid::regclass::text AS table, conname, pg_get_constraintdef(oid) AS def
      FROM pg_constraint WHERE connamespace='public'::regnamespace AND conrelid<>to_regclass('schema_meta') ORDER BY 1,2`),
    indexes: await query(pool, "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' ORDER BY 1"),
  };
}

async function rows(pool) {
  const all = {};
  for (const { name } of await query(pool, "SELECT tablename AS name FROM pg_tables WHERE schemaname='public' AND tablename<>'schema_meta' ORDER BY 1")) {
    all[name] = (await query(pool, `SELECT to_jsonb(t) AS row FROM ${name} t ORDER BY t::text`)).map(r => r.row);
  }
  return all;
}

pgTest("a database with today's schema keeps its shape and every row", async t => {
  const pool = await database(t, "steps_today", V1_SCHEMA, V1_ROWS, TODAY_ROWS);
  const expected = await database(t, "steps_today_expected", V1_SCHEMA, V1_ROWS, TODAY_ROWS, LATER_STEPS);
  const before = { catalog: await catalog(expected), rows: await rows(expected) };
  await new PgStore({ pool }).init();
  assert.deepEqual({ catalog: await catalog(pool), rows: await rows(pool) }, before);
  assert.deepEqual(await versions(pool), SCHEMA_STEPS.map(step => step.version));
  const applied = await query(pool, "SELECT * FROM schema_meta ORDER BY version");
  await new PgStore({ pool }).init();
  assert.deepEqual(await query(pool, "SELECT * FROM schema_meta ORDER BY version"), applied, "a second start applies nothing");
  assert.deepEqual({ catalog: await catalog(pool), rows: await rows(pool) }, before);
});

pgTest("an empty database gets today's schema", async t => {
  const today = await database(t, "steps_reference", V1_SCHEMA, LATER_STEPS);
  const fresh = await database(t, "steps_fresh");
  await new PgStore({ pool: fresh }).init();
  assert.deepEqual(await catalog(fresh), await catalog(today));
});

pgTest("the first released shape gains what it lacks and loses nothing", async t => {
  const today = await database(t, "steps_target", V1_SCHEMA, LATER_STEPS);
  const old = await database(t, "steps_first", V1_SCHEMA, V1_ROWS, UNDO_ADDITIONS);
  const before = await rows(old);
  await new PgStore({ pool: old }).init();
  assert.deepEqual(await catalog(old, { positions: false }), await catalog(today, { positions: false }));
  const after = await rows(old);
  for (const [table, saved] of Object.entries(before)) {
    assert.equal(after[table].length, saved.length, table);
    saved.forEach((row, i) => assert.deepEqual({ ...after[table][i], ...row }, after[table][i], table));
  }
  assert.equal(after.messages[0].wake, null, "an old message is not turned into an ack");
});

pgTest("a database newer than the code is refused and left alone", async t => {
  const pool = await database(t, "steps_newer", V1_SCHEMA, V1_ROWS, UNDO_ADDITIONS, "INSERT INTO schema_meta VALUES (999,2)");
  const before = { catalog: await catalog(pool), rows: await rows(pool) };
  await assert.rejects(new PgStore({ pool }).init(), new RegExp(`at version 999, but this Trantor only knows version ${SCHEMA_VERSION}\\. Update Trantor`));
  assert.deepEqual({ catalog: await catalog(pool), rows: await rows(pool) }, before);
  assert.deepEqual(await versions(pool), [1, 999]);
});

pgTest("a failing step takes the steps before it back", async t => {
  const { migrateSchema } = await import("../../lib/store-schema.mjs");
  const pool = await database(t, "steps_failing", V1_SCHEMA, V1_ROWS, UNDO_ADDITIONS);
  const before = { catalog: await catalog(pool), rows: await rows(pool) };
  const steps = [...SCHEMA_STEPS, { version: SCHEMA_VERSION + 1, readableFrom: SCHEMA_VERSION, name: "broken", sql: "ALTER TABLE nowhere ADD COLUMN x INT" }];
  const store = new PgStore({ pool });
  await assert.rejects(store.transaction(client => migrateSchema(client, { steps }), { isolation: "read committed" }),
    new RegExp(`database step ${SCHEMA_VERSION + 1} \\(broken\\) failed: relation "nowhere" does not exist`));
  assert.deepEqual({ catalog: await catalog(pool), rows: await rows(pool) }, before);
  assert.deepEqual(await versions(pool), [1]);
});

pgTest("two hubs starting at once apply each step once", async t => {
  const pool = await database(t, "steps_race");
  await Promise.all([1, 2, 3, 4].map(() => new PgStore({ pool }).init()));
  assert.deepEqual(await versions(pool), SCHEMA_STEPS.map(step => step.version));
});

pgTest("the identity check accepts every kind the code writes", async t => {
  const pool = await database(t, "steps_kinds");
  const store = new PgStore({ pool });
  await store.init();
  for (const kind of IDENTITY_KINDS) await store.upsertIdentity("local", { pubkey: `pk-${kind}`, name: kind, kind });
});

test("the released core step stays unchanged and step 8 alone adds unmerged", async () => {
  assert.doesNotMatch(SCHEMA_STEPS[0].sql, /\bunmerged\b/);
  assert.equal(SCHEMA_STEPS[7].version, 8);
  assert.match(SCHEMA_STEPS[7].sql, /ALTER TABLE peers ADD COLUMN IF NOT EXISTS unmerged JSONB/);
});

test("steps must be numbered in order without gaps", async () => {
  const { latestVersion } = await import("../../lib/store-steps.mjs");
  const steps = (version, readableFrom) => [{ version: 1, readableFrom: 1, name: "a" }, { version: 2, readableFrom: 2, name: "b" }, { version, readableFrom, name: "c" }];
  assert.equal(latestVersion(steps(3, 2)), 3);
  assert.throws(() => latestVersion(steps(4, 2)), /step "c" must be number 3, not 4/);
  for (const wrong of [undefined, 1, 4]) {
    assert.throws(() => latestVersion(steps(3, wrong)), /step "c" must say from which version it is readable, 2 to 3/);
  }
});

pgTest("the previous code opens a database after a pure addition, and not after a breaking step", async t => {
  const { migrateSchema } = await import("../../lib/store-schema.mjs");
  for (const [readableFrom, opens] of [[SCHEMA_VERSION, true], [SCHEMA_VERSION + 1, false]]) {
    const pool = await database(t, `steps_back_${readableFrom}`, V1_SCHEMA, V1_ROWS);
    const store = new PgStore({ pool });
    const next = [...SCHEMA_STEPS, { version: SCHEMA_VERSION + 1, readableFrom, name: "a column", sql: "ALTER TABLE tasks ADD COLUMN later TEXT DEFAULT 'kept'" }];
    await store.transaction(client => migrateSchema(client, { steps: next }), { isolation: "read committed" });
    const before = { catalog: await catalog(pool), rows: await rows(pool) };
    if (opens) await store.init();
    else await assert.rejects(store.init(), new RegExp(`at version ${SCHEMA_VERSION + 1}, but this Trantor only knows version ${SCHEMA_VERSION}\\. Update Trantor`));
    assert.deepEqual({ catalog: await catalog(pool), rows: await rows(pool) }, before);
    assert.deepEqual(await versions(pool), [...SCHEMA_STEPS.map(step => step.version), SCHEMA_VERSION + 1]);
  }
});
