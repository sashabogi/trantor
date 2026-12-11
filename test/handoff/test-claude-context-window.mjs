import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeContextWindow, claudeContextWarnings } from "../../lib/claude-context-window.mjs";
import { resolveWindow, contextUsage, warnFrac } from "../../hooks/lib/handoff.mjs";

const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(out, "compact-window-"));
after(() => rmSync(root, { recursive: true, force: true }));
const model = "claude-opus-5-5";
const conf = { contextWindow: 1000000 };
let sequence = 0;
function fixture(user = {}, project = {}, local = {}, env = {}) {
  const home = join(root, String(sequence++));
  const cwd = join(home, "project");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(cwd, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude/settings.json"), JSON.stringify(user));
  writeFileSync(join(cwd, ".claude/settings.json"), JSON.stringify(project));
  writeFileSync(join(cwd, ".claude/settings.local.json"), JSON.stringify(local));
  return { home, cwd, env };
}
const perModel = value => ({ modelSettings: { [model]: { autoCompactWindow: value } } });

test("#15759 transcript arms at 327k, runway before CC's ~367k compaction", () => {
  const options = fixture(perModel(400000));
  const transcript = join(options.cwd, "transcript.jsonl");
  const usage = tokens => {
    writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { model, usage: { input_tokens: tokens } } }));
    return contextUsage(transcript, conf, options);
  };
  assert.equal(usage(326000).frac < warnFrac(conf), true);
  assert.equal(usage(327000).frac >= warnFrac(conf), true);
  assert.equal(usage(327000).window * warnFrac(conf) <= 367000 - 40000, true);
});

test("doctor reports the configured/compaction mismatch from model settings", () => {
  const messages = claudeContextWarnings(conf, fixture(perModel(400000)));
  assert.equal(messages.length, 1);
  assert.match(messages[0], /claude-opus-5-5.*contextWindow 1000000.*auto-compact window 400000/);
});

test("per-model overrides top-level within a scope", () => {
  assert.equal(resolveWindow(model, conf, fixture({ autoCompactWindow: 1000000, ...perModel(400000) })), 400000);
});

test("local overrides project overrides user", () => {
  assert.equal(resolveWindow(model, conf, fixture(perModel(400000), perModel(600000))), 600000);
  assert.equal(resolveWindow(model, conf, fixture(perModel(400000), perModel(600000), perModel(800000))), 800000);
});

test("higher scope top-level overrides lower scope model setting", () => {
  assert.equal(resolveWindow(model, conf, fixture(perModel(400000), { autoCompactWindow: 600000 })), 600000);
});

test("unrelated local model settings preserve the selected model", () => {
  assert.equal(resolveWindow(model, conf, fixture(perModel(600000), {}, { modelSettings: { other: { autoCompactWindow: 200000 } } })), 600000);
});

test("environment overrides all settings and accepts suffixes", () => {
  for (const value of ["500000", "500k", "0.5M"]) {
    assert.equal(resolveWindow(model, conf, fixture(perModel(400000), {}, perModel(800000), { CLAUDE_CODE_AUTO_COMPACT_WINDOW: value })), 500000);
  }
});

test("invalid environment values fall through to settings", () => {
  for (const value of ["", "oops", "-1", "0", "Infinity"]) {
    assert.equal(resolveWindow(model, conf, fixture(perModel(600000), {}, {}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: value })), 600000);
  }
});

test("environment size is clamped to CC minimum and model maximum", () => {
  assert.equal(resolveWindow(model, conf, fixture({}, {}, {}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200" })), 100000);
  assert.equal(resolveWindow(model, conf, fixture({}, {}, {}, { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "2M" })), 1000000);
});

test("auto and absent settings use 400k for native 1M models", () => {
  for (const id of [model, "claude-opus-4-7", "claude-sonnet-5", "claude-haiku-5-5", "fable"]) {
    assert.equal(resolveWindow(id, {}, fixture()), 400000);
    assert.equal(resolveWindow(id, conf, fixture({ autoCompactWindow: "auto" })), 400000);
  }
});

test("canonical model strips transcript dates and context markers", () => {
  assert.equal(resolveWindow(model + "-20261201[1m]", conf, fixture(perModel(600000))), 600000);
});

test("top-level 1M retains the operator's full window", () => {
  const options = fixture({ autoCompactWindow: 1000000 });
  assert.equal(resolveWindow(model, conf, options), 1000000);
  assert.deepEqual(claudeContextWarnings(conf, options), []);
});

test("Trantor's smaller configured window is retained", () => {
  assert.equal(resolveWindow(model, { contextWindow: 200000 }, fixture(perModel(400000))), 200000);
  assert.deepEqual(claudeContextWarnings({ contextWindow: 200000 }, fixture(perModel(400000))), []);
});

test("Trantor environment override is still bounded by CC", () => {
  assert.equal(resolveWindow(model, conf, fixture({}, {}, {}, { RELAY_CONTEXT_WINDOW: "800000" })), 400000);
});

test("disabled auto-compaction imposes no CC limit", () => {
  for (const options of [fixture({ autoCompactEnabled: false, ...perModel(400000) }), fixture(perModel(400000), {}, {}, { DISABLE_AUTO_COMPACT: "1" })]) {
    assert.equal(resolveWindow(model, conf, options), 1000000);
    assert.deepEqual(claudeContextWarnings(conf, options), []);
  }
});

test("local enable overrides user disable but cannot override environment disable", () => {
  assert.equal(resolveWindow(model, conf, fixture({ autoCompactEnabled: false }, {}, { autoCompactEnabled: true })), 400000);
  assert.equal(resolveWindow(model, conf, fixture({}, {}, { autoCompactEnabled: true }, { DISABLE_AUTO_COMPACT: "1" })), 1000000);
});

test("CLAUDE_CONFIG_DIR selects an isolated user settings file", () => {
  const options = fixture(perModel(600000));
  options.env.CLAUDE_CONFIG_DIR = join(options.home, ".claude");
  options.home = join(root, "not-the-user-home");
  assert.equal(resolveWindow(model, conf, options), 600000);
});

test("malformed and missing settings are tolerated", () => {
  const options = fixture();
  writeFileSync(join(options.home, ".claude/settings.json"), "{");
  rmSync(join(options.cwd, ".claude/settings.local.json"));
  assert.equal(resolveWindow(model, conf, options), 400000);
});

test("unknown models without window evidence remain unknown", () => {
  assert.equal(resolveWindow("custom-model", {}, fixture()), 0);
});

test("doctor also checks the selected model's implicit auto default", () => {
  assert.equal(claudeContextWarnings(conf, fixture({ model })).length, 1);
  assert.equal(claudeContextWindow("", conf, fixture({}, {}, {}, { ANTHROPIC_MODEL: model })).window, 400000);
});

test("a high warn fraction cannot overtake compaction", () => {
  assert.equal(warnFrac({ contextWarnFrac: 0.99 }), 0.9);
  assert.equal(warnFrac({ contextWarnFrac: 0.8 }), 0.8);
});
