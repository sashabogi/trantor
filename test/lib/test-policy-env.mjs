import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "./test-hub.mjs";

const policy = "/some/policy.json";

test("drill children drop inherited policy but accept deliberate fixtures", () => {
  process.env.TRANTOR_ORCHESTRATION_FILE = policy;
  try {
    assert.equal(drillEnv().TRANTOR_ORCHESTRATION_FILE, undefined);
    assert.equal(drillEnv({ TRANTOR_ORCHESTRATION_FILE: "fixture.json" }).TRANTOR_ORCHESTRATION_FILE, "fixture.json");
  } finally { delete process.env.TRANTOR_ORCHESTRATION_FILE; }
});

test("standalone test isolation strips policy for children using process.env", () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    'import "./test/isolate-bus.mjs"; if (process.env.TRANTOR_ORCHESTRATION_FILE) process.exit(1);'],
  { env: { ...drillEnv(), TRANTOR_ORCHESTRATION_FILE: policy }, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("test hub boots with authentication off under an inherited live policy", async () => {
  const dir = mkdtempSync(join(tmpdir(), "policy-hub-"));
  const fixture = join(dir, "orchestration.json");
  writeFileSync(fixture, JSON.stringify({ projects: { demo: {
    enabled: true, hub: "http://127.0.0.1", mode: "ask", concurrency: 1,
    hosts: ["primary", "standby"].map((machine, i) => ({ machine, session: `${machine}:demo`,
      pubkey: String(i).repeat(64), checkout: dir, agent: "codex" })),
  } } }));
  process.env.TRANTOR_ORCHESTRATION_FILE = fixture;
  let hub;
  try {
    // A deliberate policy must still reach the hub and reproduce the original refusal.
    await assert.rejects(startTestHub({ dir, env: { TRANTOR_ORCHESTRATION_FILE: fixture } }),
      /Orchestrator leases require enforced authentication/);
    hub = await startTestHub({ dir });
    assert.equal((await fetch(`${hub.base}/health`)).status, 200);
    assert.doesNotMatch(hub.stderr, /Orchestrator leases require enforced authentication/);
  } finally {
    delete process.env.TRANTOR_ORCHESTRATION_FILE;
    await hub?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
