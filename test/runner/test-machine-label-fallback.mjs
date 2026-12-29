#!/usr/bin/env node
import assert from "node:assert/strict";
import { reviveCommand } from "../../lib/seat-revival.mjs";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { machineLabel } from "../../lib/machine-label.mjs";

const source = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const sourceSlice = (start, end) => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing source start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing source end: ${end}`);
  return source.slice(from, to);
};

const apiSource = sourceSlice("async function api(path, body, withStatus = false) {", "\n// ---- cmux sidebar integration");
const identitySource = sourceSlice("const ACCOUNT_IDENTITY_REFRESH_MS", "// ---- activity truth");
const statusSource = sourceSlice("async function registerStatus(status, extra = {}) {", "\n// ---- telling the ASSIGNER");
const presenceSource = sourceSlice("    const presencePayload = {", "\n    writeFileSync(STAMPF");

const labelSource = sourceSlice("const MACHINE_LABEL =", "\n\nfunction gitOut");
const stampSource = sourceSlice("    writeFileSync(STAMPF", "\n    const wd = spawn");
const worktreeSource = sourceSlice("  const worktreeStatus = createWorktreeStatusReporter({", "\n  worktreeStatus.start()");

function runnerContext(configuredLabel) {
  const calls = [];
  const identityReads = [];
  const secretsReads = [];
  const timers = [];
  const context = createContext({
    CREW_ADAPTER_VERSION: "crew-v3", ROLE: "seat",
    DRIVER: "claude",
    process: { env: {} }, cli: {}, join: (...parts) => parts.join('/'), homedir: () => '/fixture',
    resolveKeys: env => env, resolveSecrets: () => { secretsReads.push(true); return {}; },
    runnerAccountIdentity: ({ harness }) => {
      identityReads.push(true);
      return { provider: harness, subject: `s-${String(identityReads.length).padStart(32, "0")}`, reason: null };
    },
    setInterval: (refresh, interval) => {
      const timer = { refresh, interval, unreferenced: false };
      timers.push(timer);
      return { unref: () => { timer.unreferenced = true; } };
    },
    machineLabel, machineConfig: { machineLabel: configuredLabel },
    // #15351: the stamp names the turn's orchestrator and assigners from runTurn's opts.
    opts: {},
    STAMPF: "stamp", TURN: 1, RUNNER_ID: "runner", boxPlan: {}, activity: undefined,
    TURN_DIR: "/fixture", PRESENCE_MS: 100, log: () => {},
    writeFileSync: (_path, value) => { context.stamp = JSON.parse(value); },
    createWorktreeStatusReporter: options => { context.worktreePayload = options; return {}; },
    hostId: () => "Workstation-A",
    reviveCommand,
    HUB: "http://hub.test",
    identity: {},
    signedHeaders: () => ({}),
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, payload: JSON.parse(options.body) });
      return { ok: true, json: async () => ({}) };
    },
    SESSION: "claude-3:trantor",
    PROJ: "trantor",
    PERSONA: "claude-3",
    AGENT: "claude",
    MODEL: "claude-sonnet-5",
    lastTurnStartedAt: 0,
    turnlessAlertKey: "",
    t0: 123,
    trigger: "contract",
    sessionCard: 14702,
  });
  runInContext(labelSource, context);
  runInContext(identitySource, context);
  runInContext(apiSource, context);
  runInContext(statusSource, context);
  runInContext(`${presenceSource}\n${stampSource}\nglobalThis.watchdogPayload = presencePayload;`, context);
  runInContext(worktreeSource, context);
  return { calls, context, identityReads, secretsReads, timers };
}

async function payloads(machineLabel) {
  const { calls, context } = runnerContext(machineLabel);
  await context.api("/register", { session: "claude-3:trantor" });
  await context.registerStatus("idle");
  return {
    apiRegister: calls[0].payload,
    registerStatus: calls[1].payload,
    watchdogPresence: context.stamp.presence.payload,
    watchdogWorktree: context.stamp.worktree,
    bootWorktree: context.worktreePayload,
  };
}

test("an unset machine label preserves the machine evidence id in every payload", async () => {
  const actual = await payloads("");
  for (const [name, payload] of Object.entries(actual)) {
    assert.equal(payload.machine, "Workstation-A", name);
  }
});

test("a configured machine label overrides the host id in every payload", async () => {
  const actual = await payloads("remotehost");
  for (const [name, payload] of Object.entries(actual)) {
    assert.equal(payload.machine, "remotehost", name);
  }
});

test("ten presence beats and a watchdog stamp resolve identity and keychain only once", async () => {
  const { context, calls, identityReads, secretsReads, timers } = runnerContext("remotehost");
  assert.equal(identityReads.length, 1, "identity is populated at startup");
  for (let beat = 0; beat < 10; beat++) await context.registerStatus("idle");
  assert.equal(calls.length, 10);
  assert.equal(identityReads.length, 1);
  assert.equal(secretsReads.length, 1);
  assert.ok(calls.every(call => JSON.stringify(call.payload.accountIdentity) === JSON.stringify(context.watchdogPayload.accountIdentity)));
  assert.equal(timers.length, 1);
  assert.equal(timers[0].interval, 5 * 60_000);
  assert.equal(timers[0].unreferenced, true);
  timers[0].refresh();
  assert.equal(identityReads.length, 2, "the independent five-minute timer refreshes identity");
  assert.equal(secretsReads.length, 2);
  await context.registerStatus("idle");
  assert.equal(identityReads.length, 2, "a beat after refresh still performs no identity reads");
  assert.notEqual(calls.at(-1).payload.accountIdentity.subject, calls[0].payload.accountIdentity.subject);
  runInContext(`{ ${presenceSource}\nglobalThis.watchdogPayload = presencePayload; }`, context);
  assert.equal(context.watchdogPayload.accountIdentity.subject, calls.at(-1).payload.accountIdentity.subject);
  assert.equal(identityReads.length, 2, "a new watchdog stamp uses the refreshed cache without reading");
});
