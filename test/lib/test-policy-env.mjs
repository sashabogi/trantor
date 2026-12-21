import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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
  process.env.TRANTOR_ORCHESTRATION_FILE = policy;
  let hub;
  try {
    hub = await startTestHub();
    assert.equal((await fetch(`${hub.base}/health`)).status, 200);
    assert.doesNotMatch(hub.stderr, /Orchestrator leases require enforced authentication/);
  } finally {
    delete process.env.TRANTOR_ORCHESTRATION_FILE;
    await hub?.stop();
  }
});
