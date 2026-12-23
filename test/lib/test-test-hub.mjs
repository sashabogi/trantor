import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ended, eventually } from "./waits.mjs";

const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

test("a suite that dies before stop() leaves no hub running", async () => {
  const dir = mkdtempSync(join(tmpdir(), "test-hub-"));
  const script = `const { startTestHub } = await import(${JSON.stringify(new URL("./test-hub.mjs", import.meta.url).href)});
const hub = await startTestHub({ dir: process.argv[1] });
process.stdout.write("pid " + hub.proc.pid + "\\n");
throw new Error("the suite failed");`;
  const suite = spawn(process.execPath, ["--input-type=module", "-e", script, dir], { cwd: fileURLToPath(new URL("../..", import.meta.url)), stdio: ["ignore", "pipe", "ignore"] });
  let out = "", pid = 0;
  suite.stdout.on("data", chunk => { out += chunk; });
  try {
    assert.equal(await ended(suite), 1);
    pid = Number(/pid (\d+)/.exec(out)?.[1]);
    assert.ok(pid, "the hub started");
    await eventually(() => !alive(pid), "the hub of the dead suite to end");
  } finally {
    if (pid && alive(pid)) process.kill(pid, "SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});
