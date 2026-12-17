#!/usr/bin/env node
// #14847: the lean seat contract and per-seat turn clocks are opt-in. With neither flag set the
// runner's preamble and clocks are the pre-#14847 ones byte for byte; with the lean flag the seat
// gets the short runtime description and no lessons.
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { contractVariant, leanRules, seatContract, pickLessons, composePrompt } from "../../bin/crew-payload.mjs";
import { seatTimeouts, turnClocks } from "../../lib/turn-policy.mjs";
import { RUNNER_LIMIT_FLAGS, runnerCommand } from "../../bin/crew/core.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra) => { console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`); cond ? pass++ : fail++; };
const words = s => (String(s).match(/\S+/g) || []).length;
const sha = s => createHash("sha256").update(s).digest("hex");

const src = readFileSync(fileURLToPath(new URL("../../bin/crew-runner.mjs", import.meta.url)), "utf8");
const template = src.match(/const RULES = process\.env\.RUNNER_RULES \|\| `([\s\S]*?)`;\n/)?.[1] || "";
const seat = { session: "claude-3:trantor", turnDir: "/home/example/seats/trantor/claude-3", proj: "trantor" };
const RULES = template.replaceAll("${SESSION}", seat.session).replaceAll("${TURN_DIR}", seat.turnDir)
  .replaceAll("${PROJ}", seat.proj).replaceAll("\\`", "`");
const LESSONS = [
  { scope: "global", text: "If the gate fails on errors in files you don't own, wait and re-run once." },
  { scope: "claude", text: "Write to the EXACT filename in your contract." },
];

console.log("# lean seat contract (#14847)");

console.log("\n## the default is the pinned full contract, byte for byte");
{
  // The hash of the full RULES for this neutral sample seat. A RULES or fixture-path edit must
  // update it on purpose.
  ok("the full RULES text matches the pinned neutral-seat contract", sha(RULES) === "a78ad2df5d3dbbfde16e2c301a90c6d732e5d0507fa2da1b31b6c334468e68cb", sha(RULES));
  for (const value of [undefined, "", "0", "off", "false", "no", "full", "codex-2"]) {
    ok(`TRANTOR_LEAN_CONTRACT=${JSON.stringify(value)} is the full contract for claude-3`, contractVariant(value, { persona: "claude-3", agent: "claude" }) === "full");
  }
  const trigger = "take card #7001 and fix the gate";
  const full = seatContract({ variant: "full", rules: RULES, lessonsRaw: LESSONS, trigger, seat });
  ok("full: the rules are the caller's RULES object", full.rulesText === RULES);
  ok("full: the lessons are exactly pickLessons(raw, trigger)", JSON.stringify(full.lessons) === JSON.stringify(pickLessons(LESSONS, trigger)));
  // The composed prompt, as composedTurn builds it, against the pre-#14847 composition.
  const sections = (rulesText, lessons) => [
    { name: "rules", text: rulesText, trim: "drop", order: 3 },
    { name: "lessons", text: lessons?.text || "", trim: "drop", order: 2 },
    { name: "ctx", text: "", trim: "drop", order: 1 },
    { name: "tail", text: "\nAct on what's addressed to you, then end your turn.\n\n" },
    { name: "again", text: "" }, { name: "base", text: "" },
    { name: "wake", text: `[owner@laptop]: ${trigger}`, trim: "truncate", order: 4 },
  ];
  const before = composePrompt(sections(RULES, pickLessons(LESSONS, trigger))).prompt;
  const after = composePrompt(sections(full.rulesText, full.lessons)).prompt;
  ok("full: the composed turn prompt is byte-identical to the old composition", before === after && sha(before) === sha(after));
  ok("the runner computes SEAT_RULES through seatContract with RULES as the full text",
    /const SEAT_RULES = seatContract\(\{ variant: CONTRACT, rules: RULES,/.test(src));
  ok("no turn site passes RULES or pickLessons directly any more (kickoff, pulse, wake all go through the variant)",
    !/rulesText: RULES\b/.test(src) && !/pickLessons\(/.test(src) && /\$\{SEAT_RULES\}`;/.test(src));
  ok("turn rows gain `contract` only on the lean arm", /if \(CONTRACT === "lean"\) TURN_ROW_TAGS\.contract = "lean";/.test(src) && /completeTurnRow\(\{ \.\.\.rec, \.\.\.TURN_ROW_TAGS \}/.test(src));
}

console.log("\n## the lean variant is the runtime description, not a rulebook");
{
  for (const value of ["1", "on", "all", "lean", "*", "claude-3", "claude", "glm,claude-3", " CLAUDE-3 "]) {
    ok(`TRANTOR_LEAN_CONTRACT=${JSON.stringify(value)} makes claude-3 lean`, contractVariant(value, { persona: "claude-3", agent: "claude" }) === "lean");
  }
  ok("a list naming only the twin leaves this seat full", contractVariant("claude-4", { persona: "claude-3", agent: "claude" }) === "full");
  const lean = seatContract({ variant: "lean", rules: RULES, lessonsRaw: LESSONS, trigger: "x", seat });
  const text = lean.rulesText;
  ok("lean: the rules are leanRules(seat)", text === leanRules(seat));
  ok("lean: no lessons block", lean.lessons === null);
  ok(`lean: about 200 words (${words(text)}) against the full RULES' ${words(RULES)}`, words(text) <= 220 && words(RULES) > 600);
  ok("lean: under a third of the full RULES' characters", text.length * 3 < RULES.length, `${text.length} vs ${RULES.length}`);
  ok("lean: names the seat, its project and its worktree", text.includes(seat.session) && text.includes(seat.turnDir) && text.includes(`project ${seat.proj}`));
  ok("lean: hands the decisions to the model", text.includes("Nothing else is decided for you"));
  ok("lean: keeps the machine-checked note contract", text.includes("`verified at <sha>`") && text.includes("relay_task_move") && text.includes("testing"));
  ok("both contracts require clarification on Capture tickets", [RULES, text].every(prompt => prompt.includes("On unclear or conflicting Capture tickets, ask your orchestrator via relay_ask. Never assume. Only the orchestrator asks the recorder.")));
  ok("lean: keeps the ask primitive", text.includes("relay_ask(<card>, <question>)"));
  ok("lean: keeps the seat-branch boundary (a hand reset drops unharvested work)", text.includes("never reset, rebase or check it out yourself") && text.includes("`base: <sha>`"));
  ok("lean: keeps the cross-project boundary", text.includes(`Never act in a project other than ${seat.proj}`));
  ok("lean: keeps stopping what the seat started", text.includes("Stop any container or server you start"));
  ok("lean: keeps the shared-machine test boundary (no heavy-gate shim covers a node suite)", text.includes("full test suites collide, so run the tests for what you changed"));
  ok("lean: prescribes no workflow (no full-suite rule, no slop-gate, no path discipline, no WIP-note ritual)",
    !/npm test|slop-gate|Path discipline|WIP note|never the whole board/.test(text));
  const duty = seatContract({ variant: "lean", rules: "patrol the fleet", override: true, lessonsRaw: LESSONS, trigger: "x", seat });
  ok("lean never replaces a RUNNER_RULES override (the duty seat's own doctrine)", duty.rulesText === "patrol the fleet" && duty.lessons === null);
}

console.log("\n## per-seat turn clocks");
{
  const env = {};
  ok("no flags: the global defaults (20m box, 60m ceiling, 10m watchdog)",
    JSON.stringify(turnClocks({}, env)) === JSON.stringify({ turnMaxMs: 1200000, ceilingMs: 3600000, watchdogMs: 600000 }));
  ok("the global env knobs still apply", JSON.stringify(turnClocks({}, { TRANTOR_TURN_MAX_MS: "60000", TRANTOR_TURN_CEILING_MS: "120000", TRANTOR_TURN_WATCHDOG_MS: "30000" }))
    === JSON.stringify({ turnMaxMs: 60000, ceilingMs: 120000, watchdogMs: 30000 }));
  ok("an empty env knob means the default (the old `||` semantics)", turnClocks({}, { TRANTOR_TURN_MAX_MS: "" }).turnMaxMs === 1200000);
  ok("TRANTOR_TURN_MAX_MS=0 still means no box and no ceiling", JSON.stringify(turnClocks({}, { TRANTOR_TURN_MAX_MS: "0" })) === JSON.stringify({ turnMaxMs: 0, ceilingMs: 0, watchdogMs: 600000 }));
  const table = JSON.stringify({ "claude-3": { turnMaxMs: 3600000, ceilingMs: 7200000, watchdogMs: 1200000 }, glm: { turnMaxMs: 600000 } });
  const own = seatTimeouts(table, { persona: "claude-3", agent: "claude" });
  ok("a persona entry is picked up", own.from === "claude-3" && own.override.turnMaxMs === 3600000 && !own.errors.length);
  ok("the per-seat override beats the global knobs", JSON.stringify(turnClocks(own.override, { TRANTOR_TURN_MAX_MS: "60000" }))
    === JSON.stringify({ turnMaxMs: 3600000, ceilingMs: 7200000, watchdogMs: 1200000 }));
  const byAgent = seatTimeouts(table, { persona: "glm-2", agent: "glm" });
  ok("an agent entry covers every persona of that agent; unset keys fall through to the globals",
    byAgent.from === "glm" && JSON.stringify(turnClocks(byAgent.override, {})) === JSON.stringify({ turnMaxMs: 600000, ceilingMs: 3600000, watchdogMs: 600000 }));
  ok("a seat with no entry keeps the global clocks", seatTimeouts(table, { persona: "codex-2", agent: "codex" }).from === "");
  ok("unset or empty: no override, no error", JSON.stringify(seatTimeouts("", { persona: "x" })) === JSON.stringify({ override: {}, from: "", errors: [] }));
  const bad = seatTimeouts("{not json", { persona: "x" });
  ok("a typo is reported, never thrown", bad.from === "" && bad.errors.length === 1);
  const junk = seatTimeouts(JSON.stringify({ x: { turnMaxMs: "soon", watchdogMs: 0, ceilingMs: 5000 } }), { persona: "x" });
  ok("bad values are dropped one by one, good ones kept", junk.override.ceilingMs === 5000 && junk.override.turnMaxMs === undefined && junk.override.watchdogMs === undefined && junk.errors.length === 2);
  ok("the runner reads all three clocks through turnClocks", /const CLOCKS = turnClocks\(SEAT_CLOCKS\.override\);/.test(src)
    && /if \(SEAT_CLOCKS\.override\.watchdogMs\) process\.env\.TRANTOR_TURN_WATCHDOG_MS = String\(CLOCKS\.watchdogMs\);/.test(src)
    && /const TURN_CEILING_MS = CLOCKS\.ceilingMs;/.test(src));
  ok("runTurn itself references none of the new names (its vm drills pin the module consts it reads)", (() => {
    const body = src.slice(src.indexOf("async function runTurn("), src.indexOf("\n// What the NEXT state step"));
    return body.length > 1000 && !/\b(CLOCKS|SEAT_CLOCKS|CONTRACT|SEAT_RULES|TURN_ROW_TAGS)\b/.test(body);
  })());
}

console.log("\n## `trantor up` carries the arm into the runner command");
{
  const saved = { L: process.env.TRANTOR_LEAN_CONTRACT, T: process.env.TRANTOR_SEAT_TIMEOUTS };
  try {
    ok("both flags are runner flags", RUNNER_LIMIT_FLAGS.includes("TRANTOR_LEAN_CONTRACT") && RUNNER_LIMIT_FLAGS.includes("TRANTOR_SEAT_TIMEOUTS"));
    delete process.env.TRANTOR_LEAN_CONTRACT; delete process.env.TRANTOR_SEAT_TIMEOUTS;
    const bare = runnerCommand({ dir: "/tmp/p", project: "p", hub: "http://hub" }, "claude");
    ok("unset: nothing forwarded", !bare.includes("TRANTOR_LEAN_CONTRACT") && !bare.includes("TRANTOR_SEAT_TIMEOUTS"));
    process.env.TRANTOR_LEAN_CONTRACT = "claude-3";
    process.env.TRANTOR_SEAT_TIMEOUTS = '{"claude-3":{"turnMaxMs":3600000}}';
    const cmd = runnerCommand({ dir: "/tmp/p", project: "p", hub: "http://hub" }, "claude");
    ok("set: forwarded ahead of the runner", cmd.includes("TRANTOR_LEAN_CONTRACT=") && cmd.includes("TRANTOR_SEAT_TIMEOUTS=") && cmd.indexOf("TRANTOR_LEAN_CONTRACT") < cmd.indexOf("crew-runner.mjs"), cmd);
  } finally {
    for (const [k, v] of [["TRANTOR_LEAN_CONTRACT", saved.L], ["TRANTOR_SEAT_TIMEOUTS", saved.T]]) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
