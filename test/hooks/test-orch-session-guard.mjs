#!/usr/bin/env node
// #19157: which start may take over the orchestrator's row in orch-sessions.txt. The real hook runs in every case.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { keepsRecord, paneSession, runningAbove } from "../../lib/orch-session-guard.mjs";
import { readOrchSessionRecord } from "../../lib/project.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "orch-session-guard-"));
mkdirSync(join(root, "hub"));
const hub = await startTestHub({ dir: join(root, "hub"), env: { RELAY_HOST: "127.0.0.1" } });
after(async () => { await hub.stop?.(); rmSync(root, { recursive: true, force: true }); });

/** A project whose orchestrator "living" has a transcript. Claude's list says this test process runs `running`. */
function world({ running, reported = "living" }) {
  const work = mkdtempSync(join(root, "case-"));
  const at = name => join(work, name);
  for (const dir of ["project", "bus", "bin", ".claude/sessions", ".claude/shell-snapshots"]) mkdirSync(at(dir), { recursive: true });
  const transcript = id => at(`project/${id}.jsonl`);
  writeFileSync(transcript("living"), "{}\n");
  writeFileSync(at("bus/orch-sessions.txt"), `demo\tliving\tclaude\t${transcript("living")}\n`);
  if (running) writeFileSync(at(`.claude/sessions/${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: running }));
  const agents = JSON.stringify({ result: { agents: [{ pane_id: "w1:p1", agent: "claude", agent_session: { kind: "id", value: reported } }] } });
  writeFileSync(at("bin/herdr"), `#!/bin/sh\n[ "$1 $2" = "agent list" ] && printf '%s\\n' '${agents}'\nexit 0\n`, { mode: 0o755 });
  const start = async ({ id, source, byHand = false }) => {
    const hook = join(ROOT, "hooks/sessionstart.mjs");
    const [command, args] = byHand
      ? ["/bin/bash", ["-c", `source ${at(".claude/shell-snapshots/snapshot-bash-1.sh")} 2>/dev/null || true && eval '"$0" "$1"; true'`, process.execPath, hook]]
      : [process.execPath, [hook]];
    const env = { ...drillEnv(), HOME: work, AGENT_BUS_DIR: at("bus"), CLAUDE_PROJECT_DIR: at("project"), RELAY_PROJECT: "demo", RELAY_SESSION: "probe:demo",
      RELAY_HOST_ID: "guard-host", RELAY_URL: hub.base, TRANTOR_ORCH: "demo", HERDR_ENV: "1", HERDR_PANE_ID: "w1:p1", HERDR_SOCKET_PATH: at("none.sock"),
      PATH: `${at("bin")}:${process.env.PATH}`, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_BALANCE_CHECK: "1", TRANTOR_ORCHESTRATION_FILE: "" };
    delete env.CLAUDE_CONFIG_DIR;
    const child = spawn(command, args, { cwd: ROOT, stdio: ["pipe", "pipe", "pipe"], env });
    let stderr = "";
    child.stdout.resume();
    child.stderr.on("data", chunk => { stderr += chunk; });
    const deadline = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.stdin.end(JSON.stringify({ source, session_id: id, transcript_path: transcript(id), cwd: at("project") }));
    const status = await new Promise(resolve => child.on("close", resolve));
    clearTimeout(deadline);
    assert.equal(status, 0, stderr);
    const log = existsSync(at("bus/orch-sessions.log")) ? readFileSync(at("bus/orch-sessions.log"), "utf8") : "";
    return { record: readOrchSessionRecord("demo", at("bus/orch-sessions.txt")).id, stderr, log };
  };
  return { start, transcript };
}

for (const source of ["startup", "clear", "resume"]) {
  test(`a hook run by hand (${source}) leaves the living session in place and says so`, async () => {
    const { record, stderr, log } = await world({ running: "living" }).start({ id: "preview-1", source, byHand: true });
    assert.equal(record, "living");
    assert.match(stderr, /demo keeps orchestrator session living: preview-1 has no transcript, and it was run from inside a session/);
    assert.match(log, /\tdemo\tliving\tpreview-1\torch-pane-start-refused\n$/);
  });
}

test("a script started by the living session, without its Bash tool, leaves it in place too", async () => {
  assert.equal((await world({ running: "living" }).start({ id: "preview-1", source: "startup" })).record, "living");
});

test("a normal start takes over in its first second, while the pane still reports the session before it", async () => {
  assert.equal((await world({ running: "fresh" }).start({ id: "fresh", source: "startup" })).record, "fresh");
});

test("a start that is not on Claude's list yet takes over", () => {
  const work = world({ running: "" });
  const rows = { 40: { ppid: 30, command: "/bin/sh -c node hooks/sessionstart.mjs" }, 30: { ppid: 20, command: "claude --resume" }, 20: { ppid: 1, command: "zsh" } };
  const above = () => runningAbove({ from: 40, row: at => rows[at] ?? null, configDir: join(root, "nowhere") });
  assert.deepEqual(above(), { sessionId: "", toolShell: false });
  assert.equal(keepsRecord({ previous: { id: "living", transcriptPath: work.transcript("living") }, id: "fresh", transcriptPath: work.transcript("fresh"), source: "startup" },
    { above, reported: () => "living" }), "");
});

test("a Claude that was started from another one's Bash tool is a start of its own", () => {
  const rows = { 50: { ppid: 40, command: "claude" }, 40: { ppid: 30, command: "/bin/zsh -c source /u/.claude/shell-snapshots/snapshot-zsh-1.sh && eval 'claude'" }, 30: { ppid: 1, command: "claude" } };
  assert.deepEqual(runningAbove({ from: 50, row: at => rows[at] ?? null, configDir: join(root, "nowhere") }), { sessionId: "", toolShell: false });
  assert.deepEqual(runningAbove({ from: 40, row: at => rows[at] ?? null, configDir: join(root, "nowhere") }), { sessionId: "", toolShell: true });
});

test("/clear takes over, also when Claude's list and the pane learn it later", async () => {
  assert.equal((await world({ running: "living" }).start({ id: "cleared", source: "clear" })).record, "cleared");
});

test("resuming another conversation takes over: it has a transcript", async () => {
  const work = world({ running: "living" });
  writeFileSync(work.transcript("older"), "{}\n");
  assert.equal((await work.start({ id: "older", source: "resume" })).record, "older");
});

test("a handoff's successor takes over from the session that wrote it", async () => {
  const { record, log } = await world({ running: "successor", reported: "living" }).start({ id: "successor", source: "startup" });
  assert.equal(record, "successor");
  assert.match(log, /\tliving\tsuccessor\torch-pane-start\n$/);
});

test("an id the pane itself reports is never refused, and a record without a transcript protects nothing", () => {
  const work = world({ running: "" });
  const ask = (previous, reported) => keepsRecord({ previous: { id: previous, transcriptPath: work.transcript(previous) }, id: "new", transcriptPath: work.transcript("new"), source: "startup" },
    { above: () => ({ sessionId: "living", toolShell: true }), reported: () => reported });
  assert.equal(ask("living", "new"), "");
  assert.equal(ask("never-written", "living"), "");
  assert.notEqual(ask("living", "living"), "");
  assert.notEqual(ask("living", ""), "", "a pane nobody can ask does not make it a start");
});

test("a pane two agents claim reports nothing", () => {
  const run = agents => () => ({ status: 0, stdout: JSON.stringify({ result: { agents } }) });
  const one = { pane_id: "w1:p1", agent_session: { value: "a" } };
  assert.equal(paneSession("w1:p1", run([one])), "a");
  assert.equal(paneSession("w1:p1", run([one, one])), "");
  assert.equal(paneSession("w1:p1", () => ({ status: 1, stdout: "" })), "");
});
