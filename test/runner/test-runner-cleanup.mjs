#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { killRunner, spawnRunner } from "../lib/runner-process.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const HELPER = fileURLToPath(new URL("../lib/runner-process.mjs", import.meta.url));

async function waitFor(condition, message) {
  const deadline = Date.now() + 10000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

test("terminating a drill mid-run kills its detached runner group", async t => {
  const work = fs.mkdtempSync(join(tmpdir(), "tt-cleanup-signal-"));
  const runnerPath = join(work, "runner.mjs");
  const drillPath = join(work, "drill.mjs");
  fs.writeFileSync(runnerPath, "setInterval(() => {}, 1000);\n");
  fs.writeFileSync(drillPath, `import { spawnRunner } from ${JSON.stringify(HELPER)};
const runner = spawnRunner([${JSON.stringify(runnerPath)}], { stdio: "ignore" });
console.log(runner.pid);
setInterval(() => {}, 1000);
`);
  const drill = spawn(process.execPath, [drillPath], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => {
    try { drill.kill("SIGKILL"); } catch {}
    fs.rmSync(work, { recursive: true, force: true });
  });
  let output = "";
  drill.stdout.on("data", chunk => { output += chunk; });
  await waitFor(() => output.trim().length > 0, "fixture drill did not start its runner");
  const runnerPid = Number(output.trim());
  assert.ok(runnerPid > 0);
  assert.equal(alive(runnerPid), true);

  drill.kill("SIGTERM");
  await waitFor(() => drill.exitCode !== null || drill.signalCode !== null, "fixture drill did not exit");
  assert.equal(drill.exitCode, 143);
  await waitFor(() => !alive(runnerPid), "detached runner survived the drill's SIGTERM");
});

test("a test-sandbox runner exits after its hub stays unreachable", async t => {
  const work = fs.mkdtempSync(join(tmpdir(), "tt-cleanup-outage-"));
  const home = join(work, "home");
  const fakebin = join(work, "bin");
  fs.mkdirSync(join(home, ".agent-bus"), { recursive: true });
  fs.mkdirSync(fakebin, { recursive: true });
  fs.writeFileSync(join(fakebin, "codex"), `#!/bin/sh
echo "The fixture kickoff answered with enough substantive output to finish without any work."
exit 0
`, { mode: 0o755 });
  const runner = spawnRunner([join(ROOT, "bin/crew-runner.mjs"), "codex", work], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...drillEnv(), HOME: home, PATH: `${fakebin}:${process.env.PATH}`,
      RELAY_URL: "http://127.0.0.1:1", RELAY_AGENT: "codex", RELAY_PROJECT: "tt-cleanup-outage",
      TRANTOR_TEST_HUB_DEAD_AFTER_MS: "250", CREW_KICKOFF: "answer and end",
    },
  });
  t.after(() => {
    killRunner(runner);
    fs.rmSync(work, { recursive: true, force: true });
  });
  await waitFor(() => runner.exitCode !== null || runner.signalCode !== null, "runner did not exit after its dead-hub bound");
  assert.equal(runner.exitCode, 0, "dead test hub must cause a clean bounded runner exit");
});
