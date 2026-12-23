// #17858: a runner whose window closed must end, not print its own print failure forever.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { goneText } from "../../lib/runner-output.mjs";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const project = "tt-window", session = `codex:${project}`;

function processorSeconds(pid) {
  try {
    const [seconds, minutes = 0, hours = 0] = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" })
      .trim().split(/[:-]/).reverse().map(Number);
    return seconds + minutes * 60 + hours * 3600;
  } catch { return 0; }
}

async function mockHub(t) {
  const hub = { queue: [], polls: 0, sends: [] };
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      const path = new URL(req.url, "http://fixture").pathname;
      const reply = data => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
      if (path === "/send") { hub.sends.push(JSON.parse(body)); return reply({ ok: true }); }
      if (path === "/inbox") return reply({ messages: [], cursor: 0 });
      if (path === "/lessons") return reply({ lessons: [] });
      if (path !== "/poll") return reply({ ok: true });
      hub.polls++;
      const messages = hub.queue.splice(0);
      setTimeout(() => reply({ messages, cursor: messages.at(-1)?.id || 0 }), 50);
    });
  });
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  hub.url = `http://127.0.0.1:${server.address().port}`;
  return hub;
}

function temporaryHome(t) {
  const home = mkdtempSync(join(tmpdir(), "tt-window-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".agent-bus"));
  return home;
}

test("a runner ends by itself after its window closes, and says so on the bus and in its log", async t => {
  const hub = await mockHub(t), home = temporaryHome(t);
  const bin = join(home, "bin"), dir = join(home, "work");
  mkdirSync(bin); mkdirSync(dir);
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(bin, "codex"), "#!/bin/sh\necho 'The change is made and checked.'\n", { mode: 0o755 });
  const runner = spawnRunner([resolve("bin/crew-runner.mjs"), "codex", dir], {
    cwd: dir, stdio: ["ignore", "pipe", "pipe"],
    env: drillEnv({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, RELAY_URL: hub.url, RELAY_AGENT: "codex", RELAY_PROJECT: project,
      CREW_KICKOFF: "", TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file", TRANTOR_NO_DESKTOP_NOTIFY: "1" }),
  });
  t.after(() => killRunner(runner));
  runner.stdout.resume(); runner.stderr.resume();
  await eventually(() => hub.polls > 0, "the runner to listen");

  runner.stdout.destroy(); runner.stderr.destroy();
  hub.queue.push({ id: 1, ts: Date.now(), from: `orch:${project}`, to: session, text: "Take card #7001 and build it." });
  const spun = await eventually(() => {
    if (runner.exitCode !== null || runner.signalCode !== null) return "ended";
    return processorSeconds(runner.pid) > 20 ? "still running, busy printing" : "";
  }, "the runner to end");
  assert.equal(spun, "ended");
  assert.equal(runner.exitCode, 0);
  const said = hub.sends.filter(message => /stopped because its window closed/.test(message.text));
  assert.equal(said.length, 1);
  assert.match(readFileSync(join(home, ".agent-bus/logs", `codex-${project}.jsonl`), "utf8"), /its window closed/);
});

test("the notice counts what the next start picks up", () => {
  const text = owed => goneText({ session, owed, revive: "trantor up codex" });
  assert.doesNotMatch(text(0), /kept/);
  assert.match(text(1), /1 message is kept/);
  assert.match(text(3), /3 messages are kept/);
});

test("a turn watchdog ends soon after its runner was killed, not at the end of its window", async t => {
  const home = temporaryHome(t), stamp = join(home, "stamp.json");
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => owner.kill("SIGKILL"));
  writeFileSync(stamp, JSON.stringify({ turn: 1, startedAt: Date.now(), runner: `${owner.pid}.1` }));
  const watchdog = spawn(process.execPath, [resolve("bin/turn-watchdog.mjs"), stamp, join(home, "err.txt"), "3600000", session, project,
    "http://127.0.0.1:1", "", home], { stdio: "ignore", env: drillEnv({ HOME: home }) });
  t.after(() => watchdog.kill("SIGKILL"));
  owner.kill("SIGKILL");
  assert.equal(await ended(watchdog), 0);
});
