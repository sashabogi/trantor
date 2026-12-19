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
  const card = { id: 17, title: "Awaiting review", project, source: "capture", status: "testing", assignee: "seat:sample",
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
  assert.equal(state.messages[0].text, "Stale testing cards awaiting your review:\n#17 Awaiting review, 0.2 days in testing");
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
    assert.deepEqual(inbox.messages.map(row => row.text), [`Stale testing cards awaiting your review:\n#${task.id} Awaiting review, 0.2 days in testing`]);
    await post("/task/update", { id: task.id, status: "doing", by: session });
    assert.deepEqual((await get(`/catchup?project=${project}`)).staleTesting, []);
  } finally {
    await hub.stop();
  }
});

test("100 stale cards form one digest; unchanged sets stay silent and only additions are listed", () => {
  const { state, card, tick, advance } = fixture();
  state.tasks = Array.from({ length: 100 }, (_, index) => ({
    ...card, id: index + 1, title: `Review item ${index + 1}`,
  }));
  advance(hour);
  tick();
  assert.equal(state.messages.length, 1);
  const first = state.messages[0].text;
  assert.equal(first.split("\n").filter(line => /^#/.test(line)).length, 30);
  assert.match(first, /#1 Review item 1, 0.2 days in testing/);
  assert.match(first, /and 70 more/);
  advance(24 * hour);
  tick();
  assert.equal(state.messages.length, 1);
  state.tasks.push(...[101, 102].map(id => ({ ...card, id, title: `New review ${id}` })));
  advance(5 * hour);
  tick();
  assert.equal(state.messages.length, 2);
  const next = state.messages[1].text;
  assert.match(next, /#101 New review 101/);
  assert.match(next, /#102 New review 102/);
  assert.doesNotMatch(next, /#1 Review/);
  assert.match(next, /100 other stale testing cards/);
  state.tasks.splice(0, 50);
  tick();
  assert.equal(state.messages.length, 2);
});

test("additions wait for the four-hour window and cards that leave are not announced", () => {
  const { state, card, tick, advance } = fixture();
  advance(hour);
  tick();
  state.tasks.push({ ...card, id: 18, title: "Pending addition" });
  advance(hour);
  tick();
  assert.equal(state.messages.length, 1);
  state.tasks.push({ ...card, id: 19, title: "Leaves before digest" });
  tick();
  state.tasks.pop();
  advance(3 * hour);
  tick();
  assert.equal(state.messages.length, 2);
  assert.match(state.messages[1].text, /#18 Pending addition/);
  assert.doesNotMatch(state.messages[1].text, /#19/);
});

test("digest memory survives serialization and recipients remain independent", () => {
  const { state, card, tick, advance } = fixture();
  const other = "studio:other";
  state.peers[other] = { project: "other", kind: "orch", lastSeen: 11 * hour };
  state.tasks.push({ ...card, id: 18, project: "other" });
  advance(hour);
  tick();
  assert.deepEqual(state.messages.map(message => message.to).sort(), [other, session].sort());
  state.projectMeta = JSON.parse(JSON.stringify(state.projectMeta));
  advance(24 * hour);
  state.peers[other].lastSeen = 35 * hour;
  tick();
  assert.equal(state.messages.length, 2);
});

test("long titles leave room for the overflow count within the bus message limit", () => {
  const { state, card, tick, advance } = fixture();
  state.tasks = Array.from({ length: 100 }, (_, id) => ({
    ...card, id, title: "Long title ".repeat(50),
  }));
  advance(hour);
  tick();
  const text = state.messages[0].text;
  const listed = text.split("\n").filter(line => /^#/.test(line)).length;
  assert.ok(listed > 0 && listed <= 30);
  assert.ok(text.length < 2000);
  assert.ok(text.endsWith(`and ${100 - listed} more`));
});
