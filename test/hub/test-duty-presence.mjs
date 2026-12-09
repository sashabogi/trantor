import assert from "node:assert/strict";
import { createDuty } from "../../hub/duty.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { mkdtempSync, rmSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

process.env.RELAY_DUTY_SESSION = "duty:test";
delete process.env.RELAY_DUTY_DARK_MS;
let clock = Date.now();
const events = [];
const state = { peers: { "duty:test": { lastSeen: clock } }, messages: [] };
const duty = createDuty({
  state, now: () => clock, ONLINE_MS: 1000, OVERSEER_TICK_MS: 3600000,
  appendEvent: (type) => events.push(type), markDirty: () => {},
});

assert.equal(duty.dutyLiveness().online, true);
clock += 1001;
assert.equal(duty.dutyLiveness().online, false, "silent duty expires at the seat presence window");
assert.equal(duty.dutyLiveness().beating, false);
assert.equal(duty.dutyLiveness().consuming, false);
assert.equal(clock - duty.darkSince, clock - state.peers["duty:test"].lastSeen, "health counts from last seen before the next tick");
duty.dutyTick();
clock += 2000;
duty.dutyTick();
assert.equal(clock - duty.darkSince, clock - state.peers["duty:test"].lastSeen, "dark age counts from last seen after ticks");
assert.deepEqual(events, ["duty-dark"]);

state.peers["duty:test"].lastSeen = clock;
assert.equal(duty.dutyLiveness().online, true);
assert.equal(duty.darkSince, 0, "health clears on a fresh heartbeat");
duty.dutyTick();
assert.deepEqual(events, ["duty-dark", "duty-back"]);

duty.setSession("");
clock += 20000;
duty.dutyTick();
assert.equal(duty.dutyLiveness().configured, false);
assert.equal(duty.darkSince, 0, "declared down does not warn");
assert.deepEqual(events, ["duty-dark", "duty-back"]);
console.log("duty presence: expiry, dark age, recovery, and declared down passed");

const dir = mkdtempSync(new URL("../../.agent-bus-out/duty-presence-", import.meta.url));
const hub = await startTestHub({ dir, env: {
  RELAY_DUTY_SESSION: "duty:test", RELAY_ONLINE_MS: "600",
  RELAY_OVERSEER_TICK_MS: "3600000", RELAY_DUTY_DARK_MS: "600000",
} });
try {
  await fetch(`${hub.base}/inbox?session=duty:test&since=0`);
  let health = await fetch(`${hub.base}/health`).then(r => r.json());
  assert.equal(health.duty.online, true);
  await sleep(750);
  health = await fetch(`${hub.base}/health`).then(r => r.json());
  assert.equal(health.duty.online, false);
  assert.equal(health.duty.beating, false);
  assert.equal(health.duty.consuming, false);
  assert.ok(health.duty.darkSinceMs > 0);
  assert.ok(Math.abs(health.duty.darkSinceMs - health.duty.lastSeenMs) < 50,
    "HTTP dark age includes the presence window since the last heartbeat");
  await fetch(`${hub.base}/inbox?session=duty:test&since=0`);
  health = await fetch(`${hub.base}/health`).then(r => r.json());
  assert.equal(health.duty.online, true);
  assert.equal(health.duty.darkSinceMs, 0);
  console.log("duty presence: HTTP health expires and recovers before the duty tick");
} finally {
  await hub.stop();
  rmSync(dir, { recursive: true, force: true });
}
