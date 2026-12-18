import http from "node:http";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { drillEnv, reapOnExit } from "../drill-env.mjs";

const output = join(process.cwd(), ".agent-bus-out");
mkdirSync(output, { recursive: true });
const root = mkdtempSync(join(output, "retirement-runner-"));
const bus = join(root, ".agent-bus");
mkdirSync(bus);
const calls = [];
const session = "codex-retirement:fixture";
let cardReads = 0;
let peeks = 0;
const turnFile = join(bus, "turnstate-codex-retirement-fixture.json");
const hub = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const url = new URL(req.url, "http://fixture");
    const path = url.pathname;
    calls.push({ path, body: body ? JSON.parse(body) : {} });
    const reply = payload => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (path === "/lessons") return reply({ lessons: [] });
    if (path === "/inbox") {
      if (!url.searchParams.has("retirement")) return reply({ messages: [], cursor: 0 });
      peeks++;
      if (peeks === 1) writeFileSync(turnFile, JSON.stringify({ phase: "working", lastBytesAt: 1 }));
      if (peeks === 2) return reply({ messages: [], cursor: 0 });
      return reply({ messages: [], cursor: 0, openContract: peeks === 3 });
    }
    if (path === "/tasks") return reply({ tasks: [] });
    if (path === "/card") {
      const status = ++cardReads <= 2 ? "doing" : "testing";
      return reply({ task: { id: 15514, status, assignee: session, updated: Date.now() } });
    }
    if (path === "/poll") {
      if (peeks === 1) writeFileSync(turnFile, JSON.stringify({ phase: "idle" }));
      return setTimeout(() => reply({ messages: [], cursor: 0 }), 50);
    }
    return reply({ ok: true });
  });
});
await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
writeFileSync(join(bus, "config.json"), JSON.stringify({ healthHeartbeat: false }));
writeFileSync(join(bus, "crew-windows.txt"), "fixture\therdr\tcodex-retirement\tfake-pane\n");
const fakeBin = join(root, "bin");
mkdirSync(fakeBin);
for (const binary of ["herdr", "cmux", "codex", "docker"]) writeFileSync(join(fakeBin, binary), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
let logs = "";
const child = reapOnExit(spawn(process.execPath, ["bin/crew-runner.mjs", "codex-retirement", root], {
  env: drillEnv({ HOME: root, AGENT_BUS_DIR: bus, PATH: `${fakeBin}:${process.env.PATH}`,
    RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: "fixture", CREW_AGENT: "codex", CREW_PERSONA: "codex-retirement",
    TRANTOR_NO_DESKTOP_NOTIFY: "1", CREW_RELEASE_STATE: JSON.stringify({ cursor: 0, lastTurnAt: Date.now() - 7200001, sessionCard: 15514 }) }),
  stdio: ["ignore", "pipe", "pipe"],
}));
child.stdout.on("data", data => { logs += data; });
child.stderr.on("data", data => { logs += data; });
const exited = new Promise(resolve => child.once("exit", (code, signal) => resolve({ code, signal })));
let checks = 0;
try {
  let timer;
  const timeout = new Promise(resolve => { timer = setTimeout(() => resolve({ timeout: true }), 15000); });
  const result = await Promise.race([exited, timeout]).finally(() => clearTimeout(timer));
  assert.equal(result.code, 0, logs);
  assert.ok(calls.some(call => call.path === "/send" && /runner restarted onto/.test(call.body.text)), logs);
  checks++;
  assert.equal(cardReads, 6, "doing holds twice, then working, unknown ledger, open contract, idle");
  assert.equal(calls.find(call => call.path === "/unregister").body.retiring, true);
  const notes = calls.filter(call => call.path === "/task/update");
  assert.equal(notes.length, 1);
  assert.equal(notes[0].body.id, 15514);
  assert.equal(notes[0].body.status, undefined);
  assert.match(notes[0].body.note, /resume with trantor up codex-retirement/);
  checks++;
  const notices = calls.filter(call => call.path === "/send" && /retiring/.test(call.body.text));
  assert.equal(notices.length, 1);
  assert.match(notices[0].body.text, /idle for 2h/);
  assert.ok(calls.findIndex(call => call.path === "/unregister") > calls.indexOf(notices[0]));
  checks++;
  assert.equal(readFileSync(join(bus, "crew-windows.txt"), "utf8"), "");
  assert.equal(JSON.parse(readFileSync(join(bus, "retired-codex-retirement-fixture.json"))).phase, "retired");
  checks++;
} finally {
  if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await exited; }
  hub.closeAllConnections();
  await new Promise(resolve => hub.close(resolve));
  rmSync(root, { recursive: true, force: true });
}
console.log(`${checks} passed, 0 failed — real runner, working and open contracts hold retirement`);
