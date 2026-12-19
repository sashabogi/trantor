import { startTestHub } from "../lib/test-hub.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createReaper } from "../../hub/reaper.mjs";
import { createDuty } from "../../hub/duty.mjs";
import { routeCards } from "../../hub/routes/cards.mjs";

const hour = 3600000;
const project = "sample";
const session = "studio:sample";

function fixture() {
  let time = 10 * hour;
  const card = { id: 17, project, source: "capture", status: "testing", assignee: "seat:sample",
    ts: hour, updated: time, history: [{ from: "doing", to: "testing", ts: 6 * hour }] };
  const peer = { project, kind: "orch", lastSeen: time };
  const state = { seq: 0, messages: [], projectMeta: {}, tasks: [card], peers: { [session]: peer } };
  const ctx = { state, now: () => time, ONLINE_MS: 300000, REAP_INTERVAL_MS: 60000, OVERSEER_TICK_MS: 60000,
    sweepPresence() {}, appendEvent() {}, markDirty() {}, pushToStreams() {}, canon: name => name, canRead: () => true,
    json: (_, code, payload) => payload, copyTask: task => task };
  ctx.hubSend = createDuty(ctx).hubSend;
  const tick = () => createReaper(ctx).reapStaleCards();
  const brief = () => routeCards({ ctx, req: { method: "GET" }, P: "/catchup", q: { project } });
  function advance(ms) { time += ms; peer.lastSeen = time; }
  function move(to) {
    card.history.push({ from: card.status, to, ts: time });
    card.status = to;
  }
  return { state, tick, brief, advance, move, card, peer };
}

test("one direct reminder per testing stay, even across reaper restarts and presence changes", async () => {
  const { tick, advance, move, state, card, peer, brief } = fixture();
  tick();
  assert.equal(state.messages.length, 0);
  advance(1);
  tick();
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].to, session);
  assert.equal(state.messages[0].project, project);
  assert.equal(state.messages[0].text, "#17 verified and waiting for you to close it, 4h");
  peer.lastSeen = 0;
  tick();
  advance(10 * hour);
  card.updated = peer.lastSeen;
  move("testing");
  tick();
  assert.equal(state.messages.length, 1);
  assert.deepEqual((await brief()).staleTesting, [{ id: 17, age: "14h" }]);
  move("doing");
  assert.deepEqual((await brief()).staleTesting, []);
  move("testing");
  tick();
  assert.equal(state.messages.length, 1);
  advance(5 * hour);
  tick();
  assert.equal(state.messages.length, 2);
});

test("offline, other projects and pending operator decisions do not trigger reminders", async () => {
  const { state, peer, advance, tick, card, brief } = fixture();
  advance(hour);
  peer.lastSeen = 0;
  state.peers.other = { kind: "orch", project: "other", lastSeen: 11 * hour };
  tick();
  advance(1);
  card.needsApproval = true;
  tick();
  card.needsApproval = false;
  state.tasks.push({ kind: "request", requestCard: card.id, status: "todo", project, ts: peer.lastSeen });
  tick();
  assert.equal(state.messages.length, 0);
  assert.deepEqual((await brief()).staleTesting, []);
  state.tasks.pop();
  tick();
  assert.equal(state.messages.length, 1);
});

test("catch-up includes older work beyond the eight recent cards without sending", async () => {
  const { state, advance, brief, card } = fixture();
  advance(hour);
  card.source = "manual";
  for (let id = 1; id <= 9; id++) state.tasks.push({ id, project, status: "testing", ts: 11 * hour, updated: 11 * hour });
  const snapshot = await brief();
  assert.equal(snapshot.testing.length, 8);
  assert.deepEqual(snapshot.staleTesting, [{ id: 17, age: "5h" }]);
  assert.equal(state.messages.length, 0);
});

test("the running hub delivers once and drops moved cards from catch-up", async () => {
  const hub = await startTestHub({ env: { RELAY_REAP_INTERVAL_MS: "60" } });
  const post = (path, body) => fetch(hub.base + path, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(body) }).then(response => response.json());
  const get = path => fetch(hub.base + path).then(response => response.json());
  try {
    await post("/register", { project, session, kind: "orch" });
    const { task } = await post("/task", { project, title: "Awaiting review", status: "testing", ts: Date.now() - 5 * hour });
    await new Promise(resolve => setTimeout(resolve, 450));
    const inbox = await get(`/inbox?session=${session}&since=0`);
    assert.deepEqual(inbox.messages.map(row => row.text), [`#${task.id} verified and waiting for you to close it, 5h`]);
    await post("/task/update", { id: task.id, status: "doing", by: session });
    assert.deepEqual((await get(`/catchup?project=${project}`)).staleTesting, []);
  } finally {
    await hub.stop();
  }
});
