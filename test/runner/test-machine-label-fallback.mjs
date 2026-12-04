#!/usr/bin/env node
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";

const source = readFileSync(new URL("../../bin/crew-runner.mjs", import.meta.url), "utf8");
const sourceSlice = (start, end) => {
  const from = source.indexOf(start);
  assert.notEqual(from, -1, `missing source start: ${start}`);
  const to = source.indexOf(end, from);
  assert.notEqual(to, -1, `missing source end: ${end}`);
  return source.slice(from, to);
};

const apiSource = sourceSlice("async function api(path, body) {", "\n// ---- cmux sidebar integration");
const statusSource = sourceSlice("async function registerStatus(status, extra = {}) {", "\n// ---- telling the ASSIGNER");
const presenceSource = sourceSlice("    const presencePayload = {", "\n    writeFileSync(STAMPF");

function runnerContext(machineLabel) {
  const calls = [];
  const context = createContext({
    process: { env: {} }, cli: {}, join: (...parts) => parts.join('/'), homedir: () => '/fixture',
    resolveKeys: env => env, resolveSecrets: () => ({}),
    runnerAccountIdentity: ({ harness }) => ({ provider: harness, subject: null, reason: `subject_unavailable:${harness}` }),
    MACHINE_LABEL: machineLabel,
    hostId: () => "MacBook-Pro-M1",
    HUB: "http://hub.test",
    identity: {},
    signedHeaders: () => ({}),
    AbortSignal,
    fetch: async (url, options) => {
      calls.push({ url, payload: JSON.parse(options.body) });
      return { json: async () => ({}) };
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
  runInContext(apiSource, context);
  runInContext(statusSource, context);
  runInContext(`${presenceSource}\nglobalThis.watchdogPayload = presencePayload;`, context);
  return { calls, context };
}

async function payloads(machineLabel) {
  const { calls, context } = runnerContext(machineLabel);
  await context.api("/register", { session: "claude-3:trantor" });
  await context.registerStatus("idle");
  return {
    apiRegister: calls[0].payload,
    registerStatus: calls[1].payload,
    watchdogPresence: JSON.parse(JSON.stringify(context.watchdogPayload)),
  };
}

test("an unset machine label reports the lowercased host id on all three register payloads", async () => {
  const actual = await payloads("");
  for (const [name, payload] of Object.entries(actual)) {
    assert.equal(payload.machine, "macbook-pro-m1", name);
  }
});

test("a configured machine label overrides the host id on all three register payloads", async () => {
  const actual = await payloads("netcup");
  for (const [name, payload] of Object.entries(actual)) {
    assert.equal(payload.machine, "netcup", name);
  }
});
