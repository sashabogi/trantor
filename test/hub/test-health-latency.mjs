#!/usr/bin/env node
// /health answers from memory, and a save sends only what changed, however large the hub's state is.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";

const dir = mkdtempSync(join(tmpdir(), "trantor-health-latency-"));
mkdirSync(join(dir, ".agent-bus"), { recursive: true });
const now = Date.now();
const messages = Array.from({ length: 5000 }, (_, i) => ({
  id: i + 1, ts: now - (5000 - i) * 1000, from_session: `seat-${i % 24}:trantor`,
  to_session: i % 5 === 0 ? "trantor-duty" : "all", text: `message ${i} ${"representative relay payload ".repeat(12)}`,
  project: "trantor", refs: [], re: null, wake: null, kind: null,
}));
const events = Array.from({ length: 50000 }, (_, i) => ({
  id: i + 1, ts: now - (50000 - i) * 100, type: "message", project: "trantor",
  by_session: `seat-${i % 24}:trantor`, task_id: null, payload: { msgId: i + 1, refs: [] },
}));
const tasks = Array.from({ length: 2000 }, (_, i) => ({
  id: i + 1, org_id: "default", project: "trantor", title: `task ${i}`, status: "doing",
  assignee: `seat-${i % 24}:trantor`, source: "session", difficulty: "", model: "", phase: "",
  cost_usd: null, deps: [], history: Array.from({ length: 20 }, (_, n) => ({ from: "todo", to: "doing", by: "fixture", ts: now - n })),
  created: now, updated: now, extra: { log: Array.from({ length: 20 }, (_, n) => ({ text: `task note ${n} ${"representative note ".repeat(6)}`, ts: now - n })) },
}));
const seedPath = join(dir, "pg-seed.json"), writesPath = join(dir, "pg-writes.log");
const seed = JSON.stringify({
  messages, events, tasks,
  peers: [{ session: "trantor-duty", last_seen: now, delivered_up_to: 0, project: "trantor", online: true }],
  kv: [{ key: "meta", value: { cardEventsBackfilled: true, eventSeq: events.length, taskSeq: tasks.length } }, { key: "seq", value: messages.length }],
});
const seedBytes = Buffer.byteLength(seed);
writeFileSync(seedPath, seed);

let hub;
try {
  const loader = new URL("./fake-pg-loader.mjs", import.meta.url).href;
  const nodeOptions = [process.env.NODE_OPTIONS, `--import=${loader}`].filter(Boolean).join(" ");
  hub = await startTestHub({ ticks: true, dir, env: {
    RELAY_STORE: "pg", RELAY_DATABASE_URL: "postgres://test", RELAY_TEST_PG_SEED: seedPath,
    RELAY_TEST_PG_WRITES: writesPath, NODE_OPTIONS: nodeOptions,
    RELAY_EVENT_CAP: "50000", RELAY_DUTY_SESSION: "trantor-duty",
  } });
  // One line for each statement the hub sent to the database: its size and its first words.
  const sent = () => readFileSync(writesPath, "utf8").trim().split("\n").filter(Boolean)
    .map(line => ({ bytes: Number(line.split(" ")[0]), sql: line.slice(line.indexOf(" ") + 1) }));
  const save = async () => { writeFileSync(writesPath, ""); await hub.tick("persist"); return sent(); };
  const post = async (path, payload) => {
    const response = await fetch(hub.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
    assert.equal(response.status, 200, path);
  };
  const count = (rows, start) => rows.filter(row => row.sql.startsWith(start)).length;
  await save();

  writeFileSync(writesPath, "");
  for (let i = 0; i < 50; i++) {
    const response = await fetch(`${hub.base}/health`);
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength < 4096, "/health stays small");
  }
  assert.deepEqual(sent(), [], "/health never asks the database");

  for (let i = 0; i < 100; i++) await post("/send", { from: "perf-seat:trantor", to: "all", project: "trantor", text: `persist churn ${i}` });
  const churn = await save();
  assert.equal(count(churn, "BEGIN"), 1, "100 messages, one save");
  assert.equal(count(churn, "INSERT INTO tasks("), 0, "no unchanged card is written");
  const churnBytes = churn.reduce((sum, row) => sum + row.bytes, 0);
  assert.ok(churnBytes < 400_000, `100 messages took ${churnBytes} bytes of a ${seedBytes} byte state`);

  await post("/task/update", { id: 1, title: "task updated through copy-on-write", by: "latency-drill" });
  const edit = await save();
  assert.equal(count(edit, "INSERT INTO tasks("), 1, "one edited card, one write");
  console.log(`state ${seedBytes}B; 100 messages: ${churn.length} statements, ${churnBytes}B; one edit: ${edit.length} statements`);
} finally {
  if (hub) await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
