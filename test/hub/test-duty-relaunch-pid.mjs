#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const work = mkdtempSync(join(tmpdir(), "duty-relaunch-pid-"));
try {
  const bus = join(work, "bus");
  const fakebin = join(work, "bin");
  mkdirSync(bus, { recursive: true });
  mkdirSync(fakebin, { recursive: true });
  process.env.AGENT_BUS_DIR = bus;
  const { launcherBody } = await import("../../bin/duty.mjs");

  const fakeNode = join(fakebin, "node");
  const fakeNodeCalls = join(work, "fake-node-calls");
  writeFileSync(fakeNode, "#!/bin/sh\nprintf '%s' \"$$\" > \"$FAKE_NODE_CALLS\"\n", { mode: 0o755 });
  const launcher = join(bus, "duty-launch.sh");
  writeFileSync(launcher, launcherBody({ PATH: `${fakebin}:/usr/bin:/bin` }), { mode: 0o700 });
  const pidfile = join(bus, "duty.pid");
  writeFileSync(pidfile, "999999");

  const run = spawnSync("/bin/bash", [launcher], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, TRANTOR_NODE_BIN: fakeNode, FAKE_NODE_CALLS: fakeNodeCalls },
  });
  assert.equal(run.status, 0, run.stderr);
  const pid = readFileSync(pidfile, "utf8").trim();
  assert.match(pid, /^\d+$/);
  assert.notEqual(pid, "999999", "a relaunch must replace the pre-reboot pid");
  assert.equal(pid, String(run.pid), "the shell writes its own pid before exec");
  assert.equal(readFileSync(fakeNodeCalls, "utf8"), pid, "exec preserves that pid for the runner");
  console.log("duty relaunch pid: 1 passed");
} finally {
  rmSync(work, { recursive: true, force: true });
}
