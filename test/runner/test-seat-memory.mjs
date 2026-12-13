import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import http from "node:http";
import { seatMemoryPlan, runSeatTurnSync, memoryUnits } from "../../lib/seat-memory.mjs";
import { installSystemdStub } from "../lib/systemd-stub.mjs";
import { writeStubHerdr } from "../lib/herdr-stub.mjs";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";

const root = resolve(".");
const plan = { max: "8G", manager: "--system" };
const records = path => existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map(JSON.parse) : [];

test("defaults, provider overrides, invalid limits and non-Linux behavior", () => {
  const config = { seatMemory: { required: true, providers: { "zai-coding-plan": "6G", openai: "10G" } } };
  assert.equal(seatMemoryPlan(config, "opencode", "zai-coding-plan/glm-5.4", "linux").max, "6G");
  assert.equal(seatMemoryPlan(config, "codex", "gpt-6", "linux").max, "10G");
  assert.equal(seatMemoryPlan(config, "claude", "", "linux").max, "8G");
  assert.equal(seatMemoryPlan(config, "codex", "", "darwin"), null);
  for (const value of [0, -1, "infinity", "8G\nOOMPolicy=continue", "", "8.5G"]) {
    assert.throws(() => seatMemoryPlan({ seatMemory: { required: true, default: value } }, "codex", "", "linux"));
  }
});

test("fake systemd preserves cwd, env, output and exit; OOM is evidence-based; refusal never launches", () => {
  const work = mkdtempSync(join(tmpdir(), "memory-scope-"));
  const bin = installSystemdStub(join(work, "bin"));
  const log = join(work, "calls.jsonl");
  const env = drillEnv({ PATH: `${bin}:${process.env.PATH}`, FAKE_SYSTEMD_LOG: log, SEAT_VALUE: "literal $value" });
  const options = { cwd: work, env, encoding: "utf8", timeout: 10000 };
  const marker = join(work, "started");
  const good = runSeatTurnSync('printf "%s\\n%s\\n%s\\n" "$PWD" "$SEAT_VALUE" "$$"', options, plan, marker, "codex:fixture");
  assert.equal(good.status, 0, good.stderr);
  assert.equal(good.stdout, `${work}\nliteral $value\n${good.pid}\n`, "scope mode must exec the shell in place");
  assert.equal(good.memoryFailure, null);
  good.releaseMemoryScope();
  const invocation = records(log)[0];
  for (const arg of ["--scope", "--slice=trantor-seats.slice", "--property=MemoryMax=8G", "--property=MemorySwapMax=0", "--property=OOMPolicy=kill"]) assert.ok(invocation.args.includes(arg));
  assert.ok(!invocation.args.includes("--collect"));
  const killed = runSeatTurnSync("exit 137", options, plan, marker, "codex:fixture");
  assert.equal(killed.status, 137);
  assert.equal(killed.memoryFailure, null, "SIGKILL alone must not claim OOM");
  killed.releaseMemoryScope();
  const oom = runSeatTurnSync("exit 137", { ...options, env: { ...env, FAKE_SYSTEMD_OOM: "1" } }, plan, marker, "codex:fixture");
  assert.equal(oom.memoryFailure.reason, "out-of-memory");
  oom.releaseMemoryScope();
  const denied = runSeatTurnSync("touch should-not-run", { ...options, env: { ...env, FAKE_SYSTEMD_REFUSE: "1" } }, plan, marker, "codex:fixture");
  assert.equal(denied.memoryFailure.reason, "memory-isolation");
  assert.equal(existsSync(join(work, "should-not-run")), false);
  denied.releaseMemoryScope();
  const calls = records(log);
  const units = calls.filter(c => c.kind === "systemd-run").map(c => c.args.find(a => a.startsWith("--unit=")));
  assert.equal(new Set(units).size, 4);
  for (const call of calls.filter(c => c.kind === "systemctl")) assert.match(call.args.at(-1), /^trantor-seat-.*\.scope$/);
});

test("dry installer prints caps without invoking systemd or writing units", () => {
  const work = mkdtempSync(join(tmpdir(), "memory-install-"));
  const config = join(work, "config.json");
  writeFileSync(config, JSON.stringify({ seatMemory: { herdrMax: "3G", totalMax: "20G" } }));
  const log = join(work, "calls.jsonl");
  const r = spawnSync(process.execPath, ["deploy/install-seat-memory.mjs", "--dry-run", "--config", config], {
    cwd: root, encoding: "utf8", env: drillEnv({ FAKE_SYSTEMD_LOG: log }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /MemoryMax=3G/);
  assert.match(r.stdout, /MemoryMax=20G/);
  assert.match(r.stdout, /no files written/);
  assert.equal(existsSync(log), false);
  assert.match(memoryUnits()["herdr.service.d/50-memory.conf"], /MemoryMax=4G/);
  assert.throws(() => memoryUnits({ seatMemory: { herdrMax: "infinity" } }));
  for (const args of [["--apply"], ["--config"], ["--config", "--dry-run"]]) {
    const invalid = spawnSync(process.execPath, ["deploy/install-seat-memory.mjs", ...args], { cwd: root, encoding: "utf8" });
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /usage:/);
  }
});

async function waitFor(predicate, description) {
  const end = Date.now() + 20000;
  while (!predicate()) {
    if (Date.now() > end) assert.fail(description);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

for (const scenario of ["kickoff-oom", "message-oom", "scope-refused"]) {
  test(`real runner parks once and survives ${scenario}`, { skip: process.platform !== "linux" }, async t => {
    const work = mkdtempSync(join(tmpdir(), "memory-runner-"));
    const home = join(work, "home"), bus = join(home, ".agent-bus"), bin = join(work, "bin");
    mkdirSync(bus, { recursive: true });
    installSystemdStub(bin);
    writeStubHerdr(bin);
    writeFileSync(join(bin, "docker"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(bus, "config.json"), JSON.stringify({ machineLabel: "linuxbox", healthHeartbeat: false, seatMemory: { required: true, providers: { openai: "6G" } } }));
    writeFileSync(join(bin, "codex"), '#!/bin/sh\necho "The fixture deliberately ends its single turn for the memory failure test."\nexit 137\n', { mode: 0o755 });
    const sends = [], registrations = [];
    const project = "tt-memory", session = `codex-2:${project}`;
    if (scenario === "message-oom") writeFileSync(join(bus, `pending-codex-2-${project}.json`), JSON.stringify({
      wake: [{ id: 901, from: `host:${project}`, to: session, project, text: "Please complete this fixture task." }], bcast: [],
    }));
    const hub = http.createServer((req, res) => {
      let raw = "";
      req.on("data", data => { raw += data; });
      req.on("end", () => {
        const path = new URL(req.url, "http://localhost").pathname;
        const body = raw ? JSON.parse(raw) : {};
        if (path === "/send") sends.push(body);
        if (path === "/register") registrations.push(body);
        const reply = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true, messages: [], peers: [], lessons: [], id: sends.length })); };
        if (path === "/poll") setTimeout(reply, 100); else reply();
      });
    });
    await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
    const log = join(work, "systemd.jsonl");
    const runner = spawnRunner(["bin/crew-runner.mjs", "codex", work], {
      cwd: root, stdio: "ignore", env: drillEnv({ HOME: home, PATH: `${bin}:${process.env.PATH}`,
        RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_PROJECT: project, RELAY_AGENT: "codex", CREW_PERSONA: "codex-2",
        CREW_KICKOFF: "end the fixture turn", RUNNER_PULSE_MS: "100", FAKE_SYSTEMD_LOG: log,
        FAKE_SYSTEMD_OOM: scenario === "scope-refused" ? "0" : "1", FAKE_SYSTEMD_REFUSE: scenario === "scope-refused" ? "1" : "0",
      }),
    });
    t.after(async () => { await killRunner(runner); await new Promise(resolve => hub.close(resolve)); });
    await waitFor(() => sends.some(m => /PARKED/.test(m.text)), "runner did not report its memory park");
    const reason = scenario === "scope-refused" ? "memory-isolation" : "out-of-memory";
    assert.match(sends.find(m => /PARKED/.test(m.text)).text, new RegExp(reason));
    assert.match(sends.find(m => /PARKED/.test(m.text)).text, /trantor up --machine linuxbox --as codex-2 codex/);
    await waitFor(() => registrations.some(r => r.phase === "parked"), "runner did not publish parked presence");
    const park = JSON.parse(readFileSync(join(bus, `park-codex-2-${project}.json`), "utf8"));
    assert.equal(park.reason, reason);
    assert.equal(park.bounded, false);
    assert.equal(runner.exitCode, null, "runner must survive its child");
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(records(log).filter(r => r.kind === "systemd-run").length, 1, "memory failure must not auto-retry");
    assert.equal(sends.filter(m => m.to === "all" && /PARKED/.test(m.text)).length, 1);
    if (scenario === "message-oom") {
      const pending = JSON.parse(readFileSync(join(bus, `pending-codex-2-${project}.json`), "utf8"));
      assert.equal(pending.wake[0].id, 901, "the failed wake stays owed");
    }
    const rows = records(join(bus, "logs", `codex-2-${project}.jsonl`)).filter(r => r.trigger);
    assert.equal(rows[0].outcome, reason);
    assert.match(rows[0].verdict, new RegExp(reason));
    assert.equal(rows[0].memoryScope.max, "6G");
  });
}
