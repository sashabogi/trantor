#!/usr/bin/env node
// #19113, finding 5 of #19281 and finding 3 of #19284, finding 1 of #19300: `trantor machine
// keeper` is the owner's own command. Every agent session — a seat, an orchestrator, any CLI's
// session — is refused before any key is even looked at: the owner key lying on this computer
// changes nothing. Only a person's own terminal, or the app, reads or changes the keeper. The
// marker list is the one lib/launch-env.mjs shares with lib/new-start.mjs, plus the relay and
// crew marks — one list, so the next CLI's session variable is added once.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AGENT_MARKS } from "../../lib/launch-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(ROOT, "bin/machine.mjs");

// Every marker the command refuses on, blanked in the base env: the test runner itself often IS
// an agent session, and the "allowed" cases below must see none of them.
const AGENT_MARKERS = [...AGENT_MARKS, "RELAY_SESSION", "RELAY_AGENT", "CREW_PERSONA"];

const run = (env, ...args) => {
  const bus = mkdtempSync(join(tmpdir(), "trantor-keeper-cli-"));
  mkdirSync(join(bus, "keys"));
  const clean = Object.fromEntries(AGENT_MARKERS.map(name => [name, ""]));
  return spawnSync(process.execPath, [CLI, "keeper", ...args], {
    encoding: "utf8",
    env: {
      ...process.env, HOME: bus, AGENT_BUS_DIR: bus, RELAY_DATA_DIR: bus,
      TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "none",
      ...clean, ...env,
    },
  });
};

test("an agent session cannot read or change the keeper", () => {
  const sessions = [
    { RELAY_SESSION: "codex:demo", RELAY_AGENT: "codex" },
    { TRANTOR_SEAT: "codex" },
    { TRANTOR_ORCH: "trantor" },
    { CLAUDECODE: "1" },
    { CODEX_THREAD_ID: "0192beef-0000-4000-8000-cafe0000dead" },
    { KIMI_SESSION_ID: "kimi-30:trantor" },
    { KIMI_CODE_SESSION_ID: "ksession-1" },
    { RELAY_AGENT: "gemini" },
    { CREW_PERSONA: "codex" },
  ];
  for (const env of sessions) {
    for (const args of [[], ["--json"], ["on"], ["advise"], ["off"]]) {
      const r = run(env, ...args);
      assert.equal(r.status, 1, `${JSON.stringify(env)} keeper ${args}: refused`);
      assert.match(r.stdout, /the owner's own command/);
      assert.doesNotMatch(r.stdout, /"mode"/, "the mode is neither read nor changed");
    }
  }
});

test("the refusal list is the shared AGENT_MARKS list plus the relay and crew marks", () => {
  assert.ok(AGENT_MARKS.includes("KIMI_CODE_SESSION_ID"), "the shared list carries the Kimi Code session mark");
  for (const name of AGENT_MARKS) {
    const r = run({ [name]: "x" }, "on");
    assert.equal(r.status, 1, `${name} alone refuses the keeper`);
    assert.match(r.stdout, /the owner's own command/, `${name} is refused by the session check, not by a later failure`);
  }
});

test("a person's own terminal is not refused by the session check", () => {
  // No marker set: the command proceeds past the session check and fails on the missing hub/key
  // instead — the refusal, if any, was not the session check.
  const r = run({ RELAY_URL: "http://127.0.0.1:9", CREW_HUB: "http://127.0.0.1:9" });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stdout, /the owner's own command/);
});

test("the refusal happens before the hub is touched", () => {
  // No hub answers on this address; the refusal must come from the command itself, instantly.
  const r = run({ RELAY_SESSION: "codex:demo", RELAY_URL: "http://127.0.0.1:9", CREW_HUB: "http://127.0.0.1:9" }, "on");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /the owner's own command/);
});
