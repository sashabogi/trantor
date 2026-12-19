import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { routeCards } from "../../hub/routes/cards.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { activitySentence, isActivityEvent } from "../../lib/activity-feed.mjs";

const fixture = JSON.parse(readFileSync(new URL("../fixtures/activity-afternoon.json", import.meta.url)));
async function readEvents(events, query = {}, filterReadable = (_auth, rows) => rows) {
  let response;
  await routeCards({ req: { method: "GET" }, res: {}, P: "/events", q: query, auth: {},
    ctx: { state: { events }, canon: x => x, filterReadable, json: (_res, code, body) => {
      assert.equal(code, 200); response = body; return true;
    } } });
  return response;
}

test("today's telemetry-heavy log is filtered before the 500-row window", async () => {
  assert.equal(fixture.events.length, 2000);
  assert.equal(fixture.events.filter(e => e.type === "relay.call").length, 1875);
  const raw = await readEvents(fixture.events, { limit: "500" });
  assert.equal(raw.events.length, 500);
  assert.ok(raw.events.some(e => e.type === "relay.call"));
  const feed = await readEvents(fixture.events, { audience: "person", limit: "500" });
  assert.equal(feed.events.length, 117);
  assert.deepEqual(feed.events.map(e => e.id), fixture.events.filter(isActivityEvent).map(e => e.id));
  assert.ok(feed.events.every(e => e.activityText && !e.activityText.includes("relay.call")));
  assert.ok(feed.events.some(e => e.type === "moved"));
  assert.ok(feed.events.some(e => e.type === "message"));
  assert.equal(feed.latest, fixture.events.at(-1).id);
});

test("filter composition and authorization remain in force", async () => {
  const feed = await readEvents(fixture.events, { audience: "person", project: "sample", type: "moved", limit: "2" });
  assert.equal(feed.events.length, 2);
  assert.ok(feed.events.every(e => e.type === "moved"));
  const denied = await readEvents(fixture.events, { audience: "person" }, () => []);
  assert.deepEqual(denied.events, []);
});

test("SSE uses the same rule and sentence while raw streams retain telemetry", () => {
  const state = { events: [], peers: {} };
  const runtime = createEventRuntime({ state, markDirty() {}, AUTH_MODE: "off", canon: x => x });
  const person = [], raw = [];
  runtime.streams.push({ events: true, personFeed: true, res: { write: row => person.push(row) } },
    { events: true, res: { write: row => raw.push(row) } });
  for (const type of ["relay.call", "telemetry.turn", "metric.sample", "heartbeat", "file.read", "file.claim"]) {
    runtime.appendEvent(type, "sample", "worker");
  }
  runtime.appendEvent("moved", "sample", "worker", { taskId: 12, title: "Fix Activity", to: "testing" });
  assert.equal(raw.length, 7);
  assert.equal(person.length, 1);
  assert.match(person[0], /worker moved card #12: Fix Activity to testing/);
  assert.equal(state.events.length, 7);
});

test("sentences name actors, actions, cards and message recipients", () => {
  assert.equal(activitySentence({ type: "created", by: "worker", taskId: 12, title: "Fix Activity" }), "worker created card #12: Fix Activity");
  assert.equal(activitySentence({ type: "message", by: "worker", toSession: "reviewer", refs: [12], text: "Ready" }), "worker messaged reviewer about card #12: Ready");
  for (const type of ["hold.opened", "hold.decided", "verify.gate.opened", "verify.gate.resolved", "proposal.filed", "presence.online"]) {
    const sentence = activitySentence({ type, by: "worker", taskId: 12, title: "Fix Activity" });
    assert.ok(sentence.includes("worker"));
    assert.ok(!sentence.includes(type));
  }
});
