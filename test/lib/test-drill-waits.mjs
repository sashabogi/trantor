#!/usr/bin/env node
// #17931: the waits for drills with a real runner.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { morePolls, stopRunner, whileRunning } from "./drill-waits.mjs";

const start = (t, code) => {
  const child = spawn(process.execPath, ["-e", code], { stdio: "ignore" });
  t.after(() => stopRunner(child));
  return child;
};
const idle = "setInterval(() => {}, 1000)";

test("whileRunning answers with what the check found, and a throw means not yet", async t => {
  let calls = 0;
  const answer = await whileRunning(start(t, idle), () => {
    if (++calls < 3) throw new Error("no file yet");
    return "row";
  }, "the row");
  assert.equal(answer, "row");
  assert.equal(calls, 3);
});

test("whileRunning fails at once when the runner ends first, and says how it ended", async t => {
  await assert.rejects(whileRunning(start(t, "process.exit(7)"), () => { throw new Error("no file yet"); }, "the row", () => "last line"),
    /runner exited before the row \(exit=7, signal=null\)\nlast line/);
});

test("evidence that is there when the runner ends still counts", async t => {
  const child = start(t, "process.exit(0)");
  await stopRunner(child);
  assert.equal(await whileRunning(child, () => "row", "the row"), "row");
});

test("morePolls counts from now, not from the start", async t => {
  let polls = 10;
  const waiting = morePolls(start(t, idle), () => polls++, 3);
  assert.equal(polls, 11);
  await waiting;
  assert.ok(polls >= 14, `${polls}`);
});

test("stopRunner returns only once the child is gone, also when it already was", async t => {
  const child = start(t, idle);
  await stopRunner(child);
  assert.equal(child.signalCode, "SIGKILL");
  await stopRunner(child);
});
