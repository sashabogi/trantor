import test from "node:test";
import assert from "node:assert/strict";
import { createOverseer } from "../../hub/overseer.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { detectCollisions } from "../../lib/overseer.mjs";
import { personMessageVisible } from "../../lib/person-peer.mjs";

const project = "example-health";
function setup() {
  const state = { peers: {}, tasks: [], events: [], messages: [], verifyGateSeq: 0 };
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

test("pure collision rules exclude people and their file claims", () => {
  const now = Date.now();
  const peers = [{ session: "ios-iphone", identity: { kind: "human" }, project, lastSeen: now },
    { session: "glm", kind: "agent", project, lastSeen: now }];
  const claims = peers.map(p => ({ session: p.session, project, file: "app.js", ts: now }));
  assert.deepEqual(detectCollisions({ peers, claims, now }), []);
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
  const auth = { identity: { name: "ios-iphone", kind: "human", scopes: [] } };
  events.touch("ios-iphone", "reading", project, undefined, auth);
  events.touch("ios-iphone", "reading", project);
  assert.equal(state.peers["ios-iphone"].project, project);
  state.peers[`glm:${project}`] = { kind: "agent", project, lastSeen: Date.now() };
  overseer.overseerTick();
  assert.deepEqual(overseer.lastCollisions, []);
  assert.deepEqual(notices, []);
});

test("an agent whose key was enrolled as a person still participates in overseer work", () => {
  const { state, events, overseer } = setup();
  for (const session of ["one", "two"]) {
    const auth = { identity: { name: session, kind: "human", scopes: [] } };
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
