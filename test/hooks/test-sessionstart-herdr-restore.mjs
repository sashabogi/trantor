#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { readOrchSessionRecord } from "../../lib/project.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const work = mkdtempSync(join(tmpdir(), "sessionstart-herdr-restore-"));
const projectDir = join(work, "project");
const bus = join(work, "bus");
const fakebin = join(work, "bin");
const calls = join(work, "herdr-calls.log");
const sessionState = join(work, "herdr-session");
// a unix socket path over 104 bytes is truncated on macOS (on CI it truncated to `work` itself)
const socketPath = relative(ROOT, join(work, "herdr.sock"));
mkdirSync(projectDir, { recursive: true });
mkdirSync(bus, { recursive: true });
mkdirSync(fakebin, { recursive: true });
writeFileSync(join(fakebin, "herdr"), `#!/bin/sh
printf '%s\\n' "$*" >> "$HERDR_CALLS"
STORED=$(cat "$HERDR_STATE")
if [ "$1" = pane ] && [ "$2" = process-info ]; then
  printf '{"result":{"process_info":{"foreground_process_group_id":%s,"foreground_processes":[{"pid":%s,"name":"claude"}]}}}\\n' "$PANE_OWNER_PID" "$PANE_OWNER_PID"
fi
if [ "$1" = agent ] && [ "$2" = list ]; then
  printf '{"result":{"agents":[{"pane_id":"w1:p1","agent_session":{"value":"%s"}}]}}\\n' "$STORED"
fi
if [ "$1" = agent ] && [ "$2" = get ]; then
  printf '{"result":{"agent":{"pane_id":"w1:p1","agent_session":{"value":"%s"}}}}\\n' "$STORED"
fi
`, { mode: 0o755 });

const reports = [];
const reportWires = [];
const sockets = new Set();
const herdr = createServer(socket => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));
  let input = "";
  socket.on("data", chunk => {
    input += String(chunk);
    if (!input.includes("\n")) return;
    reportWires.push(input.trim());
    reports.push(JSON.parse(input.trim()));
    writeFileSync(sessionState, reports.at(-1).params.agent_session_id);
    socket.write('{"result":{"type":"ok"}}\n');
  });
});
await new Promise(resolve => herdr.listen(socketPath, resolve));
const hubDir = join(work, "hub");
mkdirSync(hubDir, { recursive: true });
const hub = await startTestHub({ dir: hubDir, env: { RELAY_HOST: "127.0.0.1" } });

async function runHook(source, storedSession, sessionId = "live-session", ownerSession = sessionId) {
  const registry = join(work, ".claude", "sessions");
  mkdirSync(registry, { recursive: true });
  writeFileSync(join(registry, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: ownerSession }));
  writeFileSync(calls, "");
  writeFileSync(sessionState, storedSession);
  reports.length = 0;
  reportWires.length = 0;
  const transcriptPath = join(work, `${sessionId}.jsonl`);
  const child = spawn(process.execPath, [join(ROOT, "hooks/sessionstart.mjs")], {
    cwd: ROOT,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...drillEnv(),
      HOME: work,
      AGENT_BUS_DIR: bus,
      CLAUDE_PROJECT_DIR: projectDir,
      RELAY_PROJECT: "trantor",
      RELAY_SESSION: "probe:trantor",
      RELAY_HOST_ID: "restore-host",
      RELAY_URL: hub.base,
      TRANTOR_ORCH: "trantor",
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      HERDR_SOCKET_PATH: socketPath,
      HERDR_CALLS: calls,
      HERDR_STATE: sessionState,
      PANE_OWNER_PID: String(process.pid),
      PATH: `${fakebin}:${process.env.PATH}`,
      TRANTOR_NO_UPDATE_CHECK: "1",
      TRANTOR_NO_BALANCE_CHECK: "1",
      TRANTOR_ORCHESTRATION_FILE: "",
    },
  });
  let stdout = "", stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 20000);
  child.stdin.end(JSON.stringify({ source, session_id: sessionId, transcript_path: transcriptPath, cwd: projectDir }));
  const status = await new Promise(resolve => child.on("close", resolve));
  clearTimeout(deadline);
  assert.equal(status, 0, stderr || stdout);
  return { calls: readFileSync(calls, "utf8").trim().split("\n").filter(Boolean), reports: reports.map(x => x), wires: [...reportWires] };
}

// A restored Claude must also clear the prior provider's session and orchestrator binding.
const strip = ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_SESSION_ID", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_EXECPATH", "CLAUDE_PID", "TRANTOR_SEAT", "RELAY_AGENT",
  "CODEX_THREAD_ID", "KIMI_SESSION_ID", "KIMI_CODE_SESSION_ID", "TRANTOR_ORCH_BINDING"];
const resumePrefix = ["env", ...strip.flatMap(name => ["-u", name]),
  "RELAY_AGENT=", "TRANTOR_SEAT=", `CLAUDE_PROJECT_DIR=${projectDir}`,
  "RELAY_SESSION=restore-host:trantor", "RELAY_PROJECT=trantor", `RELAY_URL=${hub.base}`,
  "TRANTOR_ORCHESTRATION_FILE=", "TRANTOR_ORCH=trantor", "claude"];
try {
  const foreign = await runHook("startup", "real-orchestrator", "fake-drill-session", "real-orchestrator");
  assert.equal(foreign.reports.length, 0, "child shell must not replace the foreground owner's session");
  assert.equal(readFileSync(sessionState, "utf8"), "real-orchestrator");
  writeFileSync(join(bus, "orch-sessions.txt"), "trantor\tprior-codex\tcodex\t/prior-rollout.jsonl\n");
  const restored = await runHook("startup", "stale-session");
  assert.equal(restored.reports.length, 1);
  assert.ok(restored.calls.every(line => !line.startsWith("pane report-agent")), restored.calls.join("\n"));
  const request = restored.reports[0];
  assert.equal(request.method, "pane.report_agent_session");
  const wireSeq = /"seq":(\d+)/.exec(restored.wires[0])?.[1];
  assert.ok(wireSeq && BigInt(wireSeq) > (BigInt(Date.now()) - 1000n) * 1_000_000n, restored.wires[0]);
  assert.ok(!restored.wires[0].includes('"seq":"'), "the wire seq is a bare integer");
  assert.ok(restored.calls.includes("agent get w1:p1"), "the hook verifies the binding after the report");
  assert.deepEqual(request.params, {
    pane_id: "w1:p1", source: "herdr:claude", agent: "claude", seq: request.params.seq,
    agent_session_id: "live-session", session_start_source: "resume",
    resume_argv: [...resumePrefix,
      "--permission-mode", "default", "--resume", "live-session"],
    agent_session_path: join(work, "live-session.jsonl"),
  });
  assert.ok(Number.isFinite(request.params.seq));
  assert.deepEqual(readOrchSessionRecord("trantor", join(bus, "orch-sessions.txt")), {
    id: "live-session", agent: "claude", transcriptPath: join(work, "live-session.jsonl"),
  });

  const current = await runHook("startup", "live-session");
  assert.equal(current.reports.length, 0);
  assert.ok(current.calls.every(line => !line.startsWith("pane report-agent")), current.calls.join("\n"));

  const resumed = await runHook("resume", "stale-session");
  assert.equal(resumed.reports.length, 0);

  writeFileSync(join(bus, "autonomy.json"), JSON.stringify({ projects: { trantor: { harness: "bypass" } } }));
  const bypass = await runHook("startup", "stale-session", "bypass-session");
  assert.equal(bypass.reports.length, 1);
  assert.deepEqual(bypass.reports[0].params.resume_argv, [...resumePrefix,
    "--dangerously-skip-permissions", "--resume", "bypass-session"]);
  console.log("sessionstart herdr restore: 5 passed");
} finally {
  await hub.stop();
  for (const socket of sockets) socket.destroy();
  await new Promise(resolve => herdr.close(resolve));
  rmSync(work, { recursive: true, force: true });
}
