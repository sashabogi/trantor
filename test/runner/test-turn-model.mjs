#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { claudeTurnModel, codexTurnModel, kimiTurnModel } from "../../lib/turn-usage.mjs";
import { classifyFailure } from "../../lib/classify-failure.mjs";
import { effortName, isInfraFailure, providerForModel } from "../../lib/fitness.mjs";

const output = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(output, { recursive: true });
const now = Date.now();
const since = now - 1000;
const stamp = value => new Date(value).toISOString();
const jsonl = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

function sandbox(t) {
  const dir = mkdtempSync(join(output, "turn-model-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("codex reads the current turn_context model from this worktree's rollout", t => {
  const root = sandbox(t);
  const day = new Date(now);
  const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const cwd = join(root, "seat");
  writeFileSync(join(dir, "rollout-current.jsonl"), jsonl([
    { timestamp: stamp(since - 5000), type: "session_meta", payload: { cwd } },
    { timestamp: stamp(since - 4000), type: "turn_context", payload: { model: "old-model" } },
    { timestamp: stamp(now - 500), type: "turn_context", payload: { model: "gpt-5.5" } },
    { timestamp: stamp(now - 100), type: "turn_context", payload: { model: "gpt-5.5-codex" } },
  ]));
  assert.equal(codexTurnModel(root, since, cwd, { nowMs: now }), "gpt-5.5-codex");
  assert.equal(codexTurnModel(root, now + 1, cwd, { nowMs: now }), null, "no in-window context is unknown");
  assert.equal(codexTurnModel(root, since, join(root, "other"), { nowMs: now }), null, "another worktree is never read");
});

test("kimi reads the last in-window usage.record model for the runner session", t => {
  const root = sandbox(t);
  const dir = join(root, "wd", "session_mine", "agents", "main");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "wire.jsonl"), jsonl([
    { type: "usage.record", model: "kimi-code/old", time: since - 1, usage: {} },
    { type: "usage.record", model: "kimi-code/k3", time: now - 100, usage: {} },
    { type: "usage.record", model: "kimi-code/k4", time: now, usage: {} },
  ]));
  assert.equal(kimiTurnModel(root, "session_mine", since), "kimi-code/k4");
  assert.equal(kimiTurnModel(root, "session_other", since), null);
  assert.equal(kimiTurnModel(root, "session_mine", now + 1), null);
});

test("claude reads assistant message models and ignores sidechains and old rows", t => {
  const dir = sandbox(t);
  writeFileSync(join(dir, "session.jsonl"), jsonl([
    { type: "assistant", timestamp: stamp(since - 1), message: { model: "old-model" } },
    { type: "assistant", timestamp: stamp(now - 100), message: { model: "claude-sonnet-5" } },
    { type: "assistant", timestamp: stamp(now), isSidechain: true, message: { model: "sidechain-model" } },
    { type: "assistant", timestamp: stamp(now), message: { model: "claude-sonnet-5" } },
  ]));
  assert.equal(claudeTurnModel(dir, since), "claude-sonnet-5");
  assert.equal(claudeTurnModel(dir, now + 1), null);
  assert.equal(claudeTurnModel(join(dir, "missing"), since), null);
});

test("the runner ignores free-text model lines and keeps the pinned model without transcript evidence", () => {
  const runner = new URL("../../bin/crew-runner.mjs", import.meta.url).pathname;
  const source = readFileSync(runner, "utf8");
  const begin = source.indexOf("  const outcome =");
  const end = source.indexOf("  if (usage) telemetryRow.usage", begin);
  const context = createContext({
    runTurn: {}, r: {},
    cut: false, stallCut: false, effExit: 0, realExit: 0, lastPermissionReject: null,
    noDelivery: false, lastEmptyTurn: false, lastEmptyOutput: false, askVerdict: null, blockedVerdict: "",
    DRIVER: "codex", codexTurnModel: () => null, kimiTurnModel, claudeTurnModel,
    join, homedir: () => "/home/test", TURN_DIR: "/work/seat", MODEL: "qwen3/deepseek-v4-pro",
    PERSONA: "codex-8", AGENT: "codex", PROJ: "trantor", SESSION: "codex-8:trantor",
    TURN: 7, t0: Date.now() - 1000, trigger: "contract", sessionCard: 0, verdict: "stalled", tokens: 0,
    ownOut: "OpenAI Codex v2.3.4\nmodel: qwen3-specimen\n",
  });
  runInContext(`${source.slice(begin, end)}\nglobalThis.result = telemetryRow;`, context);
  assert.equal(context.result.model, "qwen3/deepseek-v4-pro");
});

test("the runner row and attempt use the codex transcript model, never cli-default", () => {
  const runner = new URL("../../bin/crew-runner.mjs", import.meta.url).pathname;
  const source = readFileSync(runner, "utf8");
  const begin = source.indexOf("  const outcome =");
  const end = source.indexOf("  if (usage) telemetryRow.usage", begin);
  const context = createContext({
    runTurn: {}, r: {},
    cut: false, stallCut: false, effExit: 0, realExit: 0, lastPermissionReject: null,
    noDelivery: false, lastEmptyTurn: false, lastEmptyOutput: false, askVerdict: null, blockedVerdict: "",
    DRIVER: "codex", codexTurnModel: () => "gpt-5.5-codex", kimiTurnModel, claudeTurnModel,
    join, homedir: () => "/home/test", TURN_DIR: "/work/seat", MODEL: "",
    PERSONA: "codex-8", AGENT: "codex", PROJ: "trantor", SESSION: "codex-8:trantor",
    TURN: 7, t0: Date.now() - 1000, trigger: "contract", sessionCard: 14654, verdict: "done", tokens: 42,
    classifyFailure, ownOut: "", providerForModel, effortName, isInfraFailure,
    turnEffort: { effort: { params: { reasoning_effort: "high" } } }, MACHINE_LABEL: "remotehost",
    cardKind: "", cardDifficulty: "",
    newCommit: true, headAfter: "b".repeat(40),
  });
  runInContext(`${source.slice(begin, end)}\nglobalThis.result = telemetryRow;`, context);
  assert.equal(context.result.model, "gpt-5.5-codex");
  assert.deepEqual(JSON.parse(JSON.stringify(context.result.attempt)), {
    id: context.result.attempt.id, card: 14654, seat: "codex-8:trantor", project: "trantor",
    provider: "openai", model: "gpt-5.5-codex", effort: "high", harness: "codex",
    taskKind: "unknown", difficulty: "unknown", machine: "remotehost",
    start: context.result.attempt.start, end: context.result.attempt.end,
    commit: "b".repeat(40), outcome: "completed", infraFailure: false, tokens: 42,
  });
});
