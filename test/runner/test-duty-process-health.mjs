import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { dutyTurns } from "../../lib/canary/probes.mjs";

const busDir = "/Users/test user/.agent-bus";
function context({ commands = "", legacy = "", alive = [42], age = 1000, offline = false } = {}) {
  return { busDir, now: Date.now(), hub: "http://fixture", exec: () => commands,
    readText: path => path.endsWith("duty.pid") ? legacy : JSON.stringify({ turn: 1, ts: Date.now() - age }),
    listDir: () => ["claude-trantor-duty.jsonl"], pidAlive: pid => alive.includes(pid),
    fetchJson: async () => ({ duty: { online: !offline } }) };
}
const runner = `42 /usr/local/bin/node /repo/bin/crew-runner.mjs claude ${busDir}/trantor-duty`;

test("canary recognizes a crew-started duty runner without duty.pid", async () => {
  const result = await dutyTurns(context({ commands: runner }));
  assert.equal(result.status, "pass", result.detail);
  assert.match(result.detail, /pid 42/);
});

test("runner discovery ignores other seats, guardians, lookalike paths and dead processes", async () => {
  for (const commands of [runner + "-other", runner.replace("trantor-duty", "trantor"),
    runner.replace("crew-runner.mjs claude", "resource-guardian.mjs --duty"),
    `43 /bin/sh -c echo '${runner}'`, runner.replace("42 ", "43 ")]) {
    assert.equal((await dutyTurns(context({ commands }))).status, "fail", commands);
  }
});

test("legacy duty.pid remains a fallback; stale legacy pid cannot hide a live runner", async () => {
  assert.equal((await dutyTurns(context({ legacy: "42" }))).status, "pass");
  assert.equal((await dutyTurns(context({ commands: runner, legacy: "43" }))).status, "pass");
  for (const legacy of ["", "43", "garbage", "-1", "1.5"]) {
    assert.equal((await dutyTurns(context({ legacy }))).status, "fail");
  }
  const ctx = context({ legacy: "42" });
  ctx.exec = () => { throw new Error("ps unavailable"); };
  assert.equal((await dutyTurns(ctx)).status, "pass");
});

test("live runner still needs a recent turn and online hub status", async () => {
  assert.equal((await dutyTurns(context({ commands: runner, age: 25 * 3600e3 }))).status, "fail");
  assert.equal((await dutyTurns(context({ commands: runner, offline: true }))).status, "fail");
});

test("doctor and canary see the same live crew runner without a legacy pid file", async () => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const home = resolve(mkdtempSync(".agent-bus-out/duty-health-"));
  const bus = join(home, ".agent-bus");
  const logs = join(bus, "logs");
  const fakeScript = join(home, "crew-runner.mjs");
  mkdirSync(logs, { recursive: true });
  writeFileSync(fakeScript, 'process.send("ready"); setInterval(() => {}, 1000);');
  writeFileSync(join(logs, "claude-trantor-duty.jsonl"), JSON.stringify({ ts: Date.now(), turn: 1 }));
  writeFileSync(join(bus, "config.json"), JSON.stringify({ url: "http://127.0.0.1:1" }));
  const stub = join(home, "herdr");
  writeFileSync(stub, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const child = spawn(process.execPath, [fakeScript, "claude", join(bus, "trantor-duty")], { stdio: ["ignore", "ignore", "ignore", "ipc"] });
  try {
    await once(child, "message");
    const ctx = { ...context(), busDir: bus,
      exec: (cmd, args) => spawnSync(cmd, args, { encoding: "utf8" }).stdout,
      readText: path => { try { return readFileSync(path, "utf8"); } catch { return ""; } },
      listDir: path => readdirSync(path), pidAlive: pid => pid === child.pid };
    assert.equal((await dutyTurns(ctx)).status, "pass");
    const doctor = spawnSync(process.execPath, [resolve("bin/doctor.mjs"), "--json"], {
      env: { HOME: home, PATH: `${home}:/usr/bin:/bin`, TRANTOR_HERDR_BIN: stub,
        RELAY_URL: "http://127.0.0.1:1", AGENT_BUS_DIR: bus, TRANTOR_NO_UPDATE_CHECK: "1" },
      encoding: "utf8", timeout: 30000, maxBuffer: 8 * 1024 * 1024,
    });
    assert.ifError(doctor.error);
    const report = JSON.parse(doctor.stdout);
    assert.ok(report.ok.some(row => /duty seat: turned/.test(row.message)), JSON.stringify(report.issues));
  } finally {
    const exited = once(child, "exit");
    child.kill();
    await exited;
    rmSync(home, { recursive: true, force: true });
  }
});
