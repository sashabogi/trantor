import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { endProcessesNaming } from "./end-named.mjs";
import { ended } from "./waits.mjs";

test("a detached helper that names the suite's folder is ended, and nothing else", async () => {
  const dir = mkdtempSync(join(tmpdir(), "end-named-"));
  const idle = arg => spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", arg], { detached: true, stdio: "ignore" });
  const helper = idle(join(dir, "stamp")), other = idle("unrelated");
  try {
    assert.deepEqual(endProcessesNaming(dir), [helper.pid]);
    await ended(helper);
    assert.equal(other.exitCode, null);
  } finally {
    other.kill("SIGKILL");
    helper.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
