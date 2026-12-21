// Codex fixture: public rows from a real local rollout; paths, IDs, timestamps, commands and text sanitized.
// Provider envelopes/tool names preserved; reasoning omitted; rows ordered metadata, user, read, reply.
// Kimi reuses desktop sessions/kimi.jsonl; rejection cases are synthetic.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL, fileURLToPath } from "node:url";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { drillEnv } from "../drill-env.mjs";
import { decodeProviderTranscript, providerRecapEvidence } from "../../lib/provider-transcripts.mjs";
import { completeHandoffRecap, loadPendingHandoff, recapStampPath } from "../../hooks/lib/handoff-claims.mjs";
import { renderHandoffContext } from "../../hooks/lib/handoff-context.mjs";
import { takeoverKickoff } from "../../bin/baton-pane.mjs";
import { takeoverHandoff } from "../../lib/handoff-takeover.mjs";
import { readOrchSessionRecord } from "../../lib/project.mjs";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../", import.meta.url));
const projectDir = join(process.env.HOME, "project");
const dir = join(process.env.AGENT_BUS_DIR, "handoffs");
mkdirSync(projectDir, { recursive: true }); mkdirSync(dir, { recursive: true });
writeFileSync(join(projectDir, "context.md"), "Read-first context");
mkdirSync(join(projectDir, "sessions"), { recursive: true });
const transcriptPath = join(projectDir, "sessions", "rollout-successor.jsonl");
const fixture = readFileSync(new URL("../fixtures/handoff/codex-rollout.jsonl", import.meta.url), "utf8").replaceAll("__PROJECT__", projectDir);
const rows = fixture.trim().split("\n").map(JSON.parse);
const meta = rows.filter(r => r.type !== "response_item");
const read = rows.find(r => r.payload.type === "custom_tool_call");
const reply = rows.find(r => r.payload.role === "assistant");
const jsonl = list => list.map(r => JSON.stringify(r)).join("\n") + "\n";
const fresh = row => ({ ...row, timestamp: new Date(Date.now() + 1000).toISOString() });
const file = join(dir, "project-100.json");
const seed = { id: "project-100", project: projectDir, projectName: "project", stamp: 100,
  summary: "## TASK\nContinue the task\n\n## READ FIRST\ncontext.md", consumed: false,
  machine: "prior", trigger: "manual-baton", session_id: "prior", gitStatus: "M module.mjs",
  verifyGates: [{ id: 4, claim: "Check deployment", howToVerify: "Run the drill" }],
  facts: { git: { branch: "main", ahead: 2 }, board: { ok: false, reason: "offline" } },
  states: [{ state: "written", ts: 100 }] };
const session = { agent: "codex", session_id: "successor", transcript_path: transcriptPath };
const reset = () => { writeFileSync(file, JSON.stringify(seed)); writeFileSync(transcriptPath, jsonl(meta)); };
const claim = () => loadPendingHandoff("project", { dir, freshSession: session });
const recap = () => completeHandoffRecap({ dir, sessionId: "successor", transcriptPath });
const evidence = (list, paths = ["context.md"]) => providerRecapEvidence(jsonl(list), { agent: "codex", projectDir, paths, claimedAt: 0 });
const call = (cmd, extra = {}) => ({ type: "response_item", payload: { type: "function_call", name: "functions.exec_command", arguments: JSON.stringify({ cmd, ...extra }) } });

await test("real Codex rollout and desktop Kimi formats decode provider metadata and public messages", () => {
  const decoded = decodeProviderTranscript(fixture, { agent: "codex" });
  assert.equal(decoded.id, "successor"); assert.equal(decoded.cwd, projectDir);
  assert.equal(decoded.calls[0].name, "exec"); assert.ok(decoded.model);
  assert.equal(decoded.messages.at(-1).role, "assistant");
  const kimi = decodeProviderTranscript(readFileSync(new URL("../../desktop/src-tauri/test-fixtures/sessions/kimi.jsonl", import.meta.url), "utf8"),
    { agent: "kimi", transcriptPath: "/fixture/kimi-id/context.jsonl", cwd: "/worktrees/project/kimi" });
  assert.equal(kimi.id, "kimi-id"); assert.equal(kimi.branch, "seat/kimi");
  assert.equal(kimi.messages.at(-1).text, "The board is clear."); assert.equal(kimi.model, "");
});

await test("hollow recap, pre-claim evidence, wrong transcript and token remain unconsumed", () => {
  reset(); appendFileSync(transcriptPath, jsonl([fresh(read), fresh(reply)])); claim();
  assert.equal(recap().recapped, false);
  appendFileSync(transcriptPath, jsonl([fresh(reply)]));
  assert.deepEqual(recap(), { recapped: false, missed: ["context.md"] });
  assert.equal(completeHandoffRecap({ dir, sessionId: "successor", transcriptPath: "/wrong" }).recapped, false);
  appendFileSync(transcriptPath, jsonl([fresh(read)]));
  const stampFile = recapStampPath(dir, "successor");
  const stamp = JSON.parse(readFileSync(stampFile));
  writeFileSync(stampFile, JSON.stringify({ ...stamp, token: "wrong" }));
  assert.equal(recap().recapped, false);
  writeFileSync(stampFile, JSON.stringify(stamp));
  assert.equal(recap().recapped, true);
  assert.equal(JSON.parse(readFileSync(file)).states.at(-1).state, "recapped");
  assert.equal(existsSync(stampFile), false);
});

await test("only provider read calls count; no prose, reasoning, filename listings, patterns or wrong paths", () => {
  assert.deepEqual(evidence([read, reply]), { replied: true, missed: [] });
  for (const cmd of ["echo 'cat context.md'", "cd /other && cat context.md", "cat --help context.md", "rg --files context.md", "rg context.md other.md", "cat other/context.md", "sed -i 's/a/b/' context.md"]) {
    assert.deepEqual(evidence([call(cmd), reply]).missed, ["context.md"], cmd);
  }
  for (const cmd of ["cat context.md", "sed -n '1,10p' context.md", "rg -n title context.md", "head -n 10 context.md"]) {
    assert.deepEqual(evidence([call(cmd), reply]).missed, [], cmd);
  }
  assert.deepEqual(evidence([call("cat context.md", { workdir: "/other" }), reply]).missed, ["context.md"]);
  // #17479: a live Codex recap rolled back because a later grep pattern ending in $ voided the whole command.
  for (const cmd of ["cat context.md\nrg --files | grep -Ei '(^|/)(PRD|TDD)\\.md$'", "cat context.md; echo \"$HOME\""]) {
    assert.deepEqual(evidence([call(cmd), reply]).missed, [], cmd);
  }
  for (const cmd of ["cat $DIR/context.md", "cat \"$(pwd)\"/context.md", "cat context.md > /dev/null && cat <<EOF\nx\nEOF", "cat <<'EOF'\ncat context.md\nEOF", "echo `cat context.md`", "cd \"$DIR\"; cat context.md"]) {
    assert.deepEqual(evidence([call(cmd), reply]).missed, ["context.md"], cmd);
  }
  assert.equal(evidence([{ ...reply, payload: { ...reply.payload, channel: "analysis" } }]).replied, false);
  assert.equal(evidence([{ ...reply, payload: { ...reply.payload, phase: "analysis" } }]).replied, false);
  const quoted = { ...read, payload: { ...read.payload, input: 'text("tools.exec_command({cmd: \\"cat context.md\\"})")' } };
  assert.deepEqual(evidence([quoted, reply]).missed, ["context.md"]);
  assert.deepEqual(evidence([{ type: "event_msg", payload: { type: "agent_message", message: "Read context.md" } }]), { replied: false, missed: ["context.md"] });
});

await test("Kimi recap uses Kimi tool calls and assistant content", () => {
  const body = jsonl([{ role: "assistant", tool_calls: [{ type: "function", function: { name: "ReadFile", arguments: JSON.stringify({ path: "context.md" }) } }] },
    { role: "assistant", content: [{ type: "text", text: "Read the context." }] }]);
  assert.deepEqual(providerRecapEvidence(body, { agent: "kimi", paths: ["context.md"], projectDir, claimedAt: 0 }), { replied: true, missed: [] });
});

await test("takeover retries preserve claim boundary and spare own relay instances", async () => {
  reset(); let posted; let recorded;
  const options = { projectDir, project: "project", ...{ agent: "codex", sessionId: "successor", transcriptPath }, dir,
    env: { RELAY_HOST_ID: "fixture" }, instances: () => ["own-mcp"], post: async (path, body) => { posted = { path, body }; return { ok: true }; },
    recordSession: (...args) => { recorded = args; return true; } };
  const result = await takeoverHandoff(options);
  assert.equal(result.context, renderHandoffContext(JSON.parse(readFileSync(file))).text);
  for (const text of ["READ BEFORE", "context.md", "UNVERIFIED", "Check deployment", "Handoff summary", "Git working-tree", "M module.mjs"]) assert.ok(result.context.includes(text), text);
  assert.deepEqual(posted.body, { name: "fixture:project", exceptInstanceId: "successor", exceptInstanceIds: ["own-mcp"] });
  assert.equal(recorded[3].agent, "codex"); assert.equal(recorded[3].transcriptPath, transcriptPath);
  const first = JSON.parse(readFileSync(file)).claim;
  appendFileSync(transcriptPath, jsonl([fresh(read)]));
  await takeoverHandoff(options);
  assert.deepEqual(JSON.parse(readFileSync(file)).claim, first);
  await assert.rejects(takeoverHandoff({ ...options, sessionId: "other" }), /identity/);
  assert.match(takeoverKickoff("codex"), /FIRST run `trantor claim`/);
  assert.doesNotMatch(takeoverKickoff("claude"), /run `trantor claim`/);
});

await test("CLI uses a real sibling relay registration, signed supersede request and orch-sessions record", async () => {
  reset(); const requests = [];
  const hub = createServer(async (req, res) => {
    let body = ""; for await (const data of req) body += data;
    requests.push({ url: req.url, body: body ? JSON.parse(body) : null });
    res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ ok: true }));
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const env = drillEnv({ HOME: process.env.HOME, AGENT_BUS_DIR: process.env.AGENT_BUS_DIR,
    RELAY_PROJECT: "project", RELAY_HOST_ID: "fixture", RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
    CODEX_THREAD_ID: "successor", CODEX_HOME: projectDir, TRANTOR_ORCH: "project" });
  const mcp = spawn(process.execPath, ["--input-type=module", "-e",
    `import { recordSessionInstance } from ${JSON.stringify(pathToFileURL(join(root, "lib/session-instances.mjs")).href)}; recordSessionInstance('fixture:project', 'sibling-mcp'); console.log('ready'); setInterval(() => {}, 1000);`], { env });
  try {
    await new Promise((resolve, reject) => { mcp.stdout.once("data", resolve); mcp.once("error", reject); });
    const result = await run(process.execPath, [join(root, "bin/cli.mjs"), "claim", "--json"], { cwd: projectDir, env, timeout: 15000 });
    assert.equal(JSON.parse(result.stdout).sessionId, "successor");
    const request = requests.find(r => r.url === "/instance/supersede");
    assert.ok(request.body.exceptInstanceIds.includes("sibling-mcp"));
    assert.deepEqual(readOrchSessionRecord("project"), { id: "successor", agent: "codex", transcriptPath });
    appendFileSync(transcriptPath, jsonl([fresh(read), fresh(reply)]));
    const recapped = await run(process.execPath, [join(root, "bin/cli.mjs"), "claim", "--recap", "--json"], { cwd: projectDir, env, timeout: 15000 });
    assert.equal(JSON.parse(recapped.stdout).recapped, true);
  } finally {
    const exited = new Promise(resolve => mcp.once("exit", resolve)); mcp.kill("SIGTERM"); await exited;
    await new Promise(resolve => hub.close(resolve));
  }
});

await test("Claude SessionStart prints the exact shared handoff block", async () => {
  reset();
  const env = drillEnv({ HOME: process.env.HOME, AGENT_BUS_DIR: process.env.AGENT_BUS_DIR, RELAY_PROJECT: "project",
    RELAY_HOST_ID: "fixture", RELAY_URL: "http://127.0.0.1:1", TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_SCROOGE: "1",
    CLAUDE_CODE_ENTRYPOINT: "cli", TRANTOR_ORCH: "project" });
  const child = spawn(process.execPath, [join(root, "hooks/sessionstart.mjs")], { cwd: projectDir, env });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => { stdout += d; }); child.stderr.on("data", d => { stderr += d; });
  child.stdin.end(JSON.stringify({ source: "startup", cwd: projectDir, session_id: "claude-successor", transcript_path: transcriptPath }));
  const code = await new Promise((resolve, reject) => { child.on("exit", resolve); child.on("error", reject); });
  assert.equal(code, 0, stderr);
  const output = JSON.parse(stdout).hookSpecificOutput.additionalContext;
  const block = output.slice(output.indexOf("<trantor-handoff "), output.indexOf("</trantor-handoff>") + "</trantor-handoff>\n".length);
  assert.equal(block, renderHandoffContext(JSON.parse(readFileSync(file))).text);
});

await test("Codex recorder consumes a proven recap while its provider process remains alive", async () => {
  reset();
  const codexHome = join(process.env.HOME, "recorded-codex");
  const sessions = join(codexHome, "sessions"); mkdirSync(sessions, { recursive: true });
  const rollout = join(sessions, "rollout-successor.jsonl");
  const script = join(projectDir, "provider-stub.mjs");
  const claimModule = pathToFileURL(join(root, "hooks/lib/handoff-claims.mjs")).href;
  writeFileSync(script, `import { writeFileSync, appendFileSync, readFileSync } from 'node:fs';
    import { loadPendingHandoff } from ${JSON.stringify(claimModule)};
    const path = ${JSON.stringify(rollout)};
    const meta = ${JSON.stringify(meta)};
    meta[0].timestamp = new Date().toISOString(); meta[0].payload.timestamp = meta[0].timestamp;
    writeFileSync(path, meta.map(row => JSON.stringify(row)).join('\\n') + '\\n');
    loadPendingHandoff('project', { dir: ${JSON.stringify(dir)}, freshSession: { agent: 'codex', session_id: 'successor', transcript_path: path } });
    appendFileSync(path, ${JSON.stringify(jsonl([fresh(read), fresh(reply)]))});
    const deadline = Date.now() + 8000;
    const timer = setInterval(() => {
      if (JSON.parse(readFileSync(${JSON.stringify(file)})).consumed) { clearInterval(timer); process.exit(0); }
      if (Date.now() > deadline) { clearInterval(timer); process.exit(3); }
    }, 100);
  `);
  const moduleUrl = pathToFileURL(join(root, "lib/orchestrator-agents.mjs")).href;
  const env = drillEnv({ HOME: process.env.HOME, AGENT_BUS_DIR: process.env.AGENT_BUS_DIR, CODEX_HOME: codexHome });
  await run(process.execPath, ["--input-type=module", "-e", `import { runRecordedCodex } from ${JSON.stringify(moduleUrl)};
    process.exitCode = await runRecordedCodex({ dir: ${JSON.stringify(projectDir)}, home: ${JSON.stringify(process.env.HOME)}, project: 'project', env: process.env }, [process.execPath, ${JSON.stringify(script)}]);`], { env, timeout: 15000 });
  assert.equal(JSON.parse(readFileSync(file)).consumed, true);
});

await test("relay_handoff and Kimi persist the canonical ledger, gates, facts and newer authored summary", async () => {
  reset();
  const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
  const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js");
  const writes = [];
  const hub = createServer(async (req, res) => {
    let body = ""; for await (const data of req) body += data;
    if (req.url === "/handoff") writes.push(JSON.parse(body));
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify(req.url.startsWith("/verify-gates") ? { gates: seed.verifyGates } : { ok: true, messages: [], peers: [], tasks: [] }));
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const env = drillEnv({ HOME: process.env.HOME, AGENT_BUS_DIR: process.env.AGENT_BUS_DIR, RELAY_PROJECT: "project",
    CLAUDE_PROJECT_DIR: projectDir, RELAY_HOST_ID: "fixture", RELAY_URL: `http://127.0.0.1:${hub.address().port}`,
    TRANTOR_ORCH: "project", TRANTOR_NO_SCROOGE: "1", TRANTOR_NO_HANDOFF_SPAWN: "1", TRANTOR_CARD: "0" });
  const peer = new Client({ name: "handoff-writer-test", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: projectDir, env, stderr: "pipe" });
  try {
    await peer.connect(transport);
    const response = await peer.callTool({ name: "relay_handoff", arguments: { summary: "## TASK\nNew authored work\n\n## READ FIRST\ncontext.md" } });
    assert.ok(!response.isError, JSON.stringify(response));
    const newest = () => readdirSync(dir).filter(f => /^project-\d+\.json$/.test(f)).map(f => JSON.parse(readFileSync(join(dir, f))))
      .sort((a, b) => b.stamp - a.stamp)[0];
    const record = newest();
    assert.equal(record.states[0].state, "written"); assert.deepEqual(record.verifyGates, seed.verifyGates);
    assert.ok(record.facts); assert.match(record.summary, /New authored work/);
    assert.equal(record.trigger, "relay_handoff-tool");
    assert.equal(JSON.parse(readFileSync(file)).superseded, true);
    const kimi = spawn(process.execPath, [join(root, "kimi/bin/write-handoff.mjs")], { cwd: projectDir, env });
    let error = ""; kimi.stderr.on("data", d => { error += d; });
    kimi.stdin.end("## TASK\nNew Kimi work\n\n## READ FIRST\ncontext.md");
    assert.equal(await new Promise((resolve, reject) => { kimi.on("exit", resolve); kimi.on("error", reject); }), 0, error);
    const next = newest();
    assert.match(next.summary, /New Kimi work/); assert.equal(next.agent, "kimi");
    assert.equal(next.states[0].state, "written"); assert.deepEqual(next.verifyGates, seed.verifyGates); assert.ok(next.facts);
    assert.ok(writes.some(w => w.trigger === "relay_handoff-tool" && w.force));
    assert.ok(writes.some(w => w.trigger === "manual-skill" && w.force));
  } finally { await peer.close(); await new Promise(resolve => hub.close(resolve)); }
});
