import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadOrCreate } from "../../lib/identity.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

writeFileSync(join(process.env.AGENT_BUS_DIR, "config.json"), JSON.stringify({ ownerIdentity: "registration-operator" }));
const { registerDutySeat } = await import("../../bin/duty.mjs");

test("duty appointment uses the configured owner while the duty key stays write-only", { timeout: 30000 }, async () => {
  const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  const owner = loadOrCreate("registration-operator", "human");
  const duty = loadOrCreate("claude:trantor-duty", "agent");
  const post = (identity, path, payload) => sfetchJson(hub.base + path, { identity, payload });
  try {
    for (const [identity, role] of [[owner, "owner"], [duty, "write"]]) {
      assert.equal((await post(identity, "/enroll", { name: identity.name, kind: identity.kind, scopes: [{ project: "*", role }] })).status, 200);
    }
    for (const session of [duty.name, ""]) {
      assert.equal((await post(duty, "/overseer/duty", { session })).status, 403);
    }
    assert.equal(await registerDutySeat(hub.base, duty.name), true);
    const status = () => sfetchJson(hub.base + "/overseer/status", { identity: owner, method: "GET" }).then(r => r.json());
    assert.equal((await status()).dutySession, duty.name);
    assert.equal((await post(duty, "/overseer/duty", { session: "" })).status, 403);
    assert.equal(await registerDutySeat(hub.base, ""), true);
    assert.equal((await status()).dutySession, "");
  } finally {
    await hub.stop();
  }
});
