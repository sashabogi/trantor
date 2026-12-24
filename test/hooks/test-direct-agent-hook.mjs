// #18106: an orchestrator that starts a coding agent directly is refused. The registered command runs here
// the way Claude Code runs it, shell prefilter and all.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { starts, written } from "./direct-agent-cases.mjs";

const ROOT = resolve(".");
const entries = JSON.parse(readFileSync("hooks/hooks.json", "utf8")).hooks.PreToolUse
  .flatMap(group => group.hooks.map(hook => ({ ...hook, matcher: group.matcher })));
const hook = entries.find(entry => entry.command.includes("direct-agent.mjs"));

const project = join(process.env.TMPDIR, "demo");
mkdirSync(project, { recursive: true });
writeFileSync(join(project, "run2.sh"), "cd /some/dir\ncodex exec resume 01a2 - < BRIEF2.md > run.log 2>&1\necho done\n");

// What Claude Code sends: the transcript path holds "claude", so the prefilter must look past it.
const payload = (command, extra = {}) => JSON.stringify({ session_id: "s", transcript_path: "/Users/x/.claude/projects/demo/s.jsonl",
  cwd: project, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "Run it" }, ...extra });

function fakeNode(t, script) {
  const dir = mkdtempSync(join(process.env.TMPDIR, "direct-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "node"), `#!/bin/sh\ntouch "${dir}/started"\n${script}\n`, { mode: 0o755 });
  return dir;
}

function run(command, { env = {}, extra, bin, shell = "sh", cmd = hook.command } = {}) {
  const started = Date.now();
  const result = spawnSync(shell, ["-c", cmd], { cwd: ROOT, encoding: "utf8", timeout: 30000, input: payload(command, extra),
    env: drillEnv({ TRANTOR_ORCH: "demo", CLAUDE_PROJECT_DIR: project, CLAUDE_PLUGIN_ROOT: ROOT,
      PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH, ...env }) });
  return { ...result, ms: Date.now() - started };
}

const decision = result => {
  assert.equal(result.status, 0, result.stderr);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput ?? null : null;
};

test("the hook is registered for Bash with a time limit", () => {
  assert.equal(hook.matcher, "Bash");
  assert.ok(hook.timeout > 0 && hook.timeout <= 30);
});

test("every known start gets past the shell prefilter", t => {
  const bin = fakeNode(t, "exit 0");
  const all = [...starts, ...written].map(row => row[2]).concat("bin/go", "~/tools/go --now");
  for (const command of all) {
    rmSync(join(bin, "started"), { force: true });
    run(command, { bin });
    assert.ok(existsSync(join(bin, "started")), command);
  }
});

test("a plain command, a seat and a session that is no orchestrator start no node", t => {
  const bin = fakeNode(t, "exit 0");
  for (const shell of ["sh", "bash"]) {
    for (const command of ["git status", "git log --oneline -5", "npm test", "ls -la src"]) {
      assert.deepEqual([run(command, { bin, shell }).status, run(command, { bin, shell }).stdout], [0, ""], command);
    }
    for (const env of [{ TRANTOR_ORCH: "" }, { TRANTOR_SEAT: "codex" }]) run("codex exec x", { bin, shell, env });
  }
  assert.equal(existsSync(join(bin, "started")), false);
});

test("the orchestrator and its helpers are refused, with the way to start a seat", () => {
  for (const extra of [{}, { agent_id: "helper-1", agent_type: "general-purpose" }]) {
    const out = decision(run("codex exec 'build it'", { extra }));
    assert.equal(out.permissionDecision, "deny");
    assert.match(out.permissionDecisionReason, /^Trantor refused this: the command starts codex directly\./);
    assert.match(out.permissionDecisionReason, /no branch, no usage, no card/);
    assert.match(out.permissionDecisionReason, /`trantor up codex`.*relay_send.*starts fresh.*stand alone/);
  }
});

test("a script that starts an agent is refused and named as a script", () => {
  for (const command of ["bash run2.sh", "nohup ./run2.sh > log 2>&1 &"]) {
    assert.match(decision(run(command)).permissionDecisionReason, /a script it runs starts codex directly/, command);
  }
  assert.match(decision(run("opencode run 'x'")).permissionDecisionReason, /`trantor up <name>:<provider>`/);
});

test("seats, other sessions and harmless commands are never refused", () => {
  for (const env of [{ TRANTOR_SEAT: "codex" }, { TRANTOR_ORCH: "" }, { TRANTOR_ORCH: "another" }]) {
    assert.equal(decision(run("codex exec x", { env })), null, JSON.stringify(env));
  }
  assert.equal(decision(run("codex login && claude --version")), null);
});

test("a folder outside the project does not lift the guard", () => {
  const out = decision(run("codex exec x", { extra: { cwd: process.env.TMPDIR } }));
  assert.equal(out.permissionDecision, "deny");
});

test("the directAgents dial warns or allows, per project", t => {
  const bus = process.env.AGENT_BUS_DIR;
  const file = join(bus, "autonomy.json");
  mkdirSync(bus, { recursive: true });
  t.after(() => rmSync(file, { force: true }));
  const set = (defaults, demo) => writeFileSync(file, JSON.stringify({ defaults, projects: demo ? { demo } : {} }));
  set({}, { directAgents: "warn" });
  const warned = decision(run("codex exec x"));
  assert.equal(warned.permissionDecision, undefined);
  assert.match(warned.additionalContext, /^Trantor warning: the command starts codex directly\./);
  set({ directAgents: "allow" });
  assert.equal(decision(run("codex exec x")), null);
  set({ directAgents: "allow" }, { directAgents: "nonsense" });
  assert.equal(decision(run("codex exec x")).permissionDecision, "deny");
});

test("a broken or stuck guard lets the command run", t => {
  assert.deepEqual([run("codex exec x", { bin: fakeNode(t, "exit 2") }).status, 0], [0, 0]);
  const stuck = run("codex exec x", { bin: fakeNode(t, "exec sleep 60") });
  assert.deepEqual([stuck.status, stuck.stdout], [0, ""]);
  assert.ok(stuck.ms < hook.timeout * 500, `${stuck.ms} ms`);
  const garbage = spawnSync(process.execPath, ["hooks/direct-agent.mjs"], { encoding: "utf8", input: "not json", timeout: 30000 });
  assert.deepEqual([garbage.status, garbage.stdout], [0, "{}"]);
});

test("Kimi's orchestrator is refused through the bridge", () => {
  const kimi = JSON.parse(readFileSync("kimi.plugin.json", "utf8")).hooks.find(entry => entry.command.includes("direct-agent.mjs"));
  assert.deepEqual([kimi.event, kimi.matcher], ["PreToolUse", "Bash"]);
  const refused = run("bash run2.sh", { cmd: kimi.command });
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, /starts codex directly.*`trantor up codex`/);
  for (const [command, env] of [["git status", {}], ["codex exec x", { TRANTOR_SEAT: "kimi" }], ["codex --help", {}]]) {
    assert.equal(run(command, { cmd: kimi.command, env }).status, 0, command);
  }
});
