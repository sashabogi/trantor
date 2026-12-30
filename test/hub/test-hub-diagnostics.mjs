#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHubDiagnostics, measureSync } from "../../lib/hub-diagnostics.mjs";

const lines = [];
let lagClock = 0;
const histogram = {
  max: 0,
  enable() {},
  disable() {},
  reset() { this.max = 0; },
};
const diagnostics = createHubDiagnostics({
  histogram,
  now: () => lagClock,
  logIntervalMs: 0,
  log: line => lines.push(line),
});
diagnostics.start();
try {
  lagClock = 300;
  histogram.max = 300e6;
  diagnostics.checkLag();
  assert.equal(lines.length, 0, `sub-threshold block logged: ${lines.join("\n")}`);

  const req = { method: "POST", url: "/task/update?secret=not-logged" };
  diagnostics.beginRequest(req);
  diagnostics.recordStep("snapshot.serialize", 1234);
  lagClock = 1000;
  histogram.max = 700e6;
  diagnostics.endRequest(req);
  diagnostics.checkLag();
  diagnostics.checkLag();
  assert.equal(lines.length, 1, `700ms block should log exactly once: ${lines.join("\n")}`);
  assert.match(lines[0], /event-loop stall 700ms \(>500ms\)/);
  assert.match(lines[0], /inFlight=POST \/task\/update \(700ms\)/);
  assert.doesNotMatch(lines[0], /secret=not-logged/);
  assert.match(lines[0], /lastStep=snapshot\.serialize bytes=1234 age=700ms/);
} finally {
  diagnostics.stop();
}

const slowLines = [];
let clock = 0;
const requests = createHubDiagnostics({
  now: () => clock,
  logIntervalMs: 5000,
  log: line => slowLines.push(line),
});
const quick = { method: "GET", url: "/health", headers: {} };
requests.beginRequest(quick);
clock = 1000;
requests.endRequest(quick, { statusCode: 200 });
assert.equal(slowLines.length, 0, "a request at the threshold must stay quiet");

const slow = { method: "POST", url: "/task/update?private=query", headers: {}, _bodyBytes: 73 };
clock = 2000;
requests.beginRequest(slow);
clock = 3001;
requests.endRequest(slow, { statusCode: 201 });
assert.equal(slowLines.length, 1);
assert.match(slowLines[0], /slow request POST \/task\/update 1001ms \(>1000ms\) body=73B status=201/);
assert.doesNotMatch(slowLines[0], /private=query/);

clock = 4000;
requests.beginRequest(slow);
clock = 5002;
requests.endRequest(slow, { statusCode: 201 });
assert.equal(slowLines.length, 1, "slow-request logs must be rate-limited");

// Long-poll and SSE run for minutes by design: no slow line, and they don't eat the rate limit.
const longLines = [];
let lclock = 0;
const longPoll = createHubDiagnostics({ now: () => lclock, logIntervalMs: 5000, log: line => longLines.push(line) });
const poll = { method: "GET", url: "/poll?since=5", headers: {} };
longPoll.beginRequest(poll);
lclock = 280_000;
longPoll.endRequest(poll, { statusCode: 200 });
assert.equal(longLines.length, 0, "a long-poll must never log as a slow request");
const realSlow = { method: "GET", url: "/tasks", headers: {} };
longPoll.beginRequest(realSlow);
lclock = 281_400;
longPoll.endRequest(realSlow, { statusCode: 200 });
assert.equal(longLines.length, 1, "a real slow request right after a long-poll still logs");
assert.match(longLines[0], /slow request GET \/tasks 1400ms/);

console.log("hub diagnostics: sub-500ms quiet; 700ms stall logged once with route and serialize size; slow routes thresholded and rate-limited");

const phaseLines = [];
const phaseHistogram = { ...histogram };
const phases = createHubDiagnostics({ histogram: phaseHistogram, logIntervalMs: 0, log: line => phaseLines.push(line) });
phases.recordDuration('dispatcher.board.project', 650, 382595);
phases.recordStep('response.serialize', 14);
phaseHistogram.max = 700e6;
phases.checkLag();
assert.match(phaseLines[0], /lastStep=response.serialize bytes=14/);
assert.match(phaseLines[0], /slowestSync=dispatcher.board.project 650ms bytes=382595/);
phaseHistogram.max = 700e6;
phases.checkLag();
assert.match(phaseLines[1], /slowestSync=none/);
const measured = [];
const recorder = { recordStep() {}, recordDuration: (...args) => measured.push(args) };
assert.equal(measureSync(recorder, 'result', () => 42), 42);
assert.throws(() => measureSync(recorder, 'failure', () => { throw new Error('test'); }), /test/);
assert.deepEqual(measured.map(row => row[0]), ['result', 'failure']);
assert.ok(measured.every(row => row[1] >= 0));

// An observer delivery may still be queued when the stall sample runs.
let gcCallback;
let gcQueue = [];
let disconnected = 0;
const gcLines = [];
const gcHistogram = { ...histogram };
const gcDiagnostics = createHubDiagnostics({ histogram: gcHistogram, logIntervalMs: 0,
  log: line => gcLines.push(line), observerFactory: callback => {
    gcCallback = callback;
    return { observe(options) { assert.deepEqual(options, { entryTypes: ['gc'] }); },
      takeRecords() { const entries = gcQueue; gcQueue = []; return entries; },
      disconnect() { disconnected++; } };
  } });
gcDiagnostics.start();
try {
  gcQueue.push({ detail: { kind: 4 }, duration: 650 });
  gcDiagnostics.recordDuration('response.serialize', 0.01, 14);
  gcHistogram.max = 700e6;
  gcDiagnostics.checkLag();
  assert.match(gcLines[0], /slowestSync=gc.major 650ms/);
  gcCallback({ getEntries: () => [{ detail: { kind: 1 }, duration: 25 }] });
  gcDiagnostics.recordDuration('snapshot.prepare', 600);
  gcHistogram.max = 700e6;
  gcDiagnostics.checkLag();
  assert.match(gcLines[1], /slowestSync=snapshot.prepare 600ms/);
  gcHistogram.max = 700e6;
  gcDiagnostics.checkLag();
  assert.match(gcLines[2], /slowestSync=none/, 'old GC cannot explain a new stall');
} finally { gcDiagnostics.stop(); }
assert.equal(disconnected, 1);
console.log('GC attribution: queued major, delivered minor, larger synchronous work, reset and disconnect pass');

const counterLines = [];
let counterTime = 0;
const counted = createHubDiagnostics({ now: () => counterTime, logIntervalMs: 1000, log: line => counterLines.push(line) });
assert.equal(counted.increment('dispatcher.board.discarded'), 1);
counted.increment('dispatcher.board.discarded');
assert.equal(counterLines.length, 1, 'counter output is rate-limited');
assert.equal(counted.counters()['dispatcher.board.discarded'], 2, 'suppressed logs still count');
counterTime = 1000;
counted.increment('dispatcher.board.discarded');
assert.match(counterLines[1], /dispatcher.board.discarded total=3/);
counted.increment('dispatcher.board.lockedFallback');
assert.deepEqual(counted.counters(), { 'dispatcher.board.discarded': 3, 'dispatcher.board.lockedFallback': 1 });
