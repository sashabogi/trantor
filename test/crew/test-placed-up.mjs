#!/usr/bin/env node
// #19113: where a hub-chosen seat may start. A doubtful sign-in is asked twice; a refusal on a
// hub-chosen machine never falls back to this machine.
import assert from "node:assert/strict";
import test from "node:test";
import { upThereOrHere, startThereAskedTwice } from "../../bin/crew/placed-up.mjs";

test("a doubtful sign-in is asked twice; a second no is believed", async () => {
  const calls = [];
  const answers = [
    { ok: false, reason: "kimi is signed out on this machine" },
    { ok: true, seat: "kimi:demo" },
  ];
  const startThere = async (machine, args) => { calls.push([machine, args]); return answers.shift(); };
  const said = [];
  const result = await startThereAskedTwice("buildbox", ["up"], startThere, { say: text => said.push(text), pause: async () => {} });
  assert.equal(result.ok, true);
  assert.equal(calls.length, 2, "the doubt was asked twice");
  assert.match(said[0], /asking again to be sure/);
});

test("a second no carries that it was asked twice", async () => {
  const calls = [];
  const startThere = async () => { calls.push(1); return { ok: false, reason: "kimi is signed out on this machine" }; };
  const result = await startThereAskedTwice("buildbox", ["up"], startThere, { say: () => {}, pause: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 2);
  assert.match(result.reason, /asked twice, same answer/);
});

test("a refusal that is not about sign-in is not retried", async () => {
  const calls = [];
  const startThere = async () => { calls.push(1); return { ok: false, reason: "agy is not installed there" }; };
  const result = await startThereAskedTwice("buildbox", ["up"], startThere, { say: () => {}, pause: async () => {} });
  assert.equal(result.ok, false);
  assert.equal(calls.length, 1);
});

test("on a hub-chosen machine a refusal starts nothing here", async () => {
  const hereCalls = [];
  const placed = await upThereOrHere({
    machine: "buildbox",
    specs: ["kimi"],
    allowHere: false,
    there: async () => ({ ok: false, notStarted: ["kimi"], reason: "kimi is signed out on this machine", nothingStarted: true }),
    here: async () => { hereCalls.push(1); return { ok: true, seats: [] }; },
  });
  assert.equal(placed.ok, false);
  assert.equal(hereCalls.length, 0, "never here as a fallback");
  assert.match(placed.reason, /meant for buildbox/);
  assert.match(placed.reason, /signed out/);
});

test("a full success on the hub-chosen machine keeps the seats", async () => {
  const placed = await upThereOrHere({
    machine: "buildbox",
    specs: ["kimi"],
    allowHere: false,
    there: async () => ({ ok: true, seat: "kimi:demo" }),
  });
  assert.equal(placed.ok, true);
  assert.deepEqual(placed.seats, [{ seat: "kimi:demo", machine: "buildbox" }]);
});
