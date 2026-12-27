import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { composePrompt } from "../../bin/crew-payload.mjs";
import { turnClocks } from "../../lib/turn-policy.mjs";
import { burnCeiling } from "../../lib/burn-guard.mjs";
import { BUDGET_PREFIX } from "../../lib/crew-preamble.mjs";

const source = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const composition = source.slice(source.indexOf("function composedTurn("), source.indexOf('\nconst CARD_REF_RE'));
function prompt(env = {}, override = {}, extra = {}, counted = 1234) {
  const clocks = turnClocks(override, env);
  const step = Math.ceil(clocks.turnMaxMs / 2);
  return runInNewContext(`${composition}\ncomposedTurn(input)`, {
    composePrompt, BUDGET_PREFIX, log() {}, CLOCKS: clocks,
    TURN_MAX_MS: clocks.turnMaxMs, TURN_CEILING_MS: clocks.ceilingMs,
    TURN_EXTEND_MS: step,
    TURN_EXTENSIONS_MAX: step > 0 ? Math.max(0, Math.floor((clocks.ceilingMs - clocks.turnMaxMs) / step)) : 0,
    CARD_TOKEN_BUDGET: burnCeiling(env), cardTokens: counted,
    input: { wakeText: "Build the assigned card", ...extra },
  });
}

test("default wake states actual clocks, burn accounting and work guidance", () => {
  const text = prompt();
  assert.match(text, /turn box: 20m/);
  assert.match(text, /ceiling: 60m/);
  assert.match(text, /\+10m.*4 extension/);
  assert.match(text, /1,000,000 tokens since the last commit/);
  assert.match(text, /1,234 counted.*998,766 remaining/);
  assert.match(text, /commit resets/);
  assert.match(text, /Use the available budget/);
  assert.match(text, /finish as soon as.*verified/);
  assert.match(text, /silent.*10m/);
});

test("per-seat overrides and token env are reflected without rounding time", () => {
  const text = prompt({ TRANTOR_CARD_TOKEN_BUDGET: "5000", TRANTOR_TURN_MAX_MS: "60000" },
    { turnMaxMs: 90000, ceilingMs: 240000, watchdogMs: 30000 });
  assert.match(text, /turn box: 90s; ceiling: 4m/);
  assert.match(text, /\+45s.*3 extension.*225s/);
  assert.match(text, /5,000 tokens.*1,234 counted.*3,766 remaining/);
  assert.match(text, /silent.*30s/);
});

test("disabled limits are described as disabled", () => {
  const text = prompt({ TRANTOR_TURN_MAX_MS: "0", TRANTOR_CARD_TOKEN_BUDGET: "0" });
  assert.match(text, /turn box: disabled; ceiling: disabled/);
  assert.match(text, /per-card token budget: disabled/);
  assert.doesNotMatch(text, /automatically extend/);
});

test("a ceiling below the box does not promise an extension or an earlier cutoff", () => {
  const text = prompt({}, { turnMaxMs: 120000, ceilingMs: 60000 });
  assert.match(text, /turn box: 2m; ceiling: 1m/);
  assert.match(text, /No automatic extensions;.*2m/);
});

test("budget survives payload trimming and empty custom rules", () => {
  const text = prompt({}, {}, { rulesText: "", ctxText: "x".repeat(50000) });
  assert.match(text, /turn box: 20m/);
  assert.match(text, /1,000,000 tokens/);
  assert.match(text, /Build the assigned card/);
  assert.ok(text.length <= 40000);
});

test("resumed turns show current burn counters, including exhaustion and commit reset", () => {
  const env = { TRANTOR_CARD_TOKEN_BUDGET: "5000" };
  assert.match(prompt(env, {}, {}, 6000), /6,000 counted, 0 remaining/);
  assert.match(prompt(env, {}, {}, 0), /0 counted, 5,000 remaining/);
});

test("state and follow-up prompts carry budgets without losing their instructions", () => {
  for (const base of ["commit what is done", "STATE: choose the next action", "handoff this card"]) {
    const text = prompt({}, {}, { base, wakeText: "" });
    assert.ok(text.includes(base));
    assert.match(text, /turn box: 20m/);
    assert.match(text, /per-card token budget: 1,000,000/);
  }
  assert.match(source, /runTurn\(composedTurn\(\{ base: TIME_BOX_PROMPT \}\)/);
  assert.match(source, /runTurn\(composedTurn\(\{ base: capHandoffPrompt\(sessionCard\) \}\)/);
  assert.match(source, /runTurn\(composedTurn\(\{ base: prompt \}\), true, trigger, \{ state: true/);
});
