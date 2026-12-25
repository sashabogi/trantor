#!/usr/bin/env node
// Pins what the runner does today for each agent program: the command line, the environment names it
// adds, and what it reads back from a recorded turn. The runner's own code runs; only the spawn is replaced.
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { claudeSeatProfileFlags } from "../../bin/crew/claude-profile.mjs";
import { codexSeatProfileFlags } from "../../bin/crew/codex-relay.mjs";
import { claudeTranscriptDir } from "../../lib/duty-nudges.mjs";
import { opencodeSeatProfileEnv } from "../../lib/seat-compaction.mjs";
import { CODEX_SID, KIMI_SID, OPENCODE_SID, recordTurn } from "../lib/seat-recordings.mjs";
import { createRunnerContext, evalRunTurn, RUNNER_SOURCE, RUN_TURN_SOURCE } from "./runner-globals.mjs";

function slice(from, to) {
  const start = RUNNER_SOURCE.indexOf(from), end = RUNNER_SOURCE.indexOf(to, start);
  assert.ok(start > 0 && end > start, `the runner still has ${from}`);
  return RUNNER_SOURCE.slice(start, end);
}
const CODE = [
  slice("function ocSid(dir)", "// RUNNER_SESSION override"),
  slice("if (MODEL && !MODEL.includes", "const DRIVER ="),
  slice("const cli = CLI[DRIVER]", "\nif (!cli)"),
  slice("function capStepProcessed(", "// #11559: the compaction block"),
  RUN_TURN_SOURCE,
].join("\n");

// A complete run sets these before the runner can add them.
for (const name of Object.keys(process.env)) if (name.startsWith("TRANTOR_HEAVY_GATE")) delete process.env[name];

const BASE_ENV = ["PATH", "RELAY_AGENT", "RELAY_PROJECT", "RELAY_SESSION", "RELAY_URL", "TRANTOR_DOCKER_SEAT",
  "TRANTOR_HEAVY_GATE_BUS_DIR", "TRANTOR_HEAVY_GATE_WAIT_DIR", "TRANTOR_NO_BATON_SPAWN", "TRANTOR_NO_FOCUS",
  "TRANTOR_NO_HANDOFF_SPAWN", "TRANTOR_RUN_MARKS", "TRANTOR_SEAT", "TRANTOR_TRANSCRIPT_DIR",
  "TRANTOR_TURN_MARK"];
const OPENCODE_ENV = [...BASE_ENV, "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR", "OPENCODE_DISABLE_CLAUDE_CODE_SKILLS", "OPENCODE_DISABLE_EXTERNAL_SKILLS"].sort();

function seat(t, { agent, program, model = "", sid = "", restored = "" }) {
  const root = mkdtempSync(join(tmpdir(), `tt-pins-${agent}-`));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const work = join(root, "home"), cwd = join(root, "seat"), bus = join(work, ".agent-bus");
  for (const dir of [bus, cwd, join(work, ".token-scrooge")]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(bus, ".env"), "");
  writeFileSync(join(work, ".token-scrooge", ".env"), "");
  const profile = claudeSeatProfileFlags({ root: "/trantor", dir: cwd, env: {} });
  const turns = [], rows = [];
  let context;
  const spawnSeat = (shell, { env }) => {
    const at = Date.now();
    const line = /export TRANTOR_SEAT_BOOT_TS=\d+\n(.*?) > >\(node /s.exec(shell)?.[1];
    assert.ok(line, "the shell carries one command line");
    const files = [...shell.matchAll(/source (\S+); set \+a/g)].map(m => m[1].replace(work, "~"));
    const before = context.process.env;
    turns.push({
      command: line.replaceAll(profile, "<profile>").replaceAll(join(bus, `turn-${agent}-drill.txt`), "<prompt>").replaceAll(cwd, "<seat>"),
      env: Object.keys(env).filter(name => env[name] !== before[name]).sort(), files, agent: env.RELAY_AGENT,
    });
    appendFileSync(context.ERRF, recordTurn(program, { home: work, cwd, sid: context.sid, at }) + "\n");
    writeFileSync(join(bus, `turndrain-${agent}-drill`), "");
    return { status: 0 };
  };
  context = createRunnerContext({ work, bus, agent }, {
    spawnSeat, sid, MODEL: model, TURN_DIR: cwd,
    TRANSCRIPT_DIR: claudeTranscriptDir(cwd, work), OC_DB: join(work, ".local", "share", "opencode", "opencode.db"),
    OC_SEAT_CONFIG: "{}", opencodeSeatProfileEnv: () => opencodeSeatProfileEnv({}),
    claudeSeatProfileFlags: () => profile, codexRelayFlags: () => " <relay>",
    codexSeatProfileFlags: () => codexSeatProfileFlags({ env: {}, configToml: "" }),
    runnerOption: name => (name === "resume" ? restored : ""), telemetry: row => rows.push(row),
  });
  evalRunTurn(context, CODE);
  return { context, turns, rows };
}
const plain = value => JSON.parse(JSON.stringify(value));

const codexTail = `--skip-git-repo-check --dangerously-bypass-approvals-and-sandbox "$(cat <prompt>)" < /dev/null`;
const codexFlags = " -m m1 <relay> -c 'skills.include_instructions=false' -c 'features.apps=false'";
const claudeTail = `-p "$(cat <prompt>)" --permission-mode bypassPermissions --dangerously-skip-permissions`;
const opencodeRow = (agent, model, flag = model) => ({
  agent, program: "opencode", model, sid: OPENCODE_SID, env: OPENCODE_ENV, scrooge: true,
  first: `opencode run --dir <seat> -m ${flag} "$(cat <prompt>)"`,
  next: `opencode run --dir <seat> -s ${OPENCODE_SID} -m ${flag} "$(cat <prompt>)"`,
  usage: { input: 11, output: 22, cacheRead: 303, cacheWrite: 4 }, step: null, reads: flag,
});
const SEATS = [
  { agent: "claude", program: "claude", model: "m1", env: BASE_ENV,
    first: `claude --model m1<profile> --session-id <sid> ${claudeTail}`,
    next: `claude -c --model m1<profile> ${claudeTail}`,
    restoredCommand: `claude --resume kept-session --model m1<profile> ${claudeTail}`,
    usage: { input: 46, output: 1763, cacheRead: 212183, cacheWrite: 32220 }, step: 1112, reads: "claude-sonnet-4-5" },
  { agent: "codex", program: "codex", model: "m1", sid: CODEX_SID, env: BASE_ENV,
    first: `codex exec${codexFlags} ${codexTail}`,
    next: `codex exec resume --last${codexFlags} ${codexTail}`,
    restoredCommand: `codex exec resume kept-session${codexFlags} ${codexTail}`,
    usage: { input: 30000, output: 95, cacheRead: 250000, cacheWrite: 0 }, step: 50000, reads: "gpt-6-astra" },
  { agent: "kimi", program: "kimi", model: "m1", sid: KIMI_SID, env: BASE_ENV,
    first: `kimi --model m1 -p "$(cat <prompt>)" < /dev/null`,
    next: `kimi --model m1 -S ${KIMI_SID} -p "$(cat <prompt>)" < /dev/null`,
    usage: { input: 600, output: 60, cacheRead: 6000, cacheWrite: 0 }, step: 3300, reads: "kimi-code/k3" },
  { agent: "dsh", program: "dsh", model: "m1", sid: "", env: BASE_ENV, scrooge: true,
    first: `dsh --profile trantor "$(cat <prompt>)" < /dev/null`,
    next: `dsh --profile trantor "$(cat <prompt>)" < /dev/null`,
    usage: { input: 10, output: 20, cacheRead: 300, cacheWrite: 4 }, step: null, reads: "m1" },
  opencodeRow("glm", "zai-coding-plan/m1"),
  opencodeRow("qwen", "qwen-plan/m1"),
  opencodeRow("deepseek", "m1", "deepseek/m1"),
  opencodeRow("openrouter", "openrouter/vendor/m1"),
  opencodeRow("opencode", "zai-coding-plan/m1"),
];

for (const want of SEATS) test(`${want.agent}: a fresh turn and the turn after it`, async t => {
  const { context, turns, rows } = seat(t, want);
  const since = Date.now();
  await context.runTurn("start", true);
  const sid = context.sid;
  if (want.agent === "claude") assert.match(sid, /^[0-9a-f-]{36}$/);
  else assert.equal(sid, want.sid);
  assert.equal(context.capStepProcessed(since), want.step);
  await context.runTurn("go on", false);
  assert.deepEqual(turns.map(turn => turn.command), [want.first.replace("<sid>", sid), want.next]);
  for (const turn of turns) {
    assert.deepEqual(turn.env, want.env);
    assert.equal(turn.agent, want.agent);
    assert.deepEqual(turn.files, want.scrooge ? ["~/.token-scrooge/.env", "~/.agent-bus/.env"] : ["~/.agent-bus/.env"]);
  }
  assert.deepEqual(plain(rows.map(row => ({ usage: row.usage, model: row.model }))),
    [1, 2].map(() => ({ usage: want.usage, model: want.reads })));
});

for (const want of SEATS.filter(row => row.restoredCommand)) test(`${want.agent}: a restored runner resumes the session it was given`, async t => {
  const { context, turns } = seat(t, { ...want, sid: "kept-session", restored: "kept-session" });
  await context.runTurn("go on", false);
  assert.equal(turns[0].command, want.restoredCommand);
});

for (const want of SEATS.filter(row => ["kimi", "opencode"].includes(row.program))) test(`${want.agent}: no known session starts fresh, never someone else's`, async t => {
  const { context, turns } = seat(t, { ...want, sid: "" });
  await context.runTurn("go on", false);
  assert.equal(turns[0].command, want.first);
});
