#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { whileRunning, stopRunner } from "../lib/drill-waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const home = mkdtempSync(join(tmpdir(), "trantor-restart-status-"));
const project = "restart-status";
const session = `codex:${project}`;
const hub = await startTestHub({ dir: join(home, "hub") });
let runner;
let stderr = "";
const get = async path => (await fetch(hub.base + path)).json();

try {
  runner = spawn(process.execPath, [join(ROOT, "bin/crew-runner.mjs"), "codex", home], {
    cwd: ROOT,
    env: drillEnv({
      HOME: home,
      RELAY_URL: hub.base,
      RELAY_PROJECT: project,
      RELAY_AGENT: "codex",
      CREW_RELEASE_STATE: JSON.stringify({ cursor: 0, turn: 4, lastTurnAt: Date.now() }),
      TRANTOR_NO_UPDATE_CHECK: "1",
    }),
    stdio: ["ignore", "ignore", "pipe"],
  });
  runner.stderr.on("data", chunk => { stderr += chunk; });

  await whileRunning(runner, async () => {
    const { messages } = await get("/recent?limit=100");
    return messages.some(message => message.from === session && message.text.includes("ready for a contract"));
  }, "the ready broadcast", () => stderr);

  const current = await whileRunning(runner, async () => {
    const { peers } = await get(`/peers?project=${project}`);
    const row = peers.find(candidate => candidate.session === session);
    if (row?.status !== "idle" || row.phase !== "idle") throw new Error(`the peer row is ${JSON.stringify(row)}`);
    return row;
  }, "an idle peer row", () => stderr);
  assert.equal(current.phaseSince > 0, true);
  console.log("PASS restarted idle runner reports idle status and phase on /peers");
} finally {
  if (runner) await stopRunner(runner);
  await hub.stop();
  rmSync(home, { recursive: true, force: true });
}
