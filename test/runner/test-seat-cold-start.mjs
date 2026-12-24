// #17932: a message sent while an idle seat's runner is down must wake that seat on its next cold start.
import assert from "node:assert/strict";
import { seatDrill } from "../lib/seat-drill.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const hub = await startTestHub({ env: { RELAY_STORE: "json" } });
const seat = seatDrill("cold-start-drill", hub.base);
try {
  await seat.send("older than this seat");
  seat.start();
  await seat.idle();
  await seat.send("first-contract-marker");
  await seat.until(() => seat.saw("first-contract-marker"), "the first contract to run");
  await seat.until(() => /parked — waiting for the next message/.test(seat.runner.output), "the seat to go idle again");
  assert.equal(seat.saw("older than this seat"), 0, "a new seat starts at the hub's newest message");
  await seat.stop();
  await seat.send("sent-while-down-marker");
  seat.start();
  await seat.idle();
  // Sent after the start: once this one ran, the earlier one had its chance.
  await seat.send("sent-after-start-marker");
  await seat.until(() => seat.saw("sent-after-start-marker"), "the contract sent after the start to run");
  assert.equal(seat.saw("sent-while-down-marker"), 1, `the message sent while the runner was down wakes the seat once\n${seat.runner.output.slice(-1500)}`);
  assert.equal(seat.saw("first-contract-marker"), 1, "finished work does not run again");
  await seat.stop();

  // Idle from its first start: nothing was ever queued, the position still has to survive.
  seat.start();
  await seat.idle();
  await seat.stop();
  await seat.send("second-time-down-marker");
  seat.start();
  await seat.until(() => seat.saw("second-time-down-marker"), "the message sent during the second stop to run");
  console.log("PASS a message sent while the runner was down wakes the seat after a cold start");
} finally {
  await seat.end();
  await hub.stop();
}
