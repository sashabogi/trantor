// #16072: a missing runner dependency must explain the failure, not fake 30 delivery regressions.
import { drillEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("no-delivery drill reports a runner import failure immediately", () => {
  const root = mkdtempSync(join(tmpdir(), "no-delivery-startup-"));
  try {
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "crew-runner.mjs"), 'import "fixture-missing-runner-dependency";\n');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL("./test-no-delivery.mjs", import.meta.url))], {
      cwd: root, env: drillEnv(), encoding: "utf8", timeout: 8000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /runner exited before terminal evidence \(exit=1, signal=null\)/);
    assert.match(result.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.match(result.stderr, /fixture-missing-runner-dependency/);
    assert.doesNotMatch(result.stdout, /FAIL.*no-delivery contract/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
