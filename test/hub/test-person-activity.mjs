import test from "node:test";
import assert from "node:assert/strict";
import { createOverseer } from "../../hub/overseer.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { detectCollisions } from "../../lib/overseer.mjs";
import { personMessageVisible } from "../../lib/person-peer.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const project = "example-health";
function setup() {
  const state = { peers: {}, identities: {}, tasks: [], events: [], messages: [], verifyGateSeq: 0 };
  const events = createEventRuntime({ state, markDirty() {}, AUTH_MODE: "enforce", ONLINE_MS: 90000, canon: x => x });
  const notices = [];
  const overseer = createOverseer({ state, fileClaims: events.fileClaims, now: () => Date.now(),
    appendEvent: events.appendEvent, markDirty() {}, duty: { session: "duty", hubSend: (...args) => notices.push(args) } });
  return { state, events, overseer, notices };
}

test("phone and GLM do not create a collision, including legacy project lanes", () => {
  for (const kind of ["human", "device", "person"]) {
    const { state, overseer, notices } = setup();
    state.peers["ios-iphone"] = { kind, project, lastSeen: Date.now() };
    state.peers[`glm:${project}`] = { kind: "agent", project, lastSeen: Date.now() };
    overseer.overseerTick();
    assert.deepEqual(overseer.lastCollisions, []);
    assert.deepEqual(notices, []);
  }
});

// #17406: a hub restart reads rows back from Postgres, where the signer's kind is not a column.
function restarted(session, signedBy, kind = "") {
  const all = setup();
  all.state.identities = { person: { name: session, kind: signedBy }, seat: { name: "glm", kind: "agent" } };
  all.state.peers[session] = { kind, pubkey: "person", project, lastSeen: Date.now() };
  all.state.peers.glm = { kind: "agent", pubkey: "seat", project, lastSeen: Date.now() };
  return all;
}

test("after a restart the person's key still decides, without a new registration", () => {
  const { events, overseer, notices } = restarted("sasha@mac", "human");
  for (const session of ["sasha@mac", "glm"]) events.fileClaims.set(session, { session, project, file: "app.js", ts: Date.now() });
  overseer.overseerTick();
  assert.deepEqual(overseer.lastCollisions, []);
  assert.deepEqual(notices, []);
  assert.equal(events.deliverable({ from: "hub:duty", to: "sasha@mac", text: "OVERSEER same-project-sessions" }, "sasha@mac"), false);
});

test("an agent that calls itself human stays an agent", () => {
  const { events, overseer, notices } = restarted("mac:example", "agent", "human");
  overseer.overseerTick();
  assert.equal(overseer.lastCollisions.length, 1);
  assert.deepEqual(notices.map(n => n[0]).filter(to => to !== "duty").sort(), ["glm", "mac:example"]);
  assert.equal(events.deliverable({ from: "hub", to: "mac:example", text: "OVERSEER file-overlap" }, "mac:example"), true);
});

test("real collisions notify agents but never a person configured as duty", () => {
  const { state, overseer, notices } = setup();
  state.peers.duty = { kind: "human", project, lastSeen: Date.now() };
  for (const session of ["one", "two"]) state.peers[session] = { project, lastSeen: Date.now() };
  overseer.overseerTick();
  assert.deepEqual(notices.map(n => n[0]).sort(), ["one", "two"]);
});

test("signed phone retains project context after further touches without joining overseer work", () => {
  const { state, events, overseer, notices } = setup();
  const auth = { pubkey: "phone", identity: { name: "ios-iphone", kind: "human", scopes: [] } };
  state.identities.phone = auth.identity;
  events.touch("ios-iphone", "reading", project, undefined, auth);
  events.touch("ios-iphone", "reading", project);
  assert.equal(state.peers["ios-iphone"].project, project);
  state.peers[`glm:${project}`] = { kind: "agent", project, lastSeen: Date.now() };
  overseer.overseerTick();
  assert.deepEqual(overseer.lastCollisions, []);
  assert.deepEqual(notices, []);
});

test("agents working on one project take part in overseer work", () => {
  const { state, events, overseer } = setup();
  for (const session of ["one", "two"]) {
    const auth = { pubkey: session, identity: { name: session, kind: "agent", scopes: [] } };
    state.identities[session] = auth.identity;
    events.touch(session, "working", project, undefined, auth);
    state.peers[session].kind = "agent";
    events.touch(session, "working", project);
    assert.equal(state.peers[session].project, project);
  }
  const inputs = overseer.overseerInputs();
  assert.deepEqual(inputs.peers.map(p => p.session).sort(), ["one", "two"]);
  assert.equal(detectCollisions(inputs).length, 1);
  assert.equal(events.deliverable({ from: "hub", to: "one", text: "OVERSEER file-overlap" }, "one"), true);
});

test("person inbox and live stream suppress lifecycle and historical overseer messages", () => {
  const { state, events } = setup();
  state.peers.phone = { kind: "device" };
  state.peers.desktop = { kind: "human" };
  state.peers.agent = { kind: "agent" };
  const writes = [];
  events.streams.push({ session: "phone", res: { write: text => writes.push(text) } });
  for (const text of ["codex-16:trantor retiring — idle", "codex-16 reporting — ready for a contract", "runner restarted onto 1.2"]) {
    const msg = { from: "codex-16:trantor", to: "all", text };
    assert.equal(events.deliverable(msg, "phone"), false);
    assert.equal(events.deliverable(msg, "desktop"), false);
    assert.equal(events.deliverable(msg, "agent"), true);
    events.pushToStreams(msg);
  }
  assert.deepEqual(writes, []);
  assert.equal(events.deliverable({ from: "hub", to: "phone", text: "OVERSEER same-project-sessions" }, "phone"), false);
  assert.equal(events.deliverable({ from: "agent", to: "phone", text: "Please review #12" }, "phone"), true);
  assert.equal(personMessageVisible({ from: "hub", to: "phone", text: "Your approval is needed" }), true);
  assert.equal(personMessageVisible({ from: "agent", to: "all", text: "Ready to review #12" }), true);
});

test("a seat that registers as human still needs evidence for its checklist", async t => {
  const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(() => hub.stop());
  const call = async (key, path, payload) => {
    const body = JSON.stringify(payload);
    const res = await fetch(hub.base + path, { method: "POST", body,
      headers: { "content-type": "application/json", ...signRequest(key, { method: "POST", path, body }) } });
    return { status: res.status, body: await res.json() };
  };
  const owner = generate(), seat = generate(), name = "glm:demo";
  await call(owner, "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  const { body: { token } } = await call(owner, "/invite", { scopes: [{ project: "demo", role: "write" }] });
  assert.equal((await call(seat, "/enroll", { token, name, kind: "agent" })).status, 200);
  assert.equal((await call(seat, "/register", { session: name, project: "demo", kind: "human" })).status, 200);
  const { body: { task } } = await call(owner, "/task", { project: "demo", title: "work", by: "owner", assignee: name,
    status: "doing", drill: "try it", checklist: ["one"] });
  const moved = await call(seat, "/task/update", { id: task.id, project: "demo", status: "testing", by: name });
  assert.equal(moved.status, 409, JSON.stringify(moved.body));
  assert.match(moved.body.error, /checklist evidence required/);
});
