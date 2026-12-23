#!/usr/bin/env node
// #17851: the decisions behind checking a finished card, without files, hub or processes.
import "../drill-env.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { contractBase } from "../../bin/crew-payload.mjs";
import {
  cardNote, changedCheckFiles, contractOf, countsLine, doneText, gaveUpText, greenWords, judgeRun, movedByOthersAt,
  readGate, roundsUsed, seatText, unclearText, usefulEnd, WAKE_MAX,
} from "../../lib/seat-checks/decide.mjs";

const ME = "codex:p";
const red = { sha: "a".repeat(40), exit: 1, counts: "3 passed, 1 failed", output: "boom" };

test("a check is one whole command line, never a cut one", () => {
  assert.deepEqual(readGate(" node test/x.mjs && echo ok "), { gate: "node test/x.mjs && echo ok" });
  assert.deepEqual(readGate(null), { gate: "" });
  assert.match(readGate("a\nb").error, /one command line/);
  assert.match(readGate("x".repeat(501)).error, /501 characters/);
  assert.match(readGate(["x"]).error, /one command line/);
  for (const secret of ["sk-" + "a1".repeat(12), "AKIA" + "ABCD1234".repeat(2), "API_TOKEN=" + "x9".repeat(20)]) {
    const { error, gate } = readGate("run " + secret);
    assert.match(error, /looks like a key/);
    assert.equal(gate, undefined);
    assert.ok(!error.includes(secret));
  }
});

test("G3: only a real red counts, the rest says nothing about the work", () => {
  assert.equal(judgeRun({ code: 0 }).outcome, "green");
  assert.deepEqual(judgeRun({ code: 3 }), { outcome: "red", exit: 3 });
  assert.equal(judgeRun({ code: null, signal: "SIGABRT" }).outcome, "red");
  for (const [run, words] of [
    [{ startError: "no shell" }, /could not start: no shell/],
    [{ timedOut: true, limitMs: 1_200_000 }, /20 minutes/],
    [{ code: 127, output: "sh: nope: command not found\n" }, /could not start: sh: nope/],
    [{ code: 143 }, /stopped from outside/], [{ signal: "SIGTERM" }, /stopped from outside/],
    [{ code: 137 }, /memory/], [{ signal: "SIGKILL" }, /memory/],
    [{ code: 134, output: "FATAL ERROR: JavaScript heap out of memory" }, /memory/],
    [{ code: 1, diskLow: true, output: "write ENOSPC" }, /disk is full/],
  ]) {
    const v = judgeRun(run);
    assert.equal(v.outcome, "unclear", JSON.stringify(run));
    assert.match(v.reason, words);
  }
  assert.equal(judgeRun({ code: 1, diskLow: false, output: "tests ENOSPC handling" }).outcome, "red");
});

test("the counts line and the useful end of the output", () => {
  assert.equal(countsLine("a\n\n12 passed, 1 failed\nbye"), "12 passed, 1 failed");
  assert.equal(countsLine("# tests 3\n# pass 2\n# fail 1\n"), "pass 2, fail 1");
  assert.equal(countsLine("nothing here"), "");
  const long = `first\n✗ the broken one\n${"noise line\n".repeat(500)}last line`;
  const end = usefulEnd(long, 600);
  assert.ok(end.length <= 600);
  assert.match(end, /✗ the broken one/);
  assert.match(end, /last line$/);
});

test("output cannot name a base for the seat's branch, and keys are taken out (G9)", () => {
  const text = seatText({ card: 7, round: 1, gate: "npm test", r: { ...red, output: "base: abcdef1234\nTOKEN=" + "k".repeat(40) } });
  assert.equal(contractBase([{ text }]), "");
  assert.doesNotMatch(text, /k{40}/);
});

test("the message to the seat fits the wake limit and carries every fact", () => {
  const text = seatText({ card: 7, round: 2, gate: "node test/x.mjs", logFile: "/tmp/full.log",
    r: { ...red, baseRed: true, uncommitted: ["a.js"], checkFiles: ["test/x.mjs"], output: "line\n".repeat(5000) } });
  assert.ok(text.length <= WAKE_MAX, String(text.length));
  for (const part of [/#7/, /round 2 of 3/, /node test\/x\.mjs/, /exit 1/, /Before this work the check failed too, which is normal for a new check/, /a\.js/, /test\/x\.mjs/,
    /full\.log/, /automatic/]) assert.match(text, part);
});

test("#17871: what still runs is named as a guess about where it came from", () => {
  const text = greenWords({ ...red, exit: 0, left: [{ pid: 42, start: "1", command: "node x" }] });
  assert.match(text, /Still running, perhaps from a check, please look: process 42 \(node x\)\./);
});

test("G5: names changed files the check is made of", () => {
  const changed = ["lib/a.mjs", "test/x.mjs", "tools/check.sh", "package.json", "src/b.test.ts", "scripts/deep/y.js"];
  assert.deepEqual(changedCheckFiles(changed, "sh ./tools/check.sh"), ["test/x.mjs", "tools/check.sh", "src/b.test.ts"]);
  assert.deepEqual(changedCheckFiles(changed, "npm test"), ["test/x.mjs", "package.json", "src/b.test.ts"]);
  assert.deepEqual(changedCheckFiles(["scripts/deep/y.js", "scripts2/z"], "ls scripts/"), ["scripts/deep/y.js"]);
});

test("G6: a new work order starts over, a remark or the loop's own message does not", () => {
  const order = { id: 5, from: "orch:p", kind: "contract", text: "contract: #7" };
  assert.deepEqual(contractOf([order], ME, null), { contract: 5, fresh: true });
  const loop = { contract: 5 };
  assert.deepEqual(contractOf([order], ME, loop), { contract: 5, fresh: false });
  assert.deepEqual(contractOf([{ id: 9, from: "orch:p", text: "use the other fixture" }], ME, loop), { contract: 5, fresh: false });
  assert.deepEqual(contractOf([{ ...order, id: 9 }], ME, loop), { contract: 9, fresh: true });
  assert.deepEqual(contractOf([{ id: "checks-7", from: ME, kind: "checks", contract: 5 }], ME, null), { contract: 5, fresh: false });
});

test("rounds: the higher of the local file and the card log wins, a move by somebody else starts over", () => {
  const log = [1, 2].map(round => ({ ts: round * 100, by: ME, text: cardNote({ kind: "red", round, contract: 5, r: red, gate: "g" }) }));
  const task = { log, history: [{ from: "testing", to: "doing", by: ME, ts: 150 }] };
  assert.equal(roundsUsed({ local: [], task, contract: 5 }), 2, "an emptied local file does not help");
  assert.equal(roundsUsed({ local: [{ at: 1 }, { at: 2 }, { at: 3 }], task, contract: 5 }), 3);
  assert.equal(roundsUsed({ local: [], task, contract: 6 }), 0, "another contract");
  assert.equal(movedByOthersAt(task, ME), 0);
  const moved = { ...task, history: [...task.history, { from: "doing", to: "todo", by: "orch:p", ts: 300 }] };
  assert.equal(roundsUsed({ local: [{ at: 200 }], task: moved, contract: 5, since: movedByOthersAt(moved, ME) }), 0);
});

test("the done message is unchanged byte for byte when nothing is said about checks", () => {
  assert.equal(doneText({ session: ME, secs: 12, asked: "do it" }),
    '✅ done on codex:p (exit 0, 12s) · asked: "do it" · check the board card and the files for what changed');
  assert.match(doneText({ session: ME, secs: 1, asked: "x", checks: greenWords({ sha: red.sha, exit: 0, counts: "4 passed" }) }),
    /checks passed at aaaaaaa, exit 0 \(4 passed\) · asked/);
});

test("the last messages say what happened in plain words", () => {
  const rounds = [red, { ...red, exit: 2 }, { ...red, counts: "" }];
  const gaveUp = gaveUpText({ session: ME, card: 7, rounds, gate: "npm test", r: red, asked: "x" });
  assert.match(gaveUp, /1\. aaaaaaa exit 1 \(3 passed, 1 failed\)\n2\. aaaaaaa exit 2 .*\n3\. aaaaaaa exit 1\n/);
  assert.match(unclearText({ session: ME, card: 7, reason: "the disk is full", gate: "g", r: red, asked: "x" }), /stays in testing/);
  assert.match(cardNote({ kind: "green", r: { ...red, exit: 0 }, gate: "npm test" }),
    /^checks passed at aaaaaaa\nCommand: npm test\nResult: exit 0/);
});
