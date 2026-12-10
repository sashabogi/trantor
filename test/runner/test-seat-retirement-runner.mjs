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
let gate = true;
const hub = http.createServer((req, res) => {
  let body = "";
  req.on("data", chunk => { body += chunk; });
  req.on("end", () => {
    const url = new URL(req.url, "http://fixture");
    const path = url.pathname;
    calls.push({ path, body: body ? JSON.parse(body) : {} });
    const reply = payload => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(payload)); };
    if (path === "/lessons") return reply({ lessons: [] });
    if (path === "/inbox") return reply({ messages: [], cursor: 0 });
    if (path === "/tasks") return reply({ tasks: [] });
    if (path === "/card") return reply({ task: { id: 15514, status: gate ? "testing" : "done", assignee: "owner:fixture" } });
    if (path === "/poll") return setTimeout(() => reply({ messages: [], cursor: 0 }), 50);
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
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let checks = 0;
try {
  const deadline = Date.now() + 15000;
  while (calls.filter(call => call.path === "/card").length < 2 && child.exitCode === null && Date.now() < deadline) await sleep(50);
  assert.ok(calls.filter(call => call.path === "/card").length >= 2, logs);
  assert.equal(calls.some(call => call.path === "/unregister"), false);
  checks++;
  gate = false;
  const result = await Promise.race([exited, sleep(10000).then(() => ({ timeout: true }))]);
  assert.equal(result.code, 0, logs);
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
console.log(`${checks} passed, 0 failed — real runner, isolated hub, testing gate then retirement`);
