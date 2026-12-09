import assert from "node:assert/strict";
import { test } from "node:test";
import { createDuty } from "../../hub/duty.mjs";

const MINUTE = 60_000;
function fixture({ phase = "working", turnMinutes = 10, heartbeatMinutes = 0, delivered = false } = {}) {
  let time = Date.now();
  const sentAt = time;
  const peer = { phase, phaseSince: time - turnMinutes * MINUTE, lastSeen: time - heartbeatMinutes * MINUTE, deliveredUpTo: delivered ? 1 : 0 };
  const state = {
    dutySession: "duty:project", seq: 1,
    peers: { "seat:project": peer, "duty:project": { lastSeen: time, deliveredUpTo: 1 } },
    messages: [{ id: 1, ts: sentAt, from: "sender:project", to: "seat:project", text: "contract", project: "project" }],
  };
  const duty = createDuty({ state, now: () => time, appendEvent() {}, markDirty() {}, pushToStreams() {}, OVERSEER_TICK_MS: 2 ** 30 });
  return {
    peer,
    tick(minutes, beat = true) {
      time = sentAt + minutes * MINUTE;
      state.peers["duty:project"].lastSeen = time;
      state.peers["duty:project"].deliveredUpTo = state.seq;
      if (beat) peer.lastSeen = time;
      duty.dutyTick();
      return state.messages.filter(m => m.from === "hub:duty");
    },
  };
}

test("a fresh working seat queues contracts without alerting", () => {
  const f = fixture();
  assert.equal(f.tick(2).length, 0);
  assert.equal(f.tick(30).length, 0);
});

for (const phase of ["idle", undefined]) {
  test(`a ${phase || "missing"} phase keeps the two-minute escalation`, () => {
    const f = fixture();
    f.peer.phase = phase;
    assert.equal(f.tick(1.99).length, 0);
    const alerts = f.tick(2);
    assert.equal(alerts.length, 1);
    assert.match(alerts[0].text, /UNDELIVERED for 2m/);
  });
}

test("the turn ceiling uses turn start even for a recently sent contract", () => {
  const f = fixture({ turnMinutes: 58 });
  const alerts = f.tick(2);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /queued 2m behind a running turn/);
  assert.equal(f.tick(5).length, 1);
});

test("a long queued contract names its duration and alerts only once", () => {
  const f = fixture({ turnMinutes: 0 });
  assert.equal(f.tick(59).length, 0);
  const alerts = f.tick(63);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /queued 63m behind a running turn/);
  assert.equal(f.tick(64).length, 1);
});

test("a stale working heartbeat ends queue suppression at two minutes", () => {
  const f = fixture();
  assert.equal(f.tick(2).length, 0);
  const alerts = f.tick(4, false);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].text, /queued 4m behind a running turn/);
  assert.match(alerts[0].text, /heartbeat stale/);
  assert.equal(f.tick(5, false).length, 1);
});

test("delivered contracts never alert even beyond the ceiling", () => {
  const f = fixture({ delivered: true });
  assert.equal(f.tick(63).length, 0);
});

test("an offline recipient keeps the two-minute escalation", () => {
  const f = fixture({ phase: "idle", heartbeatMinutes: 10 });
  assert.equal(f.tick(1.99, false).length, 0);
  assert.match(f.tick(2, false)[0].text, /UNDELIVERED for 2m/);
});
