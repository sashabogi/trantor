// Finished sub-agent cards with one title become one card, at the start and every hour, in both stores.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { eventually } from "../lib/waits.mjs";
import { pgTest, postgresConnection } from "../dispatcher/pg-fixture.mjs";
import { PgStore } from "../../lib/store-pg.mjs";

const card = (id, over = {}) => ({ id, project: "p", title: "Explore", _fp: "explore", status: "done", source: "cc-subagent",
  ts: 100 + id, updated: 100 + id, count: 1, costUsd: 0.5, tokens: { input: 1, output: 2, cacheWrite: 3, cacheRead: 4 }, ...over });
const current = tasks => ({ stateVersion: 5, stateReadableFrom: 1, subagentCostReset: true, cardEventsBackfilled: true, taskSeq: 20, tasks,
  events: tasks.map(t => ({ id: t.id, ts: t.ts, type: "created", taskId: t.id, project: "p" })) });
const running = [card(5, { status: "doing", _inflight: 1, _everStarted: true }), card(6, { _inflight: 1 }), card(7, { status: "stale" })];
const tasksAt = async hub => (await (await fetch(`${hub.base}/tasks?project=p`)).json()).tasks;
const tempDir = t => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-merge-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("finished cards merge and a running or parked helper keeps its own card", async () => {
  const { mergeFinishedSubagents } = await import("../../hub/subagent-cards.mjs");
  const state = current([card(2, { count: 3 }), card(1), card(3, { title: "Other", _fp: "other" }), card(4, { project: "q" }), ...running]);
  const before = structuredClone(state.tasks);
  const objects = [...state.tasks];
  assert.equal(mergeFinishedSubagents(state, title => title.toLowerCase()), 1);
  assert.deepEqual(state.tasks.map(t => t.id), [1, 3, 4, 5, 6, 7]);
  const kept = state.tasks[0];
  assert.deepEqual([kept.count, kept.costUsd, kept.status, kept.updated], [4, 1, "done", 102]);
  assert.deepEqual(kept.tokens, { input: 2, output: 4, cacheWrite: 6, cacheRead: 8 });
  assert.deepEqual(state.tasks.slice(1), before.slice(2));
  assert.deepEqual(objects, before, "the saved snapshot's objects stay as they were");
  assert.ok(!state.events.some(e => e.taskId === 2));
  assert.equal(mergeFinishedSubagents(state, title => title.toLowerCase()), 0);
});

test("the hourly pass merges cards that pile up while the hub runs", async t => {
  const dir = tempDir(t);
  const hub = await startTestHub({ dir, env: { RELAY_SUBAGENT_MERGE_MS: "300" } });
  t.after(() => hub.stop());
  const post = body => fetch(`${hub.base}/task`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "p", title: "Explore", source: "cc-subagent", agentType: "Explore", ...body }) });
  for (const agentId of ["a", "b", "c"]) await post({ agentId, enrich: true, status: "doing" });
  assert.equal((await tasksAt(hub)).length, 3, "each running helper has its own card");
  for (const agentId of ["a", "b"]) await post({ agentId, status: "done", costUsd: 0.25 });
  const tasks = await eventually(async () => { const rows = await tasksAt(hub); return rows.length === 2 && rows; }, "the two finished cards to merge");
  assert.deepEqual(tasks.map(x => [x.status, x.count, x.costUsd]).sort(), [["doing", 1, null], ["done", 2, 0.5]]);
});

pgTest("a merge at the start is saved to Postgres", async t => {
  const connection = await postgresConnection();
  const url = connection.connectionString || `postgres://${connection.user}@localhost:${connection.port}/${connection.database}?host=${encodeURIComponent(connection.host)}`;
  const store = new PgStore({ url });
  t.after(() => store.close());
  await store.init();
  const org = `merge${process.pid}`;
  await store.createOrg({ id: org, name: org, ownerPubkey: "o" });
  await store.saveDelta(org, null, { ...current([card(1), card(2), ...running]), events: [] });
  const dir = tempDir(t);
  writeFileSync(join(dir, "bus.json"), "{}");
  const hub = await startTestHub({ dir, env: { RELAY_STORE: "pg", RELAY_DATABASE_URL: url, RELAY_ORG_ID: org } });
  const tasks = await eventually(async () => {
    const saved = (await store.loadSnapshot(org)).tasks;
    return !saved.some(x => x.id === 2) && saved;
  }, "the merged card to be saved");
  await hub.stop();
  assert.deepEqual(tasks.map(x => [x.id, x.status, x.count]), [[1, "done", 2], [5, "doing", 1], [6, "done", 1], [7, "stale", 1]]);
  assert.equal(tasks[0].costUsd, 1);
});
