#!/usr/bin/env node
// #17989: what the watcher of a helper host says and when it ends the session, one look at a time.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHelperWatch, HOURS } from "../../lib/helper-watch.mjs";

const working = (over = {}) => ({ agentId: "a", name: "alpha", task: "build it", worktree: "/work/a", transcript: "/t/a.jsonl", nested: false, state: "working", reason: "", finalId: "", text: "", lastMs: 1000, ...over });
const finished = (over = {}) => working({ state: "completed", finalId: "f1", text: "All done.", lastMs: 2000, ...over });

function desk({ helpers = [working()], maxMs = 12 * HOURS } = {}) {
  const at = { now: 10_000, helpers, alive: true, ready: true, hubUp: true, turn: "ended", ended: 0, sent: [],
    host: { state: "hosting", sessionId: "old", project: "sample", projectDir: "/p/sample", pane: "W1:p1", pid: 77, since: 10_000, helpers, reported: {}, stopped: {} } };
  const watch = createHelperWatch({
    now: () => at.now, load: () => structuredClone(at.host), save: host => { at.host = host; },
    helpers() { if (!at.helpers) throw new Error("unreadable"); return at.helpers; },
    alive: () => at.alive, ready: () => at.ready, turn: () => at.turn, present: async () => {},
    async send(report) { if (!at.hubUp) return { ok: false }; at.sent.push(report.text); return { ok: true }; },
    async end() { at.ended++; return true; },
  }, { quietMs: 30_000, maxMs });
  at.look = async (times = 1, ms = 5000) => { let last; for (let i = 0; i < times; i++) { at.now += ms; last = await watch.step(); } return last; };
  return at;
}

test("a helper silent for hours in one tool call keeps the session open", async () => {
  const at = desk();
  assert.equal(await at.look(1000), "wait");
  assert.deepEqual([at.ended, at.sent.length], [0, 0]);
});

test("a last word is reported once and the session ends after a quiet time", async () => {
  const at = desk({ helpers: [finished()] });
  await at.look(3);
  assert.equal(at.sent.length, 1);
  assert.match(at.sent[0], /Helper alpha.*finished[\s\S]*\/work\/a[\s\S]*\/t\/a\.jsonl[\s\S]*All done\./);
  assert.equal(at.ended, 0, "not at once");
  assert.equal(await at.look(10), "stop");
  assert.deepEqual([at.ended, at.sent.length, at.host.state], [1, 1, "ended"]);
});

test("a helper sent back to work reports again and holds the session meanwhile", async () => {
  const at = desk({ helpers: [finished()] });
  await at.look(3);
  at.helpers = [working()];
  await at.look(50);
  assert.equal(at.ended, 0);
  at.helpers = [finished({ finalId: "f2", text: "Second answer." })];
  await at.look(20);
  assert.equal(at.sent.length, 2);
  assert.match(at.sent[1], /Second answer/);
  assert.equal(at.ended, 1);
});

test("a report the hub did not take keeps the session open until it does", async () => {
  const at = desk({ helpers: [finished()] });
  at.hubUp = false;
  await at.look(100);
  assert.deepEqual([at.sent.length, at.ended], [0, 0]);
  at.hubUp = true;
  await at.look(20);
  assert.deepEqual([at.sent.length, at.ended], [1, 1]);
});

test("nothing is sent before the successor leads: mail from before its start would be backlog to it", async () => {
  const at = desk({ helpers: [finished()] });
  at.ready = false;
  await at.look(50);
  assert.deepEqual([at.sent.length, at.ended], [0, 0]);
});

test("the old session is not ended in the middle of a turn", async () => {
  const at = desk({ helpers: [finished()] });
  at.turn = "working";
  await at.look(100);
  assert.equal(at.ended, 0);
});

test("unreadable transcripts end nothing", async () => {
  const at = desk();
  at.helpers = null;
  await at.look(1000);
  assert.equal(at.ended, 0);
});

test("a dead process: finished helpers are reported, the others are named as stopped, once", async () => {
  const at = desk({ helpers: [working(), finished({ agentId: "b", name: "beta" })] });
  at.alive = false;
  assert.equal(await at.look(), "stop");
  assert.equal(at.sent.length, 2);
  assert.match(at.sent[0], /beta[\s\S]*All done/);
  assert.match(at.sent[1], /process is gone[\s\S]*alpha[\s\S]*\/work\/a/);
  assert.doesNotMatch(at.sent[1], /beta/);
});

test("a dead process with unreadable transcripts still names the helpers it had", async () => {
  const at = desk();
  at.alive = false;
  at.helpers = null;
  await at.look();
  assert.match(at.sent[0], /alpha/);
});

test("a stopped or interrupted helper is reported and does not hold the session", async () => {
  const at = desk({ helpers: [working({ state: "waiting", reason: "interrupted", finalId: "i" }), working({ agentId: "b", name: "beta", state: "stopped" })] });
  await at.look(20);
  assert.equal(at.sent.length, 1);
  assert.match(at.sent[0], /alpha[\s\S]*beta/);
  assert.equal(at.ended, 1);
});

test("background work a helper waits for holds the session, its answer so far goes out", async () => {
  const at = desk({ helpers: [finished({ state: "waiting", reason: "background" })] });
  await at.look(100);
  assert.equal(at.sent.length, 1);
  assert.match(at.sent[0], /background work running/);
  assert.equal(at.ended, 0);
});

test("at the upper bound the successor is told once and nothing is ended", async () => {
  const at = desk({ maxMs: HOURS });
  await at.look(3, HOURS);
  await at.look(50);
  assert.equal(at.sent.length, 1);
  assert.match(at.sent[0], /Nothing was ended[\s\S]*alpha/);
  assert.equal(at.ended, 0);
});

test("helpers of helpers hold the session but report to their own parent", async () => {
  const at = desk({ helpers: [working({ nested: true })] });
  await at.look(20);
  assert.equal(at.ended, 0);
  at.helpers = [finished({ nested: true })];
  await at.look(20);
  assert.deepEqual([at.sent.length, at.ended], [0, 1]);
});

test("a session herdr started again: a helper last heard from before that is gone", async () => {
  const at = desk();
  Object.assign(at.host, { bornAt: 5000, restored: true });
  await at.look(20);
  assert.match(at.sent[0], /process is gone[\s\S]*alpha/);
  assert.equal(at.ended, 1);
});
