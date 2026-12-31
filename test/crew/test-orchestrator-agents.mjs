import { takeoverHandoff, takeoverSession } from "../../lib/handoff-takeover.mjs";
import { completeHandoffRecap } from "../../hooks/lib/handoff-claims.mjs";
import { DatabaseSync } from "node:sqlite";
import { openCodeProvider, openCodeDatabase, openCodeModel, openCodeEnvironment, findOpenCodeSession, appendOpenCodeTranscript, validateOpenCodeTranscript } from "../../lib/orchestrator-opencode.mjs";
import { readProviderTranscript, providerRecapEvidence } from "../../lib/provider-transcripts.mjs";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { orchestratorAdapter, orchestratorIdentityEnv, orchestratorReadiness, processHasOrchestrator,
  codexTranscript, orchestratorSessionsPath, readOrchestratorSession, writeOrchestratorSession,
  readOrchestratorChoice, saveOrchestratorChoice, resolveOrchestratorChoice, runRecordedCodex, runRecordedOpenCode } from "../../lib/orchestrator-agents.mjs";
import { orchestratorCommand, orchestratorResumeArgv, openOrchestrator, paneHasAgent,
  hasPendingHandoff, takeoverSessionId, supersededHandoff } from "../../bin/crew/open.mjs";
import { leaseClient } from "../../lib/orchestration.mjs";
import { readOrchSessionRecord, writeOrchSession } from "../../lib/project.mjs";
import { drillEnv } from "../drill-env.mjs";
import { whileRunning } from "../lib/drill-waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
function fixture(t) {
  mkdirSync(join(ROOT, ".agent-bus-out"), { recursive: true });
  const home = mkdtempSync(join(ROOT, ".agent-bus-out", "orch-agents-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "demo"), bin = join(home, "bin"), bus = join(home, ".agent-bus");
  for (const path of [dir, bin, bus]) mkdirSync(path, { recursive: true });
  mkdirSync(join(dir, "graft", ".graph"), { recursive: true });
  const env = drillEnv({ HOME: home, CODEX_HOME: join(home, ".codex"), AGENT_BUS_DIR: bus,
    RELAY_HOST_ID: "test-host", TRANTOR_ORCHESTRATION_FILE: "", PATH: `${bin}:${process.env.PATH}` });
  return { home, dir, root: ROOT, env, project: "demo", machine: "test-host", permissions: "ask", hub: "http://127.0.0.1:1",
    statePath: join(bus, "crew-windows.txt"), have: { herdr: true }, bin, bus, config: {} };
}
function rollout(ctx, id, { dir = ctx.dir, timestamp = Date.now(), malformed = false } = {}) {
  const parent = join(ctx.env.CODEX_HOME, "sessions", "2026", "12", "20");
  mkdirSync(parent, { recursive: true });
  const path = join(parent, `rollout-fixture-${id}.jsonl`);
  writeFileSync(path, malformed ? "broken\n" : JSON.stringify({ type: "session_meta", timestamp: new Date(timestamp).toISOString(), payload: { id, cwd: dir } }) + "\n");
  return path;
}
const settingsEnv = argv => Object.fromEntries(argv.flatMap((arg, index) => {
  if (arg !== "-c" || !argv[index + 1].startsWith("mcp_servers.relay.env.")) return [];
  const setting = argv[index + 1], at = setting.indexOf("=");
  return [[setting.slice("mcp_servers.relay.env.".length, at), JSON.parse(setting.slice(at + 1))]];
}));

test("Claude launch/resume preserve permission flags and settings-default model", t => {
  const ctx = fixture(t), adapter = orchestratorAdapter();
  assert.deepEqual(adapter.launch({ id: "native", permissions: "ask" }), ["claude", "--permission-mode", "default", "--session-id", "native"]);
  assert.deepEqual(adapter.resume({ id: "native", permissions: "bypass", model: "opus" }),
    ["claude", "--dangerously-skip-permissions", "--model", "opus", "--resume", "native"]);
  assert.match(orchestratorCommand(ctx, "native"), /claude --permission-mode default --session-id native$/);
  const path = adapter.transcript(ctx, "native");
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, "");
  assert.match(orchestratorCommand(ctx, "native"), /claude --permission-mode default --resume native$/);
  ctx.config.codeModeProjects = ["demo"];
  assert.match(orchestratorCommand(ctx, "native"), /TRANTOR_ORCH=demo CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1 claude/);
  assert.ok(orchestratorResumeArgv(ctx, "native").includes("CLAUDE_CODE_EXPERIMENTAL_CODE_MODE=1"));
});

test("Codex explicit full-auto equivalent, resume, and operator model pins", () => {
  const adapter = orchestratorAdapter("codex");
  assert.deepEqual(adapter.launch({ permissions: "ask" }), ["codex", "--ask-for-approval", "on-request", "-c", "check_for_update_on_startup=false"]);
  assert.deepEqual(adapter.resume({ id: "native", model: "picked", permissions: "bypass" }),
    ["codex", "--dangerously-bypass-approvals-and-sandbox", "--model", "picked", "-c", "check_for_update_on_startup=false", "resume", "native"]);
  // #17435: the update picker is a modal herdr reads as blocked, so every launch turns it off
  assert.ok(adapter.launch({ permissions: "ask" }).join(" ").includes("-c check_for_update_on_startup=false"));
  // #17435: bypass must never leave an approval prompt or the network-blocking sandbox in front of hub calls.
  const bypass = adapter.launch({ permissions: "bypass" });
  assert.ok(!bypass.includes("--ask-for-approval") && !bypass.includes("--sandbox"), bypass.join(" "));
  assert.throws(() => orchestratorAdapter("other"), /Unsupported/);
});

test("foreground signatures recognize both agents without accepting similarly named processes", () => {
  for (const agent of ["claude", "codex"]) {
    for (const info of [{ name: agent }, { argv0: `/opt/bin/${agent}` }, { argv: ["node", `/opt/bin/${agent}`, "resume", "id"] }]) {
      assert.equal(processHasOrchestrator({ foreground_processes: [info] }, agent), true);
    }
    assert.equal(processHasOrchestrator({ foreground_processes: [{ name: `${agent}-helper` }] }, agent), false);
    assert.equal(processHasOrchestrator({}, agent), false);
  }
});

test("readiness probes distinguish authentication failure and absent CLI", async () => {
  for (const agent of ["claude", "codex"]) {
    const calls = [];
    assert.equal(await orchestratorReadiness(agent, {}, async (cli, args) => { calls.push([cli, args]); return '{"loggedIn":true}'; }), "ready");
    assert.deepEqual(calls, [[agent, agent === "claude" ? ["auth", "status", "--json"] : ["login", "status"]]]);
    assert.equal(await orchestratorReadiness(agent, {}, async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }), "provider CLI missing");
    assert.equal(await orchestratorReadiness(agent, {}, async () => { throw new Error("signed out"); }), "no provider login");
  }
  assert.equal(await orchestratorReadiness("claude", {}, async () => '{"loggedIn":false}'), "no provider login");
});

test("choices are project scoped; one-off agent/model overrides do not rewrite saved preferences", t => {
  const ctx = fixture(t);
  assert.deepEqual(resolveOrchestratorChoice(ctx), { agent: "claude", model: "" });
  saveOrchestratorChoice(ctx, { agent: "codex", model: "picked" });
  assert.deepEqual(resolveOrchestratorChoice(ctx), { agent: "codex", model: "picked" });
  assert.deepEqual(resolveOrchestratorChoice(ctx, { agent: "claude" }), { agent: "claude", model: "" });
  assert.deepEqual(resolveOrchestratorChoice(ctx, { agent: "codex", model: "one-off" }), { agent: "codex", model: "one-off" });
  assert.deepEqual(readOrchestratorChoice(ctx), { agent: "codex", model: "picked" });
  assert.deepEqual(readOrchestratorChoice({ ...ctx, project: "other" }), { agent: "claude", model: "" });
});

test("session map reads legacy Claude rows and adds agent/transcript without shifting the id", t => {
  const ctx = fixture(t), file = orchestratorSessionsPath(ctx);
  writeFileSync(file, "demo\told\nother\tuntouched\n");
  assert.deepEqual(readOrchestratorSession(ctx), { id: "old", agent: "claude", transcriptPath: "" });
  writeOrchestratorSession(ctx, { id: "new", agent: "codex", transcriptPath: "/a path/rollout.jsonl" });
  assert.deepEqual(readOrchestratorSession(ctx), { id: "new", agent: "codex", transcriptPath: "/a path/rollout.jsonl" });
  assert.match(readFileSync(file, "utf8"), /other\tuntouched\ndemo\tnew\tcodex\t\/a path\/rollout.jsonl\n/);
});

test("canonical Claude rewrites preserve the agent and future columns and update the transcript id", t => {
  const ctx = fixture(t), file = orchestratorSessionsPath(ctx);
  writeFileSync(file, "demo\told\n");
  assert.deepEqual(readOrchSessionRecord("demo", file), { id: "old", agent: "claude", transcriptPath: "" });
  writeFileSync(file, "demo\told\tclaude\t/a path/old.jsonl\tfuture\nother\tkeep\n");
  assert.equal(writeOrchSession("demo", "new", "orch-pane-start", { file }), true);
  assert.deepEqual(readOrchSessionRecord("demo", file), { id: "new", agent: "claude", transcriptPath: "/a path/new.jsonl" });
  assert.match(readFileSync(file, "utf8"), /demo\tnew\tclaude\t\/a path\/new.jsonl\tfuture\n/);
  assert.equal(writeOrchSession("demo", "native", "trantor-open", { file, agent: "codex", transcriptPath: "/rollout-native.jsonl" }), true);
  assert.equal(writeOrchSession("demo", "native", "unknown", { file }), true);
  assert.equal(readOrchSessionRecord("demo", file).agent, "codex");
  const read = spawnSync(process.execPath, ["--input-type=module", "-e", `import {readOrchSession} from ${JSON.stringify(new URL("../../lib/project.mjs", import.meta.url).href)}; console.log(readOrchSession('demo'));`], { env: ctx.env, encoding: "utf8" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout.trim(), "native");
});

test("Codex transcript lookup rejects unrelated, old, malformed, and ambiguous fresh sessions", t => {
  const ctx = fixture(t), now = Date.now();
  const old = rollout(ctx, "old", { timestamp: now - 10000 });
  rollout(ctx, "foreign", { dir: join(ctx.home, "other") });
  rollout(ctx, "bad", { malformed: true });
  const current = rollout(ctx, "current", { timestamp: now });
  assert.deepEqual(codexTranscript(ctx, "current"), { id: "current", transcriptPath: current });
  assert.deepEqual(codexTranscript(ctx, "", now), { id: "current", transcriptPath: current });
  assert.deepEqual(codexTranscript(ctx, "old"), { id: "old", transcriptPath: old });
  rollout(ctx, "twin", { timestamp: now });
  assert.equal(codexTranscript(ctx, "", now), null);
  assert.equal(orchestratorAdapter("codex").transcript(ctx, "missing"), "");
});

test("Codex metadata can include a large instructions field without losing the session id", t => {
  const ctx = fixture(t), path = rollout(ctx, "large");
  const row = JSON.parse(readFileSync(path, "utf8"));
  row.payload.base_instructions = { text: "x".repeat(100000) };
  writeFileSync(path, JSON.stringify(row) + "\n");
  assert.equal(codexTranscript(ctx, "large").id, "large");
});

test("launch pins survive hostile ambient identity and Codex MCP configuration", t => {
  const ctx = fixture(t);
  ctx.agent = "codex";
  ctx.env.TRANTOR_ORCHESTRATION_FILE = join(ctx.home, "policy file.json");
  const pins = orchestratorIdentityEnv(ctx);
  const argv = orchestratorResumeArgv(ctx, "id");
  const effective = { RELAY_AGENT: "codex", RELAY_SESSION: "codex:wrong", RELAY_URL: "http://wrong", TRANTOR_ORCH: "wrong", ...settingsEnv(argv) };
  assert.deepEqual(effective, pins);
  assert.equal(effective.RELAY_SESSION, "test-host:demo");
  assert.equal(effective.TRANTOR_ORCH, "demo");
  assert.equal(effective.RELAY_URL, ctx.hub);
  assert.equal(effective.TRANTOR_ORCHESTRATION_FILE, ctx.env.TRANTOR_ORCHESTRATION_FILE);
  assert.equal(effective.TRANTOR_SEAT, "");
  assert.equal(argv.includes("--model"), false);
  ctx.agent = "claude";
  ctx.model = "model with 'quotes'; $(touch should-never-exist)";
  writeFileSync(join(ctx.bin, "claude"), `#!${process.execPath}\nconsole.log(JSON.stringify({args:process.argv.slice(2), session:process.env.RELAY_SESSION, orch:process.env.TRANTOR_ORCH, seat:process.env.TRANTOR_SEAT}));\n`, { mode: 0o755 });
  const run = spawnSync("/bin/sh", ["-c", orchestratorCommand(ctx, "id")], { env: { ...ctx.env, RELAY_AGENT: "codex", RELAY_SESSION: "wrong", TRANTOR_SEAT: "demo" }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  // #17435: the launch resets alt screen and mouse modes first, so stdout starts with those escapes
  assert.ok(run.stdout.startsWith("\x1b[?1049l"), JSON.stringify(run.stdout.slice(0, 20)));
  const output = JSON.parse(run.stdout.replace(/^(\x1b\[\?\d+[hl])+/, ""));
  assert.deepEqual(output.args, ["--permission-mode", "default", "--model", ctx.model, "--session-id", "id"]);
  assert.equal(output.session, "test-host:demo");
  assert.equal(output.seat, "");
});

test("project orchestration opt-in survives empty pins and validates the selected absolute path", t => {
  const ctx = fixture(t), policy = join(ctx.home, "policy file.json");
  writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ projects: { demo: { orchestrationFile: policy } } }));
  for (const value of [undefined, ""]) {
    if (value === undefined) delete ctx.env.TRANTOR_ORCHESTRATION_FILE;
    else ctx.env.TRANTOR_ORCHESTRATION_FILE = value;
    for (const agent of ["claude", "codex"]) {
      ctx.agent = agent;
      assert.equal(orchestratorIdentityEnv(ctx).TRANTOR_ORCHESTRATION_FILE, policy);
      const argv = orchestratorResumeArgv(ctx, "native");
      assert.ok(argv.includes(`TRANTOR_ORCHESTRATION_FILE=${policy}`));
      if (agent === "codex") assert.equal(settingsEnv(argv).TRANTOR_ORCHESTRATION_FILE, policy);
    }
  }
  assert.equal(orchestratorIdentityEnv({ ...ctx, project: "other" }).TRANTOR_ORCHESTRATION_FILE, "");
  ctx.env.TRANTOR_ORCHESTRATION_FILE = join(ctx.home, "override.json");
  assert.equal(orchestratorIdentityEnv(ctx).TRANTOR_ORCHESTRATION_FILE, ctx.env.TRANTOR_ORCHESTRATION_FILE);
  ctx.env.TRANTOR_ORCHESTRATION_FILE = "relative.json";
  assert.throws(() => orchestratorResumeArgv(ctx, "native"), /absolute/);
  ctx.env.TRANTOR_ORCHESTRATION_FILE = "";
  for (const orchestrationFile of [false, 0, null, "relative.json", "~/policy.json", 42, {}]) {
    writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ projects: { demo: { orchestrationFile } } }));
    assert.throws(() => orchestratorCommand(ctx, ""), /absolute/);
    ctx.env.TRANTOR_ORCHESTRATION_FILE = policy;
    assert.equal(orchestratorIdentityEnv(ctx).TRANTOR_ORCHESTRATION_FILE, policy);
    ctx.env.TRANTOR_ORCHESTRATION_FILE = "";
  }
  for (const projectConfig of [{}, { orchestrationFile: "" }]) {
    writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ projects: { demo: projectConfig } }));
    assert.equal(orchestratorIdentityEnv(ctx).TRANTOR_ORCHESTRATION_FILE, "");
  }
  ctx.env.TRANTOR_ORCHESTRATION_FILE = policy;
  assert.equal(orchestratorIdentityEnv(ctx).TRANTOR_ORCHESTRATION_FILE, policy);
});

test("restore hook context gets its nonempty directory and hub pins from the session environment", t => {
  const ctx = fixture(t);
  const env = { ...ctx.env, CLAUDE_PROJECT_DIR: ctx.dir, RELAY_URL: "http://127.0.0.1:43210" };
  const minimal = { root: ROOT, project: ctx.project, permissions: "ask", env };
  const argv = orchestratorResumeArgv(minimal, "restored");
  assert.ok(argv.includes(`CLAUDE_PROJECT_DIR=${ctx.dir}`));
  assert.ok(argv.includes(`RELAY_URL=${env.RELAY_URL}`));
  assert.ok(argv.includes("RELAY_SESSION=test-host:demo"));
  assert.equal(argv.includes("CLAUDE_PROJECT_DIR="), false);
  assert.equal(argv.includes("RELAY_URL="), false);
  writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ hubs: { demo: "http://127.0.0.1:43211" } }));
  delete env.RELAY_URL;
  const script = `import {orchestratorResumeArgv} from ${JSON.stringify(new URL("../../bin/crew/open.mjs", import.meta.url).href)};
console.log(JSON.stringify(orchestratorResumeArgv({root:${JSON.stringify(ROOT)},project:'demo',permissions:'ask',env:process.env},'restored')));`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(JSON.parse(child.stdout).includes("RELAY_URL=http://127.0.0.1:43211"));
});

function herdrFixture(ctx, agent = "") {
  writeFileSync(ctx.statePath, "demo\therdrws\t__ws__\tw1\n" + "demo\torch\t__orch__\tw1:p1\n");
  const log = join(ctx.home, "herdr-log.jsonl");
  ctx.env.HERDR_TEST_LOG = log;
  ctx.env.HERDR_TEST_AGENT = agent;
  writeFileSync(join(ctx.bin, "herdr"), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
import { readTyped } from ${JSON.stringify(new URL("../lib/typed-line.mjs", import.meta.url).href)};
const args = process.argv.slice(2);
if(args[1]==='run') args[3]=readTyped(args[3]);
appendFileSync(process.env.HERDR_TEST_LOG, JSON.stringify(args)+'\\n');
if(args[1]==='run' && process.env.HERDR_TEST_FAIL_RUN) process.exit(1);
if(args[0]==='workspace') console.log(JSON.stringify({workspaces:[{workspace_id:'w1',label:'trantor:demo'}]}));
else if(args[1]==='process-info') console.log(JSON.stringify({result:{process_info:{foreground_processes:process.env.HERDR_TEST_AGENT?[{name:process.env.HERDR_TEST_AGENT}]:[]}}}));
else console.log('{}');
`, { mode: 0o755 });
  writeFileSync(join(ctx.bin, "codex"), `#!${process.execPath}\nif(process.argv[2]==='--version') console.log('codex-cli 0.177.3'); if(process.argv[2]==='login' && process.env.CODEX_TEST_SIGNED_OUT) process.exit(1);\n`, { mode: 0o755 });
  return () => readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line));
}

test("open hosts Codex in the tracked empty pane and recognizes it on reattach", async t => {
  const ctx = fixture(t), calls = herdrFixture(ctx);
  assert.equal(await openOrchestrator(ctx, ["--agent", "codex", "--model", "picked"]), 0);
  const run = calls().find(args => args[0] === "pane" && args[1] === "run");
  assert.ok(run, "used the existing pane");
  assert.match(run[3], /orchestrator-agents.mjs/);
  assert.match(run[3], /codex --ask-for-approval on-request --model picked/);
  assert.deepEqual(readOrchestratorSession(ctx), { agent: "codex", id: "", transcriptPath: "" });
  writeFileSync(ctx.env.HERDR_TEST_LOG, "");
  ctx.env.HERDR_TEST_AGENT = "codex";
  assert.equal(paneHasAgent(ctx, "w1:p1"), true);
  assert.equal(await openOrchestrator(ctx, []), 0);
  assert.equal(calls().some(args => args[1] === "run"), false);
  // #17435: reattach clears any pinned state and never reports one; herdr's detection owns the status
  assert.equal(calls().find(args => args[1] === "release-agent")[6], "codex");
  assert.equal(calls().some(args => args[1] === "report-agent"), false);
  assert.equal(await openOrchestrator(ctx, ["--agent", "claude"]), 1);
  assert.equal(calls().some(args => args[1] === "run"), false, "never types a launch into a live agent");
});

test("an open cut off while the agent starts is found by the next open (#16846)", async t => {
  const ctx = fixture(t);
  const log = join(ctx.home, "herdr-log.jsonl"), started = join(ctx.home, "started");
  // herdr starts the agent, and the open that asked for it dies before it hears so.
  writeFileSync(join(ctx.bin, "herdr"), `#!${process.execPath}
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2), started = ${JSON.stringify(started)};
appendFileSync(${JSON.stringify(log)}, JSON.stringify(args)+'\\n');
const say = value => console.log(JSON.stringify(value));
if (args[0]==='workspace') say({workspaces:[{workspace_id:'w1',label:'trantor:demo'}]});
else if (args[1]==='list') say({result:{panes:[{pane_id:'w1:p1',workspace_id:'w1',cwd:'/'}]}});
else if (args[1]==='split') say({result:{pane:{pane_id:'w1:p2'}}});
else if (args[1]==='process-info') say({result:{process_info:{foreground_processes: existsSync(started) && args.includes('w1:p2') ? [{name:'claude'}] : []}}});
else if (args[1]==='run') { writeFileSync(started, ''); process.kill(process.ppid, 'SIGKILL'); }
else say({});
`, { mode: 0o755 });
  writeFileSync(join(ctx.bin, "claude"), `#!${process.execPath}\nconsole.log('2.1.345 (Claude Code)');\n`, { mode: 0o755 });
  const script = `import {openOrchestrator} from ${JSON.stringify(new URL("../../bin/crew/open.mjs", import.meta.url).href)};
await openOrchestrator(${JSON.stringify(ctx)}, []);`;
  const cut = spawnSync(process.execPath, ["--input-type=module", "-e", script], { env: ctx.env, encoding: "utf8" });
  assert.equal(cut.signal, "SIGKILL", cut.stderr);
  assert.match(readFileSync(ctx.statePath, "utf8"), /^demo\torch\t__orch__\tw1:p2$/m);
  assert.equal(await openOrchestrator(ctx, []), 0);
  const runs = readFileSync(log, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(args => args[1] === "run");
  assert.equal(runs.length, 1, "one orchestrator, not two");
});

test("Codex recorder captures a native id at exit and command construction resumes that exact thread", async t => {
  const ctx = fixture(t);
  ctx.agent = "codex";
  const calls = herdrFixture(ctx);
  ctx.env.HERDR_PANE_ID = "w1:p1";
  ctx.resumeArgv = orchestratorResumeArgv(ctx, "%SESSION%");
  const script = join(ctx.home, "fake-codex.mjs");
  writeFileSync(script, `import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
const path=join(process.env.CODEX_HOME,'sessions','2026','12','20'); mkdirSync(path,{recursive:true});
writeFileSync(join(path,'rollout-fixture-native.jsonl'),JSON.stringify({type:'session_meta',timestamp:new Date().toISOString(),payload:{id:'native',cwd:process.cwd()}})+'\\n');`);
  assert.equal(await runRecordedCodex(ctx, [process.execPath, script]), 0);
  const record = readOrchestratorSession(ctx);
  assert.equal(record.id, "native");
  assert.equal(record.agent, "codex");
  assert.match(record.transcriptPath, /rollout-fixture-native.jsonl$/);
  const report = calls().find(args => args[1] === "report-agent-session");
  assert.equal(report.includes("--state"), false, "identity only, no lifecycle state (#17435)");
  assert.equal(report[report.indexOf("--agent-session-id") + 1], "native");
  assert.equal(report.at(-1), "native");
  assert.ok(report.includes("mcp_servers.relay.env.RELAY_SESSION=\"test-host:demo\""));
  assert.match(orchestratorCommand(ctx, "native"), /resume native$/);
  assert.doesNotMatch(orchestratorCommand(ctx, "native"), /orchestrator-agents.mjs/);
});

test("open refuses invalid flags, missing login, and a failed pane launch without recording a session", async t => {
  const ctx = fixture(t), calls = herdrFixture(ctx);
  assert.equal(await openOrchestrator(ctx, ["--agent", "unknown"]), 1);
  assert.equal(await openOrchestrator(ctx, ["--model"]), 1);
  ctx.env.CODEX_TEST_SIGNED_OUT = "1";
  assert.equal(await openOrchestrator(ctx, ["--agent", "codex"]), 1);
  assert.equal(calls().some(args => args[1] === "run"), false);
  assert.equal(readOrchestratorSession(ctx), null);
  delete ctx.env.CODEX_TEST_SIGNED_OUT;
  ctx.env.HERDR_TEST_FAIL_RUN = "1";
  assert.equal(await openOrchestrator(ctx, ["--agent", "codex"]), 1);
  assert.equal(readOrchestratorSession(ctx), null);
});

test("rendered Codex launch runs the recorder and preserves exact MCP pins through the shell", async t => {
  const ctx = fixture(t);
  const policy = join(ctx.home, "policy file.json");
  writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ projects: { demo: { orchestrationFile: policy } } }));
  delete ctx.env.TRANTOR_ORCHESTRATION_FILE;
  ctx.agent = "codex";
  writeFileSync(join(ctx.bin, "codex"), `#!${process.execPath}
import {mkdirSync,writeFileSync} from 'node:fs'; import {join} from 'node:path';
writeFileSync(join(process.env.HOME,'argv.json'),JSON.stringify(process.argv.slice(2)));
const parent=join(process.env.CODEX_HOME,'sessions','2026','12','20'); mkdirSync(parent,{recursive:true});
writeFileSync(join(parent,'rollout-fixture-shell-native.jsonl'),JSON.stringify({type:'session_meta',timestamp:new Date().toISOString(),payload:{id:'shell-native',cwd:process.cwd()}})+'\\n');
`, { mode: 0o755 });
  const child = spawn("/bin/sh", ["-c", orchestratorCommand(ctx, "")], { cwd: ctx.dir, env: ctx.env, stdio: ["ignore", "pipe", "pipe"] });
  let error = "";
  child.stderr.on("data", chunk => { error += chunk; });
  const code = await new Promise((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
  assert.equal(code, 0, error);
  assert.equal(readOrchestratorSession(ctx).id, "shell-native");
  const argv = JSON.parse(readFileSync(join(ctx.home, "argv.json"), "utf8"));
  assert.equal(settingsEnv(argv).RELAY_SESSION, "test-host:demo");
  assert.equal(settingsEnv(argv).TRANTOR_ORCH, "demo");
  assert.equal(settingsEnv(argv).TRANTOR_ORCHESTRATION_FILE, policy);
  assert.equal(argv.includes("--session-id"), false);
  assert.equal(argv.includes("--model"), false);
});

test("Claude handoff freshness and later human activity keep their existing semantics", t => {
  const ctx = fixture(t), dir = join(ctx.bus, "handoffs"), path = join(ctx.home, "transcript.jsonl");
  mkdirSync(dir);
  writeFileSync(join(dir, "demo-one.json"), JSON.stringify({ session_id: "old", stamp: 1000, transcript_path: path }));
  assert.equal(hasPendingHandoff(ctx, "old"), true);
  assert.notEqual(takeoverSessionId(ctx, "old"), "old");
  writeFileSync(path, JSON.stringify({ type: "user", origin: { kind: "human" }, timestamp: new Date(1121000).toISOString(), message: { content: "continued" } }) + "\n");
  assert.ok(supersededHandoff(ctx, "old"));
  assert.equal(hasPendingHandoff(ctx, "old"), false);
  assert.equal(takeoverSessionId(ctx, "old"), "old");
});

test("same pinned Codex identity acquires and renews the generic orchestrator lease", async t => {
  const ctx = fixture(t), pins = settingsEnv(orchestratorResumeArgv({ ...ctx, agent: "codex" }, "id"));
  const requests = [];
  const host = { project: pins.RELAY_PROJECT, session: pins.RELAY_SESSION, machine: ctx.machine };
  const lease = leaseClient(host, async (path, body) => {
    requests.push({ path, body });
    return { ok: true, json: { ...host, generation: 7 } };
  });
  assert.equal((await lease.beat()).generation, 7);
  assert.equal((await lease.beat()).generation, 7);
  assert.equal(requests[1].body.generation, 7);
  assert.equal(lease.decorate("/send", {}).orchestratorGeneration, 7);
  assert.equal(host.session, "test-host:demo");
});

// #19101, "lost answer": the hub grants the lease but its first answer never arrives; the next send still works.
for (const source of ["project", "env", "other", "lost answer"]) test(`actual relay MCP registration and write with ${source} orchestration setting`, async t => {
  const ctx = fixture(t), requests = [];
  const hub = createServer((req, res) => {
    let input = "";
    req.on("data", data => { input += data; });
    req.on("end", () => {
      const body = input ? JSON.parse(input) : {};
      requests.push({ path: req.url, body });
      if (source === "lost answer" && req.url === "/orchestrator/lease" && requests.filter(r => r.path === req.url).length === 1) return req.socket.destroy();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(req.url === "/orchestrator/lease"
        ? { session: "test-host:demo", machine: "test-host", generation: 7 }
        : { ok: true, id: 1, peers: [], messages: [] }));
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  t.after(() => { hub.closeAllConnections(); hub.close(); });
  ctx.hub = `http://127.0.0.1:${hub.address().port}`;
  const policy = join(ctx.home, "orchestration.json");
  delete ctx.env.TRANTOR_ORCHESTRATION_FILE;
  writeFileSync(join(ctx.bus, "config.json"), JSON.stringify({ projects: { demo: {
    orchestrationFile: source === "env" ? join(ctx.home, "must-not-read.json") : policy,
  } } }));
  if (source === "env") ctx.env.TRANTOR_ORCHESTRATION_FILE = policy;
  if (source === "other") ctx.project = "other";
  const session = `test-host:${ctx.project}`;
  writeFileSync(policy, JSON.stringify({ projects: { demo: {
    enabled: true, hub: ctx.hub, mode: "ask", concurrency: 1,
    hosts: ["test-host", "standby"].map(machine => ({ machine, session: `${machine}:demo`, checkout: ctx.dir, agent: "codex", pubkey: (machine === "test-host" ? "a" : "b").repeat(64) })),
  } } }));
  const pins = settingsEnv(orchestratorResumeArgv({ ...ctx, agent: "codex" }, "native"));
  const child = spawn(process.execPath, [join(ROOT, "mcp.mjs")], { cwd: ctx.dir,
    env: { ...ctx.env, RELAY_AGENT: "codex", RELAY_SESSION: "codex:wrong", ...pins }, stdio: ["pipe", "pipe", "pipe"] });
  t.after(() => { if (child.exitCode === null) child.kill("SIGTERM"); });
  let buffer = "", errors = "";
  child.stderr.on("data", data => { errors += data; });
  const replies = new Map();
  child.stdout.on("data", data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
      try { const reply = JSON.parse(line); replies.set(reply.id, reply); } catch {}
    }
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } } }) + "\n");
  await whileRunning(child, () => replies.has(1), "the answer to initialize", () => errors);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "relay_send", arguments: { to: "test-host:demo", text: "identity drill" } } }) + "\n");
  await whileRunning(child, () => replies.has(2), "the answer to relay_send", () => errors);
  assert.equal(replies.get(2).result?.isError, undefined, JSON.stringify(replies.get(2)));
  const registration = requests.find(req => req.path === "/register");
  assert.equal(registration.body.session, session);
  assert.equal(registration.body.kind, "orch");
  assert.equal(requests.find(req => req.path === "/send").body.from, session);
  if (source === "other") {
    assert.equal(requests.some(req => req.path === "/orchestrator/lease"), false);
    assert.equal(requests.find(req => req.path === "/send").body.orchestratorGeneration, undefined);
  } else {
    assert.equal(requests.find(req => req.path === "/orchestrator/lease").body.machine, "test-host");
    assert.equal(requests.find(req => req.path === "/send").body.orchestratorGeneration, 7);
  }
  const exited = new Promise(resolve => child.once("exit", resolve));
  child.stdin.end();
  await exited;
  if (source !== "other") assert.equal(requests.find(req => req.path === "/orchestrator/lease" && req.body.release).body.generation, 7);
});

function openCodeFixture(t, agent = "deepseek") {
  const ctx = fixture(t);
  ctx.agent = agent;
  for (const key of ["ZAI_API_KEY", "GLM_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR"]) delete ctx.env[key];
  ctx.model = `${openCodeProvider(agent)}/fixture-model`;
  ctx.env.XDG_DATA_HOME = join(ctx.home, "data");
  const configDir = join(ctx.home, ".config/opencode");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ model: ctx.model,
    mcp: { relay: { type: "local", command: ["node", "/fixture/relay.mjs"], environment: { RELAY_AGENT: "wrong" } } } }));
  ctx.env[agent === "glm" ? "ZAI_API_KEY" : "DEEPSEEK_API_KEY"] = "fixture-only";
  const database = openCodeDatabase(ctx);
  mkdirSync(join(database, ".."), { recursive: true });
  const db = new DatabaseSync(database);
  db.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, parent_id TEXT, time_created INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, data TEXT);`);
  t.after(() => db.close());
  const snapshot = JSON.parse(readFileSync(join(ROOT, "test/fixtures/provider-transcripts/opencode.json"), "utf8"));
  for (const row of snapshot) if (row.message.providerID) row.message.providerID = openCodeProvider(agent);
  const addSession = (id, dir = ctx.dir, created = 1000) => db.prepare("INSERT INTO session VALUES (?,?,NULL,?)").run(id, dir, created);
  const addRows = (id, rows = snapshot) => {
    for (const row of rows) {
      db.prepare("INSERT OR REPLACE INTO message VALUES (?,?,?)").run(row.messageId, id, JSON.stringify(row.message));
      db.prepare("INSERT OR REPLACE INTO part VALUES (?,?,?,?,?)").run(row.id, row.messageId, id, row.created, JSON.stringify(row.part));
    }
  };
  return { ctx, db, snapshot, addSession, addRows };
}

for (const agent of ["glm", "deepseek"]) {
  test(`${agent} launches the persistent OpenCode TUI with provider/model and resumable recorder`, t => {
    const { ctx } = openCodeFixture(t, agent), adapter = orchestratorAdapter(agent);
    assert.deepEqual(adapter.launch({ dir: ctx.dir, model: ctx.model, permissions: "ask" }), ["opencode", ctx.dir, "--model", ctx.model]);
    assert.deepEqual(adapter.resume({ dir: ctx.dir, model: ctx.model, permissions: "bypass", id: "ses_fixture" }),
      ["opencode", ctx.dir, "--model", ctx.model, "--auto", "--session", "ses_fixture"]);
    assert.match(orchestratorCommand(ctx, ""), /orchestrator-agents.mjs/);
    assert.ok(orchestratorResumeArgv(ctx, "ses_fixture").includes("ses_fixture"));
    assert.deepEqual(resolveOrchestratorChoice(ctx, { agent }), { agent, model: ctx.model });
    assert.throws(() => adapter.launch({ dir: ctx.dir, model: "wrong/model" }), /refusing/);
    assert.throws(() => openCodeModel(agent, "", { ...ctx, home: ctx.dir }), /Choose --model/);
    const env = openCodeEnvironment({ ...ctx, env: { ...ctx.env, OPENCODE_CONFIG_DIR: "/seat", OPENCODE_CONFIG_CONTENT: "wrong" } }, orchestratorIdentityEnv(ctx));
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.equal(env.OPENCODE_CONFIG_DIR, undefined);
    assert.equal(config.mcp.relay.environment.RELAY_SESSION, "test-host:demo");
    assert.equal(config.mcp.relay.environment.RELAY_AGENT, "");
    assert.equal(config.permission["*"], "ask");
    assert.equal(env[agent === "glm" ? "ZAI_API_KEY" : "DEEPSEEK_API_KEY"], "fixture-only");
  });

  test(`${agent} readiness needs its own credentials and relay configuration`, async t => {
    const { ctx } = openCodeFixture(t, agent);
    assert.equal(await orchestratorReadiness(agent, ctx, async () => "1.19.6"), "ready");
    delete ctx.env[agent === "glm" ? "ZAI_API_KEY" : "DEEPSEEK_API_KEY"];
    assert.equal(await orchestratorReadiness(agent, ctx, async () => "1.19.6"), "no provider login");
    assert.equal(await orchestratorReadiness(agent, ctx, async () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }); }), "provider CLI missing");
  });

  test(`${agent} normalizes only completed source records and preserves claim offsets on repeated reads`, t => {
    const { ctx, snapshot, addSession, addRows } = openCodeFixture(t, agent);
    addSession("ses_fixture"); addRows("ses_fixture");
    const session = findOpenCodeSession(ctx, { since: 999 });
    const path = appendOpenCodeTranscript(ctx, session);
    const before = readFileSync(path, "utf8");
    assert.equal(appendOpenCodeTranscript(ctx, session), path);
    assert.equal(readFileSync(path, "utf8"), before);
    const decoded = readProviderTranscript(path, { agent });
    assert.equal(decoded.id, "ses_fixture");
    assert.equal(decoded.cwd, ctx.dir);
    assert.equal(decoded.messages.length, 2);
    assert.deepEqual(decoded.calls.map(call => call.name), ["Read"]);
    assert.doesNotMatch(before, /Synthetic reasoning|Partial answer|SECRET.md|PRD.md/);
    const evidence = providerRecapEvidence(before, { agent, projectDir: ctx.dir, paths: ["MEMORY.md"], claimedAt: 1, sessionId: session.id });
    assert.deepEqual(evidence, { replied: true, missed: [] });
    assert.deepEqual(providerRecapEvidence(before, { agent, projectDir: ctx.dir, paths: ["MEMORY.md"], claimedAt: 1, sourceAfterMs: 1003, sessionId: session.id }),
      { replied: true, missed: ["MEMORY.md"] });
    assert.equal(providerRecapEvidence(before, { agent, projectDir: ctx.dir, paths: [], claimedAt: 1, sessionId: "ses_other" }).replied, false);
    const streaming = snapshot.find(row => row.id === "part_streaming");
    streaming.message.time.completed = 1200;
    streaming.part.text = "Completed answer.";
    addRows(session.id, [streaming]);
    appendOpenCodeTranscript(ctx, session);
    assert.ok(readFileSync(path, "utf8").startsWith(before));
    assert.match(readFileSync(path, "utf8").slice(before.length), /Completed answer/);
    assert.equal(validateOpenCodeTranscript(ctx, session.id, path).id, session.id);
    const wrong = structuredClone(snapshot[1]); wrong.message.providerID = "foreign";
    addRows(session.id, [wrong]);
    assert.throws(() => appendOpenCodeTranscript(ctx, session), /changed provider/);
    assert.throws(() => validateOpenCodeTranscript(ctx, session.id, path), /changed provider/);
  });
}

test("OpenCode lookup rejects ambiguous, old, excluded, foreign-directory and subagent sessions", t => {
  const { ctx, db, addSession } = openCodeFixture(t);
  addSession("ses_old", ctx.dir, 5);
  addSession("ses_foreign", ctx.home, 15);
  addSession("ses_live", ctx.dir, 15);
  assert.equal(findOpenCodeSession(ctx, { since: 10 }).id, "ses_live");
  assert.equal(findOpenCodeSession(ctx, { since: 10, excluded: ["ses_live"] }), null);
  addSession("ses_second", ctx.dir, 15);
  assert.equal(findOpenCodeSession(ctx, { since: 10 }), null);
  db.exec("UPDATE session SET parent_id='ses_live' WHERE id='ses_second'");
  assert.equal(findOpenCodeSession(ctx, { since: 10 }).id, "ses_live");
});

test("OpenCode recorder discovers the native session, reports harness identity and exits with its child", { timeout: 10000 }, async t => {
  const { ctx } = openCodeFixture(t);
  const log = join(ctx.home, "report.jsonl");
  ctx.env.HERDR_PANE_ID = "fixture-pane";
  writeFileSync(join(ctx.bin, "herdr"), `#!${process.execPath}\nimport {appendFileSync} from 'node:fs'; appendFileSync(${JSON.stringify(log)},JSON.stringify(process.argv.slice(2))+'\\n');`, { mode: 0o755 });
  const script = join(ctx.home, "opencode-stub.mjs");
  writeFileSync(script, `import {DatabaseSync} from 'node:sqlite';
const db=new DatabaseSync(${JSON.stringify(openCodeDatabase(ctx))});
db.prepare('INSERT OR IGNORE INTO session VALUES (?,?,NULL,?)').run('ses_recorded',process.cwd(),Date.now());
db.close(); setTimeout(()=>process.exit(0),1200);`);
  assert.equal(await runRecordedOpenCode(ctx, [process.execPath, script]), 0);
  const recorded = readOrchestratorSession(ctx);
  assert.equal(recorded.agent, "deepseek"); assert.equal(recorded.id, "ses_recorded");
  const report = JSON.parse(readFileSync(log, "utf8"));
  assert.equal(report[1], "report-agent-session");
  assert.equal(report[report.indexOf("--agent") + 1], "opencode");
  assert.ok(report.includes("ses_recorded"));
  assert.equal(report.includes("--state"), false);
  assert.ok(report.some(arg => arg.endsWith("/lib/orchestrator-agents.mjs")));
  const original = readFileSync(recorded.transcriptPath, "utf8");
  assert.equal(await runRecordedOpenCode({ ...ctx, id: recorded.id }, [process.execPath, script]), 0);
  assert.equal(readFileSync(recorded.transcriptPath, "utf8"), original);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 2);
});

for (const agent of ["glm", "deepseek"]) {
  test(`${agent} claim binds to its launch and requires new reads and reply from that conversation`, async t => {
    const { ctx, addSession, addRows, snapshot } = openCodeFixture(t, agent);
    const now = Date.now();
    addSession("ses_claim", ctx.dir, now);
    for (const row of snapshot) row.created = now - 10000;
    addRows("ses_claim");
    const session = findOpenCodeSession(ctx, { id: "ses_claim" });
    const path = appendOpenCodeTranscript(ctx, session);
    const binding = join(ctx.home, "launch.json");
    writeFileSync(binding, JSON.stringify({ id: session.id, agent, dir: ctx.dir, transcriptPath: path }));
    ctx.env.TRANTOR_ORCH_BINDING = binding;
    const handoffs = join(ctx.bus, "handoffs");
    mkdirSync(handoffs, { recursive: true });
    const file = join(handoffs, "demo-1.json"), memory = join(ctx.dir, "MEMORY.md");
    writeFileSync(memory, "Fixture memory");
    writeFileSync(file, JSON.stringify({ id: "demo-1", consumed: false, project: ctx.dir,
      projectName: "demo", stamp: Math.floor(now / 1000), summary: `READ FIRST: ${memory}`, states: [] }));
    const input = { project: "demo", projectDir: ctx.dir, env: ctx.env, dir: handoffs,
      post: async () => ({ ok: true }), instances: () => ["fixture-instance"], recordSession: () => true };
    const claimed = await takeoverHandoff(input);
    assert.equal(claimed.sessionId, session.id);
    assert.equal(claimed.agent, agent);
    assert.throws(() => takeoverSession({ ...input, sessionId: "ses_other" }), /do not match/);
    assert.equal(completeHandoffRecap({ sessionId: session.id, transcriptPath: path, dir: handoffs }).recapped, false);
    const claim = JSON.parse(readFileSync(file, "utf8")).claim;
    const lateOldRead = structuredClone(snapshot.find(row => row.id === "part_read"));
    lateOldRead.id = "part_late_old"; lateOldRead.messageId = "msg_late_old";
    addRows(session.id, [lateOldRead]);
    appendOpenCodeTranscript(ctx, session);
    assert.equal(completeHandoffRecap({ sessionId: session.id, transcriptPath: path, dir: handoffs }).recapped, false);
    const fresh = snapshot.filter(row => ["part_read", "part_reply"].includes(row.id)).map(row => ({ ...structuredClone(row),
      id: `${row.id}_fresh`, messageId: `${row.messageId}_fresh`, created: claim.sourceAfterMs + 1 }));
    addRows(session.id, fresh);
    appendOpenCodeTranscript(ctx, session);
    assert.equal(completeHandoffRecap({ sessionId: session.id, transcriptPath: path, dir: handoffs }).recapped, true);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).consumedBy.agent, agent);
  });
}

for (const agent of ["glm", "deepseek"]) {
  test(`${agent} outgoing handoff uses normalized conversation only when no fresh authored note exists`, t => {
    const { ctx, addSession, addRows } = openCodeFixture(t, agent);
    addSession("ses_outgoing"); addRows("ses_outgoing");
    const session = findOpenCodeSession(ctx, { id: "ses_outgoing" });
    const transcriptPath = appendOpenCodeTranscript(ctx, session);
    const result = spawnSync(process.execPath, [join(ROOT, "bin/switch-handoff.mjs"), JSON.stringify({
      project: "demo", dir: ctx.dir, previous: { agent, id: session.id, transcriptPath }, reason: "fixture",
    })], { cwd: ctx.dir, env: { ...ctx.env, TRANTOR_NO_HANDOFF_SPAWN: "1", TRANTOR_NO_BATON_SPAWN: "1" }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { file } = JSON.parse(result.stdout.trim().split("\n").at(-1));
    const handoff = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(handoff.agent, agent);
    assert.match(handoff.summary, /Task is the fixture/);
    assert.doesNotMatch(handoff.summary, /Synthetic reasoning|Partial answer/);
    handoff.trigger = "manual-skill";
    handoff.stamp = Math.floor(Date.now() / 1000);
    handoff.consumed = false;
    handoff.summary = "Authored note must win over the transcript fallback.";
    writeFileSync(file, JSON.stringify(handoff));
    const preserved = spawnSync(process.execPath, [join(ROOT, "bin/switch-handoff.mjs"), JSON.stringify({
      project: "demo", dir: ctx.dir, previous: { agent, id: session.id, transcriptPath: "/missing-on-purpose" }, reason: "fixture",
    })], { cwd: ctx.dir, env: { ...ctx.env, TRANTOR_NO_HANDOFF_SPAWN: "1", TRANTOR_NO_BATON_SPAWN: "1" }, encoding: "utf8" });
    assert.equal(preserved.status, 0, preserved.stdout + preserved.stderr);
    const reused = JSON.parse(preserved.stdout.trim().split("\n").at(-1));
    assert.equal(JSON.parse(readFileSync(reused.file, "utf8")).summary, handoff.summary);
  });
}
