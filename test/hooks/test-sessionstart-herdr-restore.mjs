#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "sessionstart-herdr-restore-"));
const projectDir = join(work, "project");
const bus = join(work, "bus");
const fakebin = join(work, "bin");
const calls = join(work, "herdr-calls.log");
mkdirSync(projectDir, { recursive: true });
mkdirSync(bus, { recursive: true });
mkdirSync(fakebin, { recursive: true });
writeFileSync(join(fakebin, "herdr"), `#!/bin/sh
printf '%s\\n' "$*" >> "$HERDR_CALLS"
if [ "$1" = agent ] && [ "$2" = list ]; then
  printf '{"result":{"agents":[{"pane_id":"w1:p1","agent_session":{"value":"%s"}}]}}\\n' "$HERDR_STORED_SESSION"
fi
`, { mode: 0o755 });
const hubDir = join(work, "hub");
mkdirSync(hubDir, { recursive: true });
const hub = await startTestHub({ dir: hubDir, env: { RELAY_HOST: "127.0.0.1" } });

function runHook(source, storedSession, sessionId = "live-session") {
  writeFileSync(calls, "");
  const result = spawnSync(process.execPath, ["hooks/sessionstart.mjs"], {
    cwd: ROOT,
    input: JSON.stringify({ source, session_id: sessionId, cwd: projectDir }),
    encoding: "utf8",
    timeout: 20000,
    env: {
      ...drillEnv(),
      HOME: work,
      AGENT_BUS_DIR: bus,
      CLAUDE_PROJECT_DIR: projectDir,
      RELAY_PROJECT: "trantor",
      RELAY_SESSION: "probe:trantor",
      RELAY_URL: hub.base,
      TRANTOR_ORCH: "trantor",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      HERDR_CALLS: calls,
      HERDR_STORED_SESSION: storedSession,
      PATH: `${fakebin}:${process.env.PATH}`,
      TRANTOR_NO_UPDATE_CHECK: "1",
      TRANTOR_NO_BALANCE_CHECK: "1",
    },
  });
  assert.equal(result.status, 0, result.stderr);
  return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
}

try {
  const restored = runHook("startup", "stale-session");
  assert.ok(restored.includes("pane report-agent w1:p1 --source crew --agent claude --state idle --agent-session-id live-session -- claude --resume live-session"), restored.join("\n"));
  assert.match(readFileSync(join(bus, "orch-sessions.txt"), "utf8"), /^trantor\tlive-session$/m);

  const current = runHook("startup", "live-session");
  assert.ok(current.every(line => !line.startsWith("pane report-agent")), current.join("\n"));

  const resumed = runHook("resume", "stale-session");
  assert.ok(resumed.every(line => !line.startsWith("pane report-agent")), resumed.join("\n"));
  console.log("sessionstart herdr restore: 3 passed");
} finally {
  await hub.stop();
  rmSync(work, { recursive: true, force: true });
}
