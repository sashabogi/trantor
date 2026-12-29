#!/usr/bin/env node
// Each driver reads the same recorded turn the runner is pinned on in test-seat-launch-pins.mjs, and
// says the same resume arguments, model flag and session rule as the runner's own command table.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { sumDshLog } from "../../lib/seat-drivers/dsh.mjs";
import { AGY_SEAT_COMMANDS } from "../../lib/agy-cli.mjs";
import { seatDriver } from "../../lib/seat-drivers/index.mjs";
import { CODEX_SID, KIMI_SID, OPENCODE_SID, recordTurn } from "../lib/seat-recordings.mjs";
import { RUNNER_SOURCE } from "./runner-globals.mjs";

const start = RUNNER_SOURCE.indexOf("const CLI = {");
const TABLE = runInNewContext(`${RUNNER_SOURCE.slice(start, RUNNER_SOURCE.indexOf("const NATIVE =", start))}\nCLI`, { join, homedir, AGY_SEAT_COMMANDS });
const PROGRAMS = ["claude", "codex", "kimi", "opencode", "dsh", "gemini"];

const READS = {
  claude: { sid: "picked-by-the-runner", model: "claude-sonnet-4-5",
    usage: { input: 46, output: 1763, cacheRead: 212183, cacheWrite: 32220 },
    step: { input: 12, output: 9, cacheRead: 1000, cacheWrite: 100 } },
  codex: { sid: CODEX_SID, model: "gpt-6-astra", usage: { input: 30000, output: 95, cacheRead: 250000, cacheWrite: 0 },
    step: { input: 10000, output: 5, cacheRead: 40000, cacheWrite: 0 } },
  kimi: { sid: KIMI_SID, model: "kimi-code/k3", usage: { input: 600, output: 60, cacheRead: 6000, cacheWrite: 0 },
    step: { input: 300, output: 30, cacheRead: 3000, cacheWrite: 0 } },
  opencode: { sid: OPENCODE_SID, model: null, usage: { input: 11, output: 22, cacheRead: 303, cacheWrite: 4 }, step: null },
  dsh: { sid: "", model: null, usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 4 }, step: null },
};

function seat(t) {
  const root = mkdtempSync(join(tmpdir(), "tt-drivers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), cwd = join(root, "seat");
  for (const dir of [home, cwd]) mkdirSync(dir, { recursive: true });
  return { home, cwd, env: {} };
}

for (const [program, want] of Object.entries(READS)) test(`${program}: reads session, usage, last step and model from a recorded turn`, t => {
  const at = Date.now(), driver = seatDriver(program);
  const place = { ...seat(t), sid: driver.capabilities.picksSessionId ? want.sid : "" };
  const output = recordTurn(program, { ...place, at });
  const turn = { ...place, since: at - 10, until: at + 10, output };
  assert.equal(driver.sessionId(turn), want.sid);
  turn.sid = want.sid;
  assert.deepEqual(driver.usage(turn), want.usage);
  assert.deepEqual(driver.stepUsage(turn), want.step);
  assert.equal(driver.capabilities.stepUsage, want.step !== null);
  assert.equal(driver.model(turn), want.model);
});

for (const program of PROGRAMS) test(`${program}: a turn with no record is unknown, never zero`, t => {
  const turn = { ...seat(t), sid: "", since: 1, until: 2, output: "" }, driver = seatDriver(program);
  assert.equal(driver.usage(turn), null);
  assert.equal(driver.stepUsage(turn), null);
  assert.equal(driver.model(turn), null);
  assert.equal(driver.sessionId(turn), "");
});

for (const program of PROGRAMS) test(`${program}: resume arguments and capabilities match the runner's command table`, () => {
  const driver = seatDriver(program), row = TABLE[program], can = driver.capabilities;
  const says = (template, args) => assert.ok(template.replaceAll("{SID}", "s1").includes(` ${args.join(" ")}`), `${template} carries ${args.join(" ")}`);
  assert.equal(driver.name, program);
  assert.equal(can.modelFlag, row.mflag.trim());
  assert.equal(can.picksSessionId, !!row.firstById);
  assert.equal(can.resume, row.next !== row.first);
  if (can.resume) says(row.next, driver.resumeArgs("s1"));
  else assert.deepEqual(driver.resumeArgs("s1"), []);
  if (row.nextById) says(row.nextById, driver.resumeArgs("s1", { restored: true }));
});

test("kimi and opencode start fresh without a session id", () => {
  assert.deepEqual(seatDriver("kimi").resumeArgs(""), []);
  assert.deepEqual(seatDriver("opencode").resumeArgs(""), []);
});

test("dsh: a bare null in the log is skipped, not a crash", () => {
  const step = JSON.stringify({ type: "assistant/message", time: 5, data: { usage: { inputTokens: 3 } } });
  assert.deepEqual(sumDshLog(`null\n${step}\n`, 1, 9), { input: 3, output: 0, cacheRead: 0, cacheWrite: 0 });
});

test("kimi takes the last resume hint it printed", () => {
  const output = "To resume this session:\nkimi -r session_old\nTo resume this session: kimi -S session_new\n";
  assert.equal(seatDriver("kimi").sessionId({ output }), "session_new");
});

test("kimi names the provider error of a failed turn", t => {
  const place = seat(t), dir = join(place.home, ".kimi-code", "sessions", "wd", KIMI_SID, "agents", "main");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "wire.jsonl"), "");
  appendFileSync(join(dir, "wire.jsonl"), JSON.stringify({ type: "turn.ended", time: 5, reason: "failed", error: { name: "Quota", code: "api", message: "weekly limit", details: { statusCode: 429 } } }));
  assert.equal(seatDriver("kimi").turnError({ ...place, sid: KIMI_SID, since: 1, until: 9 }), "Quota: api: 429: weekly limit");
});

test("a name without a program of its own runs inside opencode", () => {
  for (const name of ["glm", "qwen", "deepseek", "openrouter", "brought-by-the-user", "constructor", "", undefined]) {
    assert.equal(seatDriver(name).name, "opencode");
  }
});
