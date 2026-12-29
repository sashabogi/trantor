// The saved hub state moves in numbered steps, in the JSON file and in Postgres.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { STATE_VERSION, migrateState } from "../../hub/migrations.mjs";

const HUB = fileURLToPath(new URL("../../hub.mjs", import.meta.url));
const subagent = (id, over = {}) => ({ id, project: "p", title: "Recall: last session", status: "done", source: "cc-subagent",
  ts: 100 + id, updated: 100 + id, costUsd: 900, tokens: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 }, ...over });
const oldState = () => ({
  messages: [{ id: 7, ts: Date.now(), from: "seat:p", to: "owner", kind: "ask", project: "p", text: "Which colour?" }],
  peers: {}, seq: 7, taskSeq: 5, projectMeta: { p: { goal: "ship" } }, lessons: [],
  tasks: [
    { id: 1, project: "p", title: "card", status: "done", updated: 60, log: [{ ts: 5, by: "a", text: "no\u0000te" }, "junk"],
      history: [{ to: "todo", by: "a", ts: 50 }, { from: "todo", to: "done", by: "b", ts: 60 }] },
    subagent(2), subagent(3, { title: "recall last session" }), subagent(4, { title: "Other" }),
  ],
});
const bySubject = (tasks, id) => tasks.find(t => Number(t.id) === id);

function folder(t, state) {
  const dir = mkdtempSync(join(tmpdir(), "trantor-state-steps-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "bus.json");
  writeFileSync(path, JSON.stringify(state));
  return { dir, path, read: () => JSON.parse(readFileSync(path, "utf8")) };
}

const smoke = dir => spawnSync(process.execPath, [HUB, "--smoke"], { encoding: "utf8", timeout: 60_000,
  env: { ...drillEnv(), HOME: dir, RELAY_DATA_DIR: dir, RELAY_STORE: "json", RELAY_AUTH: "off", TRANTOR_NO_UPDATE_CHECK: "1" } });

function assertMoved({ tasks, events, projectMeta, requests }) {
  assert.deepEqual(requests.map(r => [r.id, r.type, r.ref, r.state]), [[1, "question", 7, "open"]]);
  assert.deepEqual(tasks.map(t => Number(t.id)), [1, 2, 4]);
  assert.equal(bySubject(tasks, 1).ts, 50);
  assert.deepEqual(bySubject(tasks, 1).log, [{ ts: 5, by: "a", text: "note" }]);
  assert.equal(bySubject(tasks, 2).count, 2);
  assert.equal(bySubject(tasks, 4).count, 1);
  for (const id of [2, 4]) {
    assert.equal(bySubject(tasks, id).costUsd, null);
    assert.equal(bySubject(tasks, id).tokens, null);
  }
  assert.deepEqual(events.filter(e => e.taskId === 1).map(e => [e.type, e.from, e.to]), [["created", null, "todo"], ["moved", "todo", "done"]]);
  assert.deepEqual(projectMeta.p, { goal: "ship", reviews: { version: 1, seats: {} } });
}

test("an old JSON state goes through every step once and is saved with its version", async t => {
  const saved = folder(t, oldState());
  let hub = await startTestHub({ dir: saved.dir });
  await eventually(() => saved.read().stateVersion === STATE_VERSION, "the state file to carry its version");
  await hub.stop();
  const first = saved.read();
  assertMoved(first);
  hub = await startTestHub({ dir: saved.dir });
  await hub.stop();
  assert.doesNotMatch(hub.stderr, /saved state moved/);
  const second = saved.read();
  for (const key of ["stateVersion", "tasks", "events", "projectMeta"]) assert.deepEqual(second[key], first[key], key);
});

test("a state every step already covered only gains its version", () => {
  const state = { stateVersion: 0, liveItems: [], liveUploads: [], liveSettings: { enabled: true, keepDays: 30, phone: true }, subagentCostReset: true, cardEventsBackfilled: true, eventSeq: 9,
    projectMeta: { p: { reviews: { version: 1, seats: { a: { tip: "x" } } } } },
    events: [{ id: 9, ts: 5, type: "created", taskId: 1 }],
    tasks: [{ id: 1, ts: 5, history: [{ to: "todo", ts: 5 }], log: [{ ts: 5, by: "a", text: "note" }] },
      subagent(2, { _fp: "recall last session", count: 3 })] };
  const before = structuredClone(state);
  migrateState(state);
  assert.deepEqual(state, { ...before, stateVersion: STATE_VERSION, stateReadableFrom: 1 });
  assert.deepEqual(migrateState(state), []);
});

test("a JSON state newer than the code stops the hub and stays as it is", t => {
  const saved = folder(t, { ...oldState(), stateVersion: 999 });
  const before = readFileSync(saved.path, "utf8");
  const result = smoke(saved.dir);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /bus\.json is at version 999, but this Trantor only knows version 7\. Update Trantor/);
  assert.equal(readFileSync(saved.path, "utf8"), before);
});

test("the smoke check leaves the state file to the hub that is running", t => {
  const saved = folder(t, oldState());
  const before = readFileSync(saved.path, "utf8");
  const result = smoke(saved.dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(saved.path, "utf8"), before);
});

test("a newer JSON state this code can still read opens, and its newer steps run again later", async t => {
  const saved = folder(t, { ...oldState(), stateVersion: 8, stateReadableFrom: 7 });
  const hub = await startTestHub({ dir: saved.dir });
  await fetch(`${hub.base}/task`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "p", title: "written by older code", by: "a" }) });
  await eventually(() => saved.read().tasks.some(task => task.title === "written by older code"), "the new card to be saved");
  await hub.stop();
  assert.equal(saved.read().stateVersion, STATE_VERSION);
  const refused = folder(t, { ...oldState(), stateVersion: 8, stateReadableFrom: 8 });
  assert.match(smoke(refused.dir).stderr, /bus\.json is at version 8, but this Trantor only knows version 7\. Update Trantor/);
});

test("the smoke check does not rewrite the turns file", t => {
  const saved = folder(t, oldState());
  const turns = join(saved.dir, "turns.jsonl");
  const lines = '{"id":"old","ts":1}\nhalf a li';
  writeFileSync(turns, lines);
  assert.equal(smoke(saved.dir).status, 0);
  assert.equal(readFileSync(turns, "utf8"), lines);
});

async function database(t, name) {
  const connection = await postgresConnection();
  const admin = new pg.Client(connection);
  await admin.connect();
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  await admin.end();
  const url = new URL(connection.connectionString || `postgres://${connection.user}@localhost:${connection.port}/`);
  url.pathname = `/${name}`;
  if (connection.host) url.searchParams.set("host", connection.host);
  const store = new PgStore({ url: String(url) });
  t.after(() => store.close());
  await store.init();
  return { store, env: { RELAY_STORE: "pg", RELAY_DATABASE_URL: String(url), RELAY_ORG_ID: "local" } };
}

pgTest("an old Postgres state goes through every step and the changed rows are saved", async t => {
  const { store, env } = await database(t, "state_old");
  await store.saveDelta("local", null, oldState());
  await store.appendEvent("other", { type: "message", project: "elsewhere" });
  const { dir } = folder(t, {});
  let hub = await startTestHub({ dir, env });
  const saved = await eventually(async () => {
    const snapshot = await store.loadSnapshot("local");
    return snapshot.stateVersion === STATE_VERSION && snapshot;
  }, "Postgres to carry the state version");
  await hub.stop();
  assertMoved(saved);
  assert.doesNotMatch(hub.stderr, /EVENT DROPPED/);
  hub = await startTestHub({ dir, env });
  await hub.stop();
  assert.doesNotMatch(hub.stderr, /saved state moved/);
  assert.deepEqual((await store.loadSnapshot("local")).tasks, saved.tasks);
});

pgTest("a Postgres state newer than the code stops the hub", async t => {
  const { store, env } = await database(t, "state_newer");
  await store.setKV("local", "meta", { stateVersion: 999, taskSeq: 7 });
  const { dir } = folder(t, {});
  await assert.rejects(startTestHub({ dir, env }).then(hub => hub.stop()), /at version 999, but this Trantor only knows version 7/);
  assert.deepEqual(await store.getKV("local", "meta"), { stateVersion: 999, taskSeq: 7 });
});

function versionSix() {
  const state = oldState();
  state.tasks[2].title = 'A separate review';
  migrateState(state);
  state.stateVersion = 6;
  delete state.liveItems; delete state.liveUploads; delete state.liveSettings;
  return state;
}
function assertUpgrade(before, after) {
  assert.equal(after.stateVersion, 7);
  for (const key of ['tasks', 'messages', 'events', 'projectMeta', 'requests']) assert.deepEqual(after[key], before[key], key);
  assert.deepEqual(after.liveItems, []); assert.deepEqual(after.liveUploads, []);
  assert.deepEqual(after.liveSettings, { enabled: true, keepDays: 30, phone: true });
}
test('JSON upgrade from 6 preserves real rows and adds only Live state', async t => {
  const before = versionSix(), saved = folder(t, before);
  const hub = await startTestHub({ dir: saved.dir });
  try { await eventually(() => saved.read().stateVersion === 7, 'JSON migration 7'); }
  finally { await hub.stop(); }
  assertUpgrade(before, saved.read());
});
pgTest('Postgres upgrade from 6 preserves real rows and adds only Live state', async t => {
  const { store, env } = await database(t, 'state_six');
  await store.saveDelta('local', null, versionSix());
  const before = await store.loadSnapshot('local'), { dir } = folder(t, {});
  const hub = await startTestHub({ dir, env });
  try { await eventually(async () => (await store.loadSnapshot('local')).stateVersion === 7, 'Postgres migration 7'); }
  finally { await hub.stop(); }
  assertUpgrade(before, await store.loadSnapshot('local'));
});
