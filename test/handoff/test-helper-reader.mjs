#!/usr/bin/env node
// #17989: one view over every conversation a process had. After /clear Claude Code writes the helpers on in the new session's folder.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { answers, asks, calls, launched, notified, says, sessionFiles, turnEnded } from "../lib/helper-world.mjs";
import { createHelperWatch, helperReader, helpersAtWork } from "../../lib/helper-watch.mjs";

let folder, first, second;
beforeEach(() => { folder = mkdtempSync(join(tmpdir(), "reader-")); first = sessionFiles(folder, "first"); second = sessionFiles(folder, "second"); });
afterEach(() => rmSync(folder, { recursive: true, force: true }));
const T = 1_800_000_000_000, at = seconds => T + seconds * 1000;
const both = () => [first.transcript, second.transcript];
const read = (commands, paths = both()) => helperReader(paths, commands)();
const none = () => [], some = () => [{ pid: 9, command: "sleep 420" }];
const flowDone = (id, text, ms) => asks(`<task-notification>\n<task-id>w1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>completed</status>\n<result>${text}</result>\n</task-notification>`, ms);

// alpha was in a tool call at /clear and finished after it; the first copy stays as it was.
function cleared() {
  const tells = (id, text, ms) => calls("SendMessage", id, { to: "main", message: text }, ms);
  first.parent([launched("tool-alpha", "alpha", at(1)), turnEnded(at(2))]);
  first.helper("alpha", [asks("go", at(1)), tells("m1", "one", at(3)), answers("m1", "ok", at(4)), calls("Bash", "t1", {}, at(5))]);
  second.parent([notified("alpha", "completed", at(31)), turnEnded(at(32))]);
  return second.helper("alpha", [answers("t1", "ok", at(20)), tells("m2", "two", at(21)), answers("m2", "ok", at(22)), says("LAST", at(30))]);
}

test("a helper written on after /clear is one helper, with the rows of both copies", () => {
  const { file } = cleared();
  const found = read(none);
  assert.deepEqual(found.map(helper => [helper.agentId, helper.state, helper.text, helper.finalId]), [["alpha", "completed", "LAST", `final-${at(30)}`]]);
  assert.deepEqual(found[0].messages.map(message => message.text), ["one", "two"]);
  assert.equal(found[0].transcript, file, "the way to the newest copy");
  assert.deepEqual(read(none, both().reverse()).map(helper => helper.finalId), [found[0].finalId], "in whatever order the conversations are known");
});

test("a copy may lack its description, or be only a description", () => {
  const { file } = cleared();
  rmSync(file.replace(/jsonl$/, "meta.json"));
  first.helper("beta", [asks("go", at(1)), says("BETA", at(6))]);
  rmSync(second.helper("beta", []).file);
  assert.deepEqual(read(none).map(helper => [helper.agentId, helper.state, helper.text, helper.task]).sort(), [["alpha", "completed", "LAST", "Task of alpha"], ["beta", "completed", "BETA", "Task of beta"]]);
});

test("a workflow that began before /clear and ended after it is done, with its result", () => {
  first.parent([calls("Workflow", "flow", { name: "slow" }, at(1)), answers("flow", "Workflow launched in background. Task ID: w1", at(2)), turnEnded(at(3))]);
  second.parent([turnEnded(at(4))]);
  assert.deepEqual(read(none).map(helper => [helper.agentId, helper.state]), [["workflow-flow", "working"]]);
  second.parent([turnEnded(at(4)), flowDone("flow", "FLOW-END", at(40))]);
  assert.deepEqual(read(none).map(helper => [helper.state, helper.text, helper.transcript]), [["completed", "FLOW-END", second.transcript]]);
});

test("a conversation left with /clear and taken up again with /resume is read in the order of time", () => {
  first.parent([launched("tool-alpha", "alpha", at(1)), notified("alpha", "failed", at(50))]);
  first.helper("alpha", [asks("go", at(1)), calls("Bash", "t1", {}, at(2)), answers("t1", "ok", at(40)), calls("Bash", "t3", {}, at(41))]);
  second.parent([turnEnded(at(12))]);
  second.helper("alpha", [answers("t1", "ok", at(10)), says("BETWEEN", at(11))]);
  assert.deepEqual(read(none).map(helper => [helper.state, helper.lastMs]), [["stopped", at(41)]]);
});

const waits = kind => {
  first.parent([launched("tool-alpha", "alpha", at(1)), turnEnded(at(2))]);
  first.helper("alpha", [asks("go", at(1)), kind === "Workflow" ? calls("Workflow", "b1", { name: "inner" }, at(2)) : calls("Bash", "b1", { command: "sleep 420", run_in_background: true }, at(2)),
    answers("b1", "Command running in background with ID: c1", at(3)), says("ANSWER", at(4))]);
};

test("a command nobody heard the end of holds a helper only while a command of the process runs", () => {
  waits("Bash");
  assert.deepEqual(read(none, first.transcript).map(helper => [helper.state, helper.reason, helper.finalId]), [["completed", "", `final-${at(4)}`]]);
  assert.equal(read(some, first.transcript)[0].state, "waiting");
  assert.equal(read(undefined, first.transcript)[0].state, "waiting", "without a process to ask it is not known to be over");
  waits("Workflow");
  assert.equal(read(none, first.transcript)[0].state, "waiting", "no process shows a workflow");
});

test("before a handoff: busy while a helper works on after /clear, free when all is done", () => {
  const alpha = cleared();
  second.parent([turnEnded(at(12))]);
  second.helper("alpha", [answers("t1", "ok", at(20)), calls("Bash", "t9", {}, at(21))]);
  assert.deepEqual(helpersAtWork(both(), 0, none).working.map(helper => helper.agentId), ["alpha"]);
  alpha.add(answers("t9", "ok", at(60)), says("LAST", at(61)));
  assert.deepEqual(helpersAtWork(both(), 0, none).working, []);
});

test("a host that hosts during the update tells nothing twice, and tells what the old view missed", async () => {
  cleared();
  first.parent([launched("tool-alpha", "alpha", at(1)), calls("Workflow", "flow", { name: "slow" }, at(2)), answers("flow", "Workflow launched in background. Task ID: w1", at(3))]);
  second.parent([notified("alpha", "completed", at(31)), flowDone("flow", "FLOW-END", at(40)), turnEnded(at(41))]);
  let now = at(100), host = { state: "hosting", sessionId: "first", project: "sample", projectDir: "/p", pane: "W1:p1", pid: 7, since: at(6), handoffAt: at(2), helpers: [], reported: { alpha: `final-${at(30)}` }, stopped: {}, passed: ["m1", "m2"] };
  const sent = [];
  const watch = createHelperWatch({ now: () => now, load: () => structuredClone(host), save: next => { host = next; }, helpers: helperReader(both(), none), alive: () => true, turn: () => "ended", commands: none,
    leading() {}, present: async () => {}, async send(report) { sent.push(report.text); return { ok: true }; }, end: async () => true });
  let last;
  for (let i = 0; i < 12 && last !== "stop"; i++) { now += 5000; last = await watch.step(); }
  assert.equal(sent.length, 1, sent.join("\n"));
  assert.match(sent[0], /FLOW-END/);
  assert.equal(last, "stop");
});
