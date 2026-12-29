import "../isolate-bus.mjs";
import { installSystemdStub } from "../lib/systemd-stub.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { spawnRunner } from "../lib/runner-process.mjs";
import { whileRunning, morePolls } from "../lib/drill-waits.mjs";
import { parkOf } from "../lib/seat-file.mjs";

mkdirSync(".agent-bus-out", { recursive: true });
const root = mkdtempSync(resolve(".agent-bus-out/runner-release-"));
const install = join(root, "install"), home = join(root, "home"), fakebin = join(root, "bin");
for (const dir of [install, home, fakebin, join(home, ".agent-bus")]) mkdirSync(dir, { recursive: true });
for (const dir of ["bin", "lib", "hooks"]) cpSync(resolve(dir), join(install, dir), { recursive: true });
mkdirSync(join(install, "engine"), { recursive: true });
cpSync(resolve("engine/services.json"), join(install, "engine/services.json"));
const classifier = readFileSync(join(install, "lib/classify-failure.mjs"), "utf8");
const bump = version => {
  writeFileSync(join(install, "lib/classify-failure.mjs"), classifier.replace(
    'export function substantiveOutput(ownText) {',
    `export function substantiveOutput(ownText) { console.log("fixture classifier ${version}");`));
  writeFileSync(join(install, "package.json"), JSON.stringify({ type: "module", version }));
};
bump("1.0.0");
symlinkSync(process.execPath, join(fakebin, "node"));
installSystemdStub(fakebin);
const turns = join(root, "turns.jsonl"), release = join(root, "release");
writeFileSync(join(fakebin, "dsh"), `#!${process.execPath}
import * as fs from 'node:fs';
const prompt = process.argv.slice(2).join(' ');
fs.appendFileSync(${JSON.stringify(turns)}, JSON.stringify({ prompt, parent: process.ppid }) + '\\n');
if (prompt.includes('INTERRUPTED')) while (!fs.existsSync(${JSON.stringify(join(root, 'resume'))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
if (prompt.includes('MIDTURN')) while (!fs.existsSync(${JSON.stringify(release)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30);
console.log('Implemented the requested fixture change and verified its output successfully. '.repeat(5));
`, { mode: 0o755 });
for (const cmd of ["docker", "git", "sqlite3", "osascript", "herdr"]) writeFileSync(join(fakebin, cmd), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
let queue = [], cursor = 40;
const polls = [], sends = [];
let inboxReads = 0, bumpOnWake = "";
const server = createServer((req, res) => {
  let body = "";
  req.on("data", c => { body += c; });
  req.on("end", () => {
    const url = new URL(req.url, "http://fixture");
    const reply = data => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
    if (url.pathname === "/send") { sends.push(JSON.parse(body)); return reply({ ok: true }); }
    if (url.pathname === "/inbox") { if (url.searchParams.get("peek") !== "1") inboxReads++; return reply({ messages: [], cursor }); }
    if (url.pathname === "/poll") {
      polls.push(Number(url.searchParams.get("since")));
      const messages = queue; queue = [];
      if (messages.length && bumpOnWake) { bump(bumpOnWake); bumpOnWake = ""; }
      return setTimeout(() => reply({ messages, cursor }), 50);
    }
    if (url.pathname === "/lessons") return reply({ lessons: [] });
    if (url.pathname === "/contracts") return reply({ contracts: [] });
    if (url.pathname === "/tasks") return reply({ tasks: [] });
    // #14214: post-turn bookkeeping can outlast the old 300ms classifier assertion.
    if (url.pathname === "/events" && url.searchParams.has("by")
      && rows().some(r => r.prompt.includes("AFTER_RELEASE"))) {
      return setTimeout(() => reply({ events: [] }), 600);
    }
    return reply({ ok: true });
  });
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
let output = "";
let runner;
const startRunner = (releaseState) => {
  const child = spawnRunner([join(install, "bin/crew-runner.mjs"), "dsh", root], {
    cwd: root, stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, PATH: `${fakebin}:/usr/bin:/bin`, RELAY_PROJECT: "release-drill", RELAY_AGENT: "dsh",
      RELAY_URL: `http://127.0.0.1:${server.address().port}`, CREW_KICKOFF: "fixture kickoff",
      TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file", TRANTOR_NO_DESKTOP_NOTIFY: "1",
      TRANTOR_TURN_MAX_MS: "0", CREW_RELEASE_STATE: releaseState ? JSON.stringify(releaseState) : "" },
  });
  child.closed = new Promise(done => child.once("close", done));
  child.stdout.on("data", c => { output += c; });
  child.stderr.on("data", c => { output += c; });
  return child;
};
runner = startRunner();
const waitFor = (predicate, what) => whileRunning(runner, predicate, what, () => output.slice(-12000));
const rows = () => existsSync(turns) ? readFileSync(turns, "utf8").trim().split("\n").map(JSON.parse) : [];
const restarts = () => sends.filter(s => s.text?.startsWith("runner restarted onto"));
const wake = text => { cursor++; queue.push({ id: cursor, from: "orch:release-drill", to: "dsh:release-drill", text, ts: Date.now() }); };
try {
  await waitFor(() => polls.length > 0, "initial runner idle");
  bumpOnWake = "1.1.0";
  wake("HELD_CONTRACT implement fixture");
  await waitFor(() => rows().some(r => r.prompt.includes("HELD_CONTRACT")), "held wake delivered after exec");
  assert.deepEqual(restarts().map(s => s.text), ["runner restarted onto 1.1.0"]);
  assert.equal(rows().filter(r => r.prompt.includes("fixture kickoff")).length, 1);
  assert.equal(inboxReads, 1, "restart must not jump to current inbox tip");
  assert.equal(sends.filter(s => s.text?.includes("ready for a contract")).length, 1, "release restart with owed work must not announce ready");
  assert.match(output, /1 message\(s\) survived from a previous run/);
  await waitFor(() => output.includes("fixture classifier 1.1.0"), "held turn classified by new runner");
  wake("MIDTURN implement fixture");
  await waitFor(() => rows().some(r => r.prompt.includes("MIDTURN")), "turn starts");
  bump("1.2.0");
  const releasedAt = Date.now();   // the turn cannot end before this
  writeFileSync(release, "finish");
  await waitFor(() => restarts().length === 2, "exec after turn ends");
  wake("AFTER_RELEASE implement fixture");
  await waitFor(() => rows().some(r => r.prompt.includes("AFTER_RELEASE")), "new runner handles subsequent wake");
  await waitFor(() => output.includes("fixture classifier 1.2.0"), "subsequent turn classified by new runner");
  assert.deepEqual(restarts().map(s => s.text), ["runner restarted onto 1.1.0", "runner restarted onto 1.2.0"]);
  assert.match(output, /fixture classifier 1\.2\.0/);
  assert.equal(rows().filter(r => r.prompt.includes("HELD_CONTRACT")).length, 1, "held contract delivered exactly once");
  bump("1.1.0");
  await morePolls(runner, () => polls.length, 4);   // the runner looks for a new version between polls
  assert.equal(restarts().length, 2, "downgrade does not restart the runner");
  const boots = readFileSync(join(home, ".agent-bus/logs/dsh-release-drill.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(boots.filter(r => r.boot).length, 3, "exactly two execs");
  assert.ok(boots.filter(r => r.boot)[2].ts >= releasedAt, "mid-turn bump cannot exec");
  assert.ok(boots.filter(r => r.boot).every(r => r.pid === runner.pid), "exec preserves PID");
  assert.equal(boots.filter(r => r.text?.startsWith("runner restarted onto")).length, 2, "seat log records both releases");
  process.kill(runner.pid, 0);
  wake("INTERRUPTED implement fixture");
  await waitFor(() => rows().some(r => r.prompt.includes("INTERRUPTED")), "owed turn starts");
  const stopped = new Promise(r => runner.once("close", r));
  process.kill(-runner.pid, "SIGKILL");
  writeFileSync(join(root, "resume"), "continue");
  await stopped;
  const announcements = sends.length;
  bump("1.3.0");
  wake("DURING_RESTART implement fixture");
  runner = startRunner();
  await waitFor(() => rows().filter(r => r.prompt.includes("INTERRUPTED")).length === 2, "interrupted contract requeued after restart");
  assert.equal(rows().filter(r => r.prompt.includes("fixture kickoff")).length, 1, "owed contract must resume before any idle kickoff");
  assert.ok(!sends.slice(announcements).some(s => s.text?.includes("ready for a contract")), "owed contract must not announce ready");
  assert.ok(sends.slice(announcements).some(s => s.text?.includes("re-queued")), "recovery must be visible on the bus");
  await waitFor(() => rows().some(r => r.prompt.includes("DURING_RESTART")), "work arriving during restart delivered");
  assert.equal(inboxReads, 1, "cold restart of owed work retains saved cursor");
  const beforeOomRestart = new Promise(r => runner.once("close", r));
  process.kill(-runner.pid, "SIGKILL");
  await beforeOomRestart;
  const parkFile = join(home, ".agent-bus/park-dsh-release-drill.json");
  writeFileSync(parkFile, JSON.stringify({ persona: "dsh", project: "release-drill", reason: "out-of-memory", until: Number.MAX_SAFE_INTEGER }));
  const heldCursor = ++cursor;
  writeFileSync(join(home, ".agent-bus/pending-dsh-release-drill.json"), JSON.stringify({
    cursor: heldCursor, wake: [{ id: heldCursor, from: "orch:release-drill", to: "dsh:release-drill", text: "OOM_HELD implement fixture", ts: Date.now() }], bcast: [], seen: [],
  }));
  wake("AFTER_OOM_RESTART implement fixture");
  runner = startRunner({ cursor: heldCursor, retryAt: Number.MAX_SAFE_INTEGER, turn: 5 });
  await waitFor(() => rows().some(r => r.prompt.includes("OOM_HELD")), "release restart must retry the OOM-held message");
  await waitFor(() => rows().some(r => r.prompt.includes("AFTER_OOM_RESTART")), "release restart must accept a new waking direct message");
  assert.equal(parkOf(parkFile), null, "release restart clears the OOM park record");
  console.log("PASS runner release drill: held wake, cursor, stable PID, one exec per version, mid-turn deferral, interrupted contract recovery, saved cursor, bus and seat logs");
} finally {
  try { process.kill(-runner.pid, "SIGKILL"); } catch {}
  await runner.closed;
  server.closeAllConnections();
  await new Promise(r => server.close(r));
  rmSync(root, { recursive: true, force: true });
}
