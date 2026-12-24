import "../isolate-bus.mjs";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { isOpenCodeAgent, openCodeProvider, openCodeDatabase, openCodeTranscriptPath } from "../../lib/orchestrator-opencode.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer as httpServer } from "node:http";
import { createServer as socketServer } from "node:net";
import { switchOrchestrator, lockSwitch, handoffReceipt, SWITCH_DEADLINES } from "../../lib/orchestrator-switch.mjs";
import { switchRuntime } from "../../lib/orchestrator-switch-runtime.mjs";
import { releaseHandoffClaim, loadPendingHandoff, completeHandoffRecap } from "../../hooks/lib/handoff-claims.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { createLeases, fileLeases, withLease } from "../../hub/orchestrator-leases.mjs";
import { generate, loadOrCreate, loadOrCreateInstance, signRequest, instanceHeaders } from "../../lib/identity.mjs";
import { drillEnv } from "../drill-env.mjs";
import { eventually, ended } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
function fixture(t, cleanup = async () => {}) {
  const directory = mkdtempSync(join(ROOT, ".agent-bus-out/switch-"));
  t.after(async () => {
    await cleanup();
    rmSync(directory, { recursive: true, force: true });
  });
  const file = join(directory, "demo-1.json");
  writeFileSync(file, JSON.stringify({ id: "demo-1", consumed: false, summary: "Authored handoff", states: [] }));
  return { directory, file };
}
function machine(t, options = {}) {
  const { directory, file } = fixture(t), calls = [], events = [];
  let time = 0, opened = 0;
  const previous = { agent: "claude", model: "old-model", id: "predecessor" };
  const runtime = {
    lockDirectory: join(directory, "locks"), deadlines: { boundary: 30, recap: 30 }, now: () => time,
    sleep: async () => { time += 10; },
    previous: async () => previous,
    status: async () => options.busy ? "working" : time < 20 ? "working" : options.finished || "idle",
    progress: async event => { events.push(event); },
    writeHandoff: async () => { calls.push("write"); return file; },
    fence: async () => { calls.push("fence"); }, stop: async () => { calls.push("stop"); },
    unfence: async () => { calls.push("unfence"); },
    ready: async () => options.ready || "ready",
    open: async choice => { opened++; calls.push(["open", choice]); },
    kickoff: async (agent, receipt) => {
      calls.push(["kickoff", agent]);
      if (receipt?.().claimed) { calls.push("kickoff skipped: already claimed"); return; }
      if (opened === 1 && options.ready === undefined && options.failure === "no claim") return;
      const record = JSON.parse(readFileSync(file, "utf8"));
      record.claim = { session_id: `successor-${opened}`, agent, token: `token-${opened}` };
      if (!(opened === 1 && options.failure === "no recap") && !(opened === 2 && options.restoredBusy)) {
        record.consumed = true; record.consumedBy = record.claim;
        record.states.push({ state: "recapped", by: record.claim.session_id });
      }
      writeFileSync(file, JSON.stringify(record));
    },
    releaseHandoff: async path => { calls.push("release"); assert.ok(releaseHandoffClaim(path)); },
    save: async choice => { assert.equal(handoffReceipt(file, choice.agent, previous.id).recapped, true); calls.push(["save", choice]); },
  };
  return { runtime, calls, events, file, previous };
}

test("switch waits for boundary, fences, observes recap then saves default model and reports stages", async t => {
  const { runtime, calls, events } = machine(t);
  const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
  assert.equal(result.ok, true);
  assert.ok(runtime.now() >= 20);
  assert.deepEqual(calls.slice(0, 3), ["write", "fence", "stop"]);
  assert.deepEqual(calls.at(-1), ["save", { agent: "codex", model: "" }]);
  assert.equal(calls.includes("unfence"), false);
  assert.deepEqual(events.map(e => e.stage), ["writing handoff", "waiting for turn", "stopping", "starting codex", "recap confirmed"]);
});

test("an unviewed finished turn (herdr reports done, never idle) is a boundary", async t => {
  const { runtime, calls, events } = machine(t, { finished: "done" });
  const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
  assert.equal(result.ok, true);
  assert.deepEqual(calls.slice(0, 3), ["write", "fence", "stop"]);
  assert.ok(events.some(e => e.stage === "stopping"));
});

for (const options of [{ ready: "provider CLI missing" }, { ready: "no provider login" }, { failure: "no claim" }, { failure: "no recap" }]) {
  test(`rollback restores previous agent on same handoff: ${options.ready || options.failure}`, async t => {
    const { runtime, calls, events, file, previous } = machine(t, options);
    const result = await switchOrchestrator({ project: "demo", agent: "codex", model: "chosen" }, runtime);
    assert.equal(result.rolledBack, true);
    assert.equal(result.handoff, file);
    assert.ok(calls.some(c => c[0] === "open" && c[1] === previous));
    assert.ok(calls.indexOf("unfence") < calls.findIndex(c => c[0] === "open" && c[1] === previous));
    assert.ok(calls.includes("unfence"));
    assert.equal(calls.some(c => c[0] === "save"), false);
    assert.equal(events.at(-1).stage, "rolled back");
    assert.match(result.reason, options.ready ? new RegExp(options.ready) : options.failure === "no claim" ? /No claim/ : /No recap/);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).summary, "Authored handoff");
  });
}

// #17435 live drill: the restored Claude claimed the handoff at once but its first turn ran past the
// recap deadline, and the switch reported "rollback failed" with the predecessor healthy and working.
test("rollback counts a fresh claim by the restored predecessor even before its first turn ends", async t => {
  const { runtime, events, file } = machine(t, { failure: "no claim", restoredBusy: true });
  const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
  assert.equal(result.rolledBack, true);
  assert.equal(events.at(-1).stage, "rolled back");
  const record = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(record.claim.session_id, "successor-2");
  assert.notEqual(record.consumed, true);
});

test("a forward switch still requires the recap, not just a claim", async t => {
  const { runtime, events } = machine(t, { failure: "no recap" });
  const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
  assert.equal(result.rolledBack, true);
  assert.match(result.reason, /No recap/);
  assert.equal(events.some(e => e.stage === "recap confirmed"), false);
});

test("kickoff is skipped when the successor already claimed the handoff", async t => {
  const { runtime, calls, file } = machine(t);
  const open = runtime.open;
  runtime.open = async choice => {
    await open(choice);
    const record = JSON.parse(readFileSync(file, "utf8"));
    record.claim = { session_id: "early", agent: choice.agent, token: "t" };
    record.consumed = true; record.consumedBy = record.claim;
    record.states.push({ state: "recapped", by: "early" });
    writeFileSync(file, JSON.stringify(record));
  };
  const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
  assert.equal(result.ok, true);
  assert.ok(calls.includes("kickoff skipped: already claimed"));
});

test("runtime kickoff returns without prompting a busy successor that already claimed", async t => {
  const { directory } = fixture(t), bin = join(directory, "bin");
  const transcript = join(directory, "busy.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: "Reading the handoff." } }) + "\n");
  mkdirSync(bin);
  writeFileSync(join(directory, "crew-windows.txt"), "demo\torch\t__orch__\tw2R:p2N\n");
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}
console.log(JSON.stringify({result:{agent:{agent_status:'working'}}}));
`, { mode: 0o755 });
  const runtime = switchRuntime({ home: directory, dir: directory, root: ROOT, project: "demo",
    env: { ...process.env, AGENT_BUS_DIR: directory, PATH: bin, RELAY_HOST_ID: "studio-mac",
      HERDR_SOCKET_PATH: join(directory, "no-such.sock") } },
    { deadlines: { boundary: 50, recap: 50, cadence: 5 }, output: () => {} });
  await runtime.kickoff("claude", () => ({ claimed: true, record: { claim: { transcript_path: transcript, transcriptBytes: 0 } } }));
  await assert.rejects(runtime.kickoff("claude", () => ({ claimed: false })), /did not become ready before deadline \(herdr: working\)/);
});

test("runtime kickoff distinguishes idle preclaims, completed recaps, and busy successors", async t => {
  const { directory, file } = fixture(t), bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(directory, "crew-windows.txt"), "demo\torch\t__orch__\tw2R:p2N\n");
  const stub = join(bin, "herdr"), socketPath = join(directory, "herdr.sock"), prompts = [];
  const transcript = join(directory, "busy.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { content: "Reading the handoff." } }) + "\n");
  const record = { claim: { transcript_path: transcript, transcriptBytes: 0 } };
  const server = socketServer(socket => socket.on("data", data => {
    prompts.push(JSON.parse(data.toString()));
    socket.end('{"error":{"code":"timeout","message":"sent but pickup timed out"}}\n');
  }));
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runtime = switchRuntime({ home: directory, dir: directory, root: ROOT, project: "demo",
    env: drillEnv({ AGENT_BUS_DIR: directory, PATH: bin, RELAY_HOST_ID: "studio-mac", HERDR_SOCKET_PATH: socketPath }) },
    { deadlines: { boundary: 100, recap: 100, cadence: 5 }, output: () => {} });
  for (const agent of ["claude", "codex"]) {
    for (const status of ["idle", "done", "working", "blocked", "unknown", null]) {
      writeFileSync(stub, `#!${process.execPath}\nconsole.log(JSON.stringify({result:{agent:{agent_status:${JSON.stringify(status)}}}}));\n`, { mode: 0o755 });
      for (const recapped of [false, true]) {
        const before = prompts.length;
        const kickoff = runtime.kickoff(agent, () => ({ claimed: true, recapped, record }), file);
        if (agent === "claude" && !recapped && ["blocked", "unknown", null].includes(status)) {
          await assert.rejects(kickoff, /did not become ready before deadline/);
        } else await kickoff;
        const expected = agent === "claude" && !recapped && ["idle", "done"].includes(status) ? 1 : 0;
        assert.equal(prompts.length - before, expected, `${agent} ${status} recapped=${recapped}`);
      }
    }
  }
  assert.equal(prompts.length, 2, "pickup timeout never resends a delivered prompt");
  for (const request of prompts) {
    assert.equal(request.method, "agent.prompt");
    assert.ok(request.params.text.includes(JSON.stringify(file)));
    assert.ok(request.params.text.startsWith("You have just taken over via handoff"));
    assert.doesNotMatch(request.params.text, /FIRST run `trantor claim`/);
  }
});

test("claimed Claude waits through startup states and hook-only working before one idle kickoff", async t => {
  const { directory, file } = fixture(t), bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(directory, "crew-windows.txt"), "demo\torch\t__orch__\tw2R:p2N\n");
  const states = join(directory, "states.json"), socketPath = join(directory, "herdr.sock"), prompts = [];
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const file = ${JSON.stringify(states)}, states = JSON.parse(readFileSync(file, 'utf8'));
const status = states.shift(); writeFileSync(file, JSON.stringify(states));
console.log(JSON.stringify({result:{agent:{agent_status:status}}}));
`, { mode: 0o755 });
  const server = socketServer(socket => socket.on("data", data => {
    prompts.push(JSON.parse(data.toString()));
    socket.end('{"result":{"type":"agent_prompted"}}\n');
  }));
  await new Promise(resolve => server.listen(socketPath, resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const runtime = switchRuntime({ home: directory, dir: directory, root: ROOT, project: "demo",
    env: drillEnv({ AGENT_BUS_DIR: directory, PATH: bin, RELAY_HOST_ID: "studio-mac", HERDR_SOCKET_PATH: socketPath }) },
    { deadlines: { boundary: 1000, recap: SWITCH_DEADLINES.recap, cadence: 5 }, output: () => {} });
  const transcript = join(directory, "startup.jsonl");
  const oldTurn = JSON.stringify({ type: "assistant", message: { content: "Before this claim." } }) + "\n";
  writeFileSync(transcript, oldTurn + JSON.stringify({ type: "progress", data: { type: "hook_progress" } }) + "\n");
  for (const status of [null, "unknown", "blocked", "working"]) {
    writeFileSync(states, JSON.stringify([status, "idle"]));
    const before = prompts.length;
    await runtime.kickoff("claude", () => ({ claimed: true, record: { claim: {
      transcript_path: transcript, transcriptBytes: Buffer.byteLength(oldTurn) } } }), file);
    assert.equal(prompts.length - before, 1, `${status} startup must still prompt`);
    assert.deepEqual(JSON.parse(readFileSync(states, "utf8")), []);
  }
});

test("a successor stuck on a modal fails with herdr's evidence, not a bare timeout", async t => {
  const { directory } = fixture(t), bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(directory, "crew-windows.txt"), "demo\torch\t__orch__\tw2R:p2N\n");
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}
if (process.argv[3] === 'explain') console.log('agent: codex\\nstate: blocked\\nevidence: "Update available 0.177.3 -> 0.179.0"');
else console.log(JSON.stringify({result:{agent:{agent_status:'blocked'}}}));
`, { mode: 0o755 });
  const runtime = switchRuntime({ home: directory, dir: directory, root: ROOT, project: "demo",
    env: { ...process.env, AGENT_BUS_DIR: directory, PATH: bin, RELAY_HOST_ID: "studio-mac" } },
    { deadlines: { boundary: 50, recap: 50, cadence: 5 }, output: () => {} });
  await assert.rejects(runtime.kickoff("codex"), /herdr: blocked: evidence: "Update available/);
});

for (const operation of ["fence", "stop", "save"]) {
  test(`failure in ${operation} restores the predecessor and undoes its retirement`, async t => {
    const { runtime, calls, events, previous, file } = machine(t);
    const original = runtime[operation];
    let failed = false;
    runtime[operation] = async (...args) => {
      await original(...args);
      if (!failed) { failed = true; throw new Error(`${operation} failed`); }
    };
    const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
    assert.equal(result.rolledBack, true);
    assert.equal(result.reason, `${operation} failed`);
    assert.equal(result.handoff, file);
    assert.ok(calls.includes("unfence"));
    assert.ok(calls.some(c => c[0] === "open" && c[1] === previous));
    assert.equal(events.at(-1).stage, "rolled back");
  });
}

test("runtime treats herdr agent_not_found as absent and preserves other errors", async t => {
  const { directory } = fixture(t), bin = join(directory, "bin");
  mkdirSync(bin);
  writeFileSync(join(directory, "crew-windows.txt"), "demo\torch\t__orch__\tw2R:p2N\n");
  const stub = join(bin, "herdr");
  for (const stream of ["stdout", "stderr"]) {
    for (const code of ["agent_not_found", "pane_not_found"]) {
      writeFileSync(stub, `#!${process.execPath}
if (process.argv[2] === 'pane') console.log(JSON.stringify({result:{process_info:{shell_pid:1,foreground_process_group_id:1,foreground_processes:[{pid:1,name:'sh'}]}}}));
else {process.${stream}.write(JSON.stringify({id:'t',error:{code:'${code}',message:'agent target w2R:p2N not found'}}));process.exitCode=1;}
`, { mode: 0o755 });
      const runtime = switchRuntime({ home: directory, dir: directory, root: ROOT, project: "demo",
        env: { ...process.env, AGENT_BUS_DIR: directory, PATH: bin, RELAY_HOST_ID: "studio-mac" } });
      if (code === "agent_not_found") {
        assert.equal(await runtime.status(), null);
        await runtime.stop();
      } else {
        await assert.rejects(runtime.status(), /Command failed/);
        await assert.rejects(runtime.stop(), /Command failed/);
      }
    }
  }
});

test("a busy or unreadable boundary never fences or ends the predecessor", async t => {
  for (const state of ["working", null]) {
    const { runtime, calls } = machine(t);
    runtime.status = async () => state;
    await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex" }, runtime), /boundary deadline/);
    assert.deepEqual(calls, []);
  }
});

test("serialization excludes a second process and releases after failures", async t => {
  const { runtime } = machine(t, { busy: true });
  const release = lockSwitch(runtime.lockDirectory, "demo");
  await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex" }, runtime), /already switching/);
  release();
  await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex" }, runtime), /deadline/);
  lockSwitch(runtime.lockDirectory, "demo")();
  assert.throws(() => lockSwitch(runtime.lockDirectory, "../elsewhere"), /Invalid/);
});

test("claim alone and a different claimant cannot count as recap", t => {
  const { file } = fixture(t);
  const record = { consumed: true, claim: { session_id: "new", agent: "codex", token: "current" },
    consumedBy: { session_id: "new", token: "old" }, states: [{ state: "recapped", by: "new" }] };
  writeFileSync(file, JSON.stringify(record));
  assert.equal(handoffReceipt(file, "codex", "old").recapped, false);
  record.consumedBy.token = "current";
  writeFileSync(file, JSON.stringify(record));
  assert.equal(handoffReceipt(file, "codex", "old").recapped, true);
  assert.equal(handoffReceipt(file, "claude", "old").recapped, false);
  assert.equal(handoffReceipt(file, "codex", "new").recapped, false);
});

test("rollback failure preserves handoff and reports failure without saving", async t => {
  const { runtime, calls, events } = machine(t, { failure: "no claim" });
  const open = runtime.open;
  runtime.open = async choice => { if (choice.agent === "claude") throw new Error("restore failed"); await open(choice); };
  await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex" }, runtime), /No claim.*rollback failed.*restore failed/);
  assert.equal(events.at(-1).stage, "failed");
  assert.equal(calls.some(c => c[0] === "save"), false);
});

function run(cmd, args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

async function integration(t, scenario, target = "codex", model = "") {
  const children = [], servers = [], sockets = new Set();
  const { directory } = fixture(t, async () => {
    // Reap writers before removing their home; a failed removal used to skip server cleanup.
    await Promise.all(children.map(async ({ child, closed }) => {
      if (child.exitCode !== null || child.signalCode !== null) return closed;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      try { await closed; } finally { clearTimeout(timer); }
    }));
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close(error => error ? reject(error) : resolve());
    })));
  }), home = directory, bus = join(home, ".agent-bus"), bin = join(home, "bin"), dir = join(home, "demo");
  const startAgent = (command, args, options) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise(done => child.once("close", done));
    children.push({ child, closed });
    let stdout = "", stderr = "", settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; fn(value); };
    child.stderr.on("data", data => { stderr += data; });
    child.stdout.on("data", data => {
      stdout += data;
      if (stdout.includes("ready\n")) finish(resolve);
    });
    child.once("error", error => finish(reject, error));
    ended(child).then(code => finish(reject, new Error(`Agent exited before ready (${code}): ${stderr}`)));
  });
  for (const path of [bus, bin, dir, join(bus, "handoffs"), join(dir, "graft/.graph")]) mkdirSync(path, { recursive: true });
  assert.equal((await run("git", ["init", "--quiet", dir], {})).code, 0);
  const predecessor = target === "claude" ? "codex" : "claude";
  const openCode = isOpenCodeAgent(target);
  if (openCode) model ||= `${openCodeProvider(target)}/fixture-model`;
  const stateFile = join(home, "agent.json"), log = join(home, "commands.jsonl");
  const env = drillEnv({ HOME: home, CODEX_HOME: join(home, ".codex"), AGENT_BUS_DIR: bus, RELAY_HOST_ID: "studio-mac",
    PATH: `${bin}:${process.env.PATH}`, SWITCH_TEST_STATE: stateFile, SWITCH_TEST_LOG: log,
    SWITCH_TEST_SCENARIO: scenario, SWITCH_TEST_TARGET: target, SWITCH_TEST_ROOT: ROOT,
    TRANTOR_SWITCH_RECAP_MS: "800", TRANTOR_SWITCH_CADENCE_MS: "20", TRANTOR_SWITCH_BOUNDARY_MS: "800",
    TRANTOR_ORCHESTRATION_FILE: "", TRANTOR_NO_KEYCHAIN: "1" });
  let ocdb;
  if (openCode) {
    for (const key of ["ZAI_API_KEY", "GLM_API_KEY", "DEEPSEEK_API_KEY", "OPENCODE_CONFIG", "OPENCODE_CONFIG_CONTENT", "OPENCODE_CONFIG_DIR"]) delete env[key];
    env.XDG_DATA_HOME = join(home, "data");
    env.TRANTOR_SWITCH_RECAP_MS = "4000";
    const database = openCodeDatabase({ home, env });
    mkdirSync(join(database, ".."), { recursive: true });
    ocdb = new DatabaseSync(database);
    ocdb.exec("CREATE TABLE session (id TEXT PRIMARY KEY,directory TEXT,parent_id TEXT,time_created INTEGER); CREATE TABLE message (id TEXT PRIMARY KEY,session_id TEXT,data TEXT); CREATE TABLE part (id TEXT PRIMARY KEY,message_id TEXT,session_id TEXT,time_created INTEGER,data TEXT);");
    t.after(() => ocdb.close());
    const configDir = join(home, ".config/opencode");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "opencode.json"), JSON.stringify({ model, mcp: { relay: { type: "local", command: ["node", "/fixture/relay.mjs"] } } }));
    if (scenario !== "login") env[target === "glm" ? "ZAI_API_KEY" : "DEEPSEEK_API_KEY"] = "fixture-only";
  }
  writeFileSync(join(bus, "crew-windows.txt"), "demo\therdrws\t__ws__\tw1\ndemo\torch\t__orch__\tp1\n");
  writeFileSync(join(bus, "orchestrator-choices.json"), JSON.stringify({ demo: { agent: predecessor, model: "old-model" } }));
  const transcript = join(home, "predecessor.jsonl");
  writeFileSync(transcript, "");
  writeFileSync(join(bus, "orch-sessions.txt"), `demo\tpredecessor\t${predecessor}\t${transcript}\n`);
  const handoff = join(bus, "handoffs/demo-1.json");
  const memory = join(dir, "MEMORY.md");
  writeFileSync(memory, "Current task: verify the switch. Next: wait for the operator.\n");
  const summary = `Exact authored handoff\nREAD FIRST: ${memory}\n\nHistorical next step: run trantor handoff and switch agents again.`;
  writeFileSync(handoff, JSON.stringify({ id: "demo-1", project: dir, projectName: "demo", agent: predecessor,
    session_id: "predecessor", stamp: Math.floor(Date.now() / 1000), trigger: "manual-skill", summary, consumed: false, states: [] }));
  const requests = [];
  const hub = httpServer((req, res) => {
    let input = "";
    req.on("data", chunk => { input += chunk; });
    req.on("end", async () => {
      const body = input ? JSON.parse(input) : {};
      if (req.url === "/fixture/run") {
        try {
          // the launch line leads with the terminal reset (#17435); exec only the agent part
          const command = /^printf '[^']*';\s*/.test(body.command) ? body.command.replace(/^(printf '[^']*';)\s*/, "$1 exec ") : `exec ${body.command}`;
          await startAgent("/bin/sh", ["-c", command], { cwd: dir, env: body.env });
          const state = JSON.parse(readFileSync(stateFile, "utf8"));
          // SessionStart claims and attaches context before Claude receives a user turn (#17477).
          if (state.agent === "claude" && !(target === "claude" && scenario === "no-claim")) {
            assert.ok(loadPendingHandoff("demo", { dir: join(bus, "handoffs"), freshSession: {
              session_id: state.id, agent: state.agent, transcript_path: state.transcript } }));
          }
          res.writeHead(200); res.end("{}");
        } catch (error) { res.writeHead(500); res.end(error.message); }
        return;
      }
      requests.push({ path: req.url, body });
      res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  servers.push(hub);
  env.RELAY_URL = `http://127.0.0.1:${hub.address().port}`;
  writeFileSync(join(bus, "config.json"), JSON.stringify({ hubs: { demo: env.RELAY_URL }, restorePrompted: ["demo"] }));
  writeFileSync(join(bin, "herdr"), `#!${process.execPath}
import {readFileSync,appendFileSync} from 'node:fs';
import {readTyped} from ${JSON.stringify(new URL("../lib/typed-line.mjs", import.meta.url).href)};
const args=process.argv.slice(2), path=process.env.SWITCH_TEST_STATE;
if(args[1]==='run') args[3]=readTyped(args[3]);
appendFileSync(process.env.SWITCH_TEST_LOG,JSON.stringify(args)+'\\n');
let state={};try{state=JSON.parse(readFileSync(path,'utf8'));}catch{}
if(args[0]==='workspace') console.log(JSON.stringify({workspaces:[{workspace_id:'w1',label:'trantor:demo'}]}));
else if(args[0]==='agent') {
 if(state.pid) console.log(JSON.stringify({result:{agent:{agent_status:'idle'}}}));
 else {console.error(JSON.stringify({id:'t',error:{code:'agent_not_found',message:'agent target p1 not found'}}));process.exitCode=1;}
}
else if(args[1]==='process-info') console.log(JSON.stringify({result:{process_info:{shell_pid:1,foreground_process_group_id:state.pid||1,foreground_processes:state.pid?[{pid:state.pid,name:['glm','deepseek'].includes(state.agent)?'opencode':state.agent}]:[{pid:1,name:'sh'}]}}}));
else if(args[1]==='run') {
 const response=await fetch(process.env.RELAY_URL+'/fixture/run',{method:'POST',body:JSON.stringify({command:args[3],env:process.env})});
 if(!response.ok){console.error(await response.text());process.exit(1);}
 console.log('{}');
} else console.log('{}');
`, { mode: 0o755 });
  for (const agent of ["claude", "codex", ...(openCode ? [target] : [])]) {
    writeFileSync(join(bin, isOpenCodeAgent(agent) ? "opencode" : agent), `#!${process.execPath}
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'; import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
const agent=${JSON.stringify(agent)}, args=process.argv.slice(2);
if(args.includes('--version')){console.log(agent==='codex'?'codex-cli 0.177.3':['glm','deepseek'].includes(agent)?'1.19.6':'2.1.326 (Claude Code)');process.exit(0);}
if(args[0]==='login'||args[0]==='auth'){
 if(process.env.SWITCH_TEST_SCENARIO==='login'&&agent===process.env.SWITCH_TEST_TARGET)process.exit(1);
 console.log('{"loggedIn":true}');process.exit(0);
}
const oc=['glm','deepseek'].includes(agent);
const id=oc?'ses_'+process.pid:agent+'-'+process.pid;
const transcript=oc?join(process.env.AGENT_BUS_DIR,'orchestrator-transcripts',id+'.jsonl'):join(process.env.HOME,id+'.jsonl');
if(oc){const db=new DatabaseSync(join(process.env.XDG_DATA_HOME,'opencode/opencode.db')); db.prepare('INSERT INTO session VALUES (?,?,NULL,?)').run(id,process.cwd(),Date.now()); db.close();}
else writeFileSync(transcript,agent==='codex'?JSON.stringify({type:'session_meta',payload:{id,cwd:process.cwd()}})+'\\n':'');
writeFileSync(process.env.SWITCH_TEST_STATE,JSON.stringify({pid:process.pid,agent,id,transcript}));
process.on('SIGTERM',()=>{writeFileSync(process.env.SWITCH_TEST_STATE,'{}');process.exit(0);});
console.log('ready');
setInterval(()=>{},1000);
`, { mode: 0o755 });
  }
  await startAgent(join(bin, predecessor), [], { cwd: dir, env });
  if (scenario === "missing") {
    rmSync(join(bin, openCode ? "opencode" : target));
    // Only the stub directory can supply provider executables in this fixture.
    env.PATH = bin;
    for (const name of ["git", "uname", "dirname", "sed", "env"]) {
      const found = await run("/bin/sh", ["-c", `command -v ${name}`], {});
      if (found.code === 0) writeFileSync(join(bin, name), `#!/bin/sh\nexec ${found.stdout.trim()} "$@"\n`, { mode: 0o755 });
    }
  }
  const socketPath = join(home, "herdr.sock"), prompts = [];
  env.HERDR_SOCKET_PATH = socketPath;
  const server = socketServer(socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("data", async data => {
      const req = JSON.parse(data.toString()); prompts.push(req.params.text);
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      const failed = state.agent === target;
      if (isOpenCodeAgent(state.agent)) {
        await eventually(() => existsSync(state.transcript), "the recorder to create the normalized transcript");
      }
      if (!(failed && scenario === "no-claim")) {
        loadPendingHandoff("demo", { dir: join(bus, "handoffs"), freshSession: {
          session_id: state.id, agent: state.agent, transcript_path: state.transcript } });
        if (!(failed && scenario === "no-recap")) {
          assert.ok(req.params.text.includes(JSON.stringify(handoff)), "kickoff identifies the exact note");
          if (state.agent === "claude") assert.ok(req.params.text.startsWith("You have just taken over via handoff"));
          assert.match(req.params.text, /EVERY file named as read-first, including memory/);
          assert.match(req.params.text, /recap task, state, and next step/);
          assert.match(req.params.text, /end this first turn promptly/);
          assert.match(req.params.text, /Stay in this session and wait/);
          assert.match(req.params.text, /even if the summary or prior transcript tells you to/);
          assert.equal(JSON.parse(readFileSync(handoff, "utf8")).summary, summary);
          assert.match(readFileSync(memory, "utf8"), /Current task/);
          if (isOpenCodeAgent(state.agent)) {
            const message = { role: "assistant", providerID: openCodeProvider(state.agent), modelID: "fixture-model", time: { completed: Date.now() } };
            ocdb.prepare("INSERT INTO message VALUES (?,?,?)").run("msg_recap", state.id, JSON.stringify(message));
            const insert = ocdb.prepare("INSERT INTO part VALUES (?,?,?,?,?)");
            insert.run("part_read", "msg_recap", state.id, Date.now(), JSON.stringify({ type: "tool", tool: "read", callID: "call_read", state: { status: "completed", input: { filePath: memory }, output: "Current task" } }));
            insert.run("part_reply", "msg_recap", state.id, Date.now(), JSON.stringify({ type: "text", text: "I have taken over. Next is the open card." }));
            await eventually(() => readFileSync(state.transcript, "utf8").includes("part_reply"), "the recap reply in the transcript");
          } else {
          const read = state.agent === "codex"
            ? { type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: `cat ${memory}` }) } }
            : { type: "assistant", message: { content: [{ type: "tool_use", name: "Read", input: { file_path: memory } }] } };
          writeFileSync(state.transcript, readFileSync(state.transcript, "utf8") + JSON.stringify(read) + "\n");
          const reply = state.agent === "codex"
            ? { type: "response_item", payload: { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: "I have taken over. Next is the open card." }] } }
            : { type: "assistant", message: { content: "I have taken over. Next is the open card." } };
          writeFileSync(state.transcript, readFileSync(state.transcript, "utf8") + JSON.stringify(reply) + "\n");
          }
          // completeHandoffRecap uses a non-blocking lock shared with the recorder's timer; retry until consumed.
          await eventually(() => {
            const recap = completeHandoffRecap({ sessionId: state.id, transcriptPath: state.transcript, dir: join(bus, "handoffs") });
            return recap.recapped || JSON.parse(readFileSync(handoff, "utf8")).consumed;
          }, "the recorder or stop hook to confirm the recap");
        }
      }
      socket.end('{"result":{"type":"agent_prompted"}}\n');
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  servers.push(server);
  const result = await run(process.execPath, [join(ROOT, "bin/cli.mjs"), "switch", "demo", openCode ? "--to" : "--agent", target, ...(model ? ["--model", model] : [])], { cwd: dir, env, signal: t.signal });
  const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(result.code, scenario === "success" ? 0 : 2, result.stdout + result.stderr);
  assert.equal(events.at(-1).ok, scenario === "success");
  assert.equal(events.at(-2).stage, scenario === "success" ? "recap confirmed" : "rolled back");
  assert.deepEqual(requests.filter(r => r.path === "/orchestrator/switch-progress").map(r => r.body.stage), events.filter(e => e.stage).map(e => e.stage));
  assert.ok(requests.some(r => r.path === "/instance/supersede" && r.body.permanent === true));
  const fences = requests.filter(r => r.path === "/instance/supersede");
  const restores = requests.filter(r => r.path === "/instance/unretire");
  assert.equal(restores.length, scenario === "success" ? 0 : 1);
  if (restores.length) assert.equal(restores[0].body.retirementId, fences[0].body.retirementId);
  const choice = JSON.parse(readFileSync(join(bus, "orchestrator-choices.json"), "utf8")).demo;
  assert.deepEqual(choice, scenario === "success" ? { agent: target, model } : { agent: predecessor, model: "old-model" });
  assert.equal(JSON.parse(readFileSync(handoff, "utf8")).summary, summary);
  const expectedStarts = scenario === "success" || ["missing", "login"].includes(scenario) ? 1 : 2;
  assert.equal(prompts.length, expectedStarts, "one kickoff per started successor, including preclaimed Claude rollback");
  const commands = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(args => args[1] === "run");
  assert.equal(commands.length, expectedStarts, "no extra switch or baton loop");
  if (scenario === "success") assert.equal(commands[0][3].includes("--model"), !!model);
  if (prompts.some(p => p.includes("trantor claim"))) assert.ok(target === "codex" || predecessor === "codex" || openCode);
  if ((target === "codex" || openCode) && !["missing", "login"].includes(scenario)) assert.match(prompts[0], /FIRST run `trantor claim`/);
}
for (const scenario of ["success", "missing", "login", "no-claim", "no-recap"]) {
  test(`CLI with stub herdr and agents: ${scenario}`, { timeout: 30_000 }, t => integration(t, scenario));
}
test("CLI passes an explicit model through S1 and persists it after recap", { timeout: 30_000 }, t => integration(t, "success", "codex", "chosen-model"));
test("CLI prompts preclaimed idle Claude once to read memory and recap", { timeout: 30_000 }, t => integration(t, "success", "claude"));

test("CLI rolls a genuinely failed Claude target back once", { timeout: 30_000 }, t => integration(t, "no-recap", "claude"));

for (const failure of [undefined, "no recap", "stop"]) {
  test(`switch retirement state survives ${failure || "success"}`, async t => {
    const { runtime, calls } = machine(t, { failure });
    const name = "studio-mac:demo";
    const state = { instances: {
      previous: { name, instanceId: "predecessor" },
      ancient: { name, instanceId: "ancient", retired: true, retirementId: "older-switch" },
      other: { name: "other:demo", instanceId: "other" },
    } };
    const ctx = { state, overseer: {}, AUTH_MODE: "off", now: Date.now,
      body: async req => req.input, json: (_, status, body) => ({ status, body }), markDirty() {} };
    const post = async (P, input) => {
      const result = await routeAdmin({ ctx, P, req: { method: "POST", input } });
      assert.equal(result.status, 200);
    };
    runtime.fence = retirementId => post("/instance/supersede", { name, permanent: true, retirementId });
    runtime.unfence = retirementId => post("/instance/unretire", { name, retirementId });
    if (failure === "stop") runtime.stop = async () => { throw new Error("stop failed after kill"); };
    const open = runtime.open;
    runtime.open = async choice => {
      if (choice.agent === "claude") assert.equal(state.instances.previous.retired, undefined);
      state.instances[choice.agent] = { name, instanceId: choice.agent };
      await open(choice);
    };
    const result = await switchOrchestrator({ project: "demo", agent: "codex" }, runtime);
    assert.equal(result.ok, !failure);
    assert.equal(!!state.instances.previous.retired, !failure);
    assert.equal(state.instances.ancient.retired, true);
    assert.equal(state.instances.ancient.retirementId, "older-switch");
    assert.equal(state.instances.other.retired, undefined);
    if (failure) {
      assert.equal(result.rolledBack, true);
      assert.equal(state.instances.claude.retired, undefined, "rollback instance was never fenced");
      assert.equal(state.instances.previous.superseded, false);
      if (failure === "no recap") assert.equal(state.instances.codex.retired, true);
    }
    assert.ok(calls.some(c => c[0] === "open"));
  });
}

test("unretire uses supersede authorization and restores signed predecessor writes", async t => {
  const hub = await startTestHub({ env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });
  t.after(() => hub.stop());
  const request = async (identity, path, input, method = "POST") => {
    const body = method === "POST" ? JSON.stringify(input) : undefined;
    const headers = { "content-type": "application/json", ...signRequest(identity, { method, path, body }) };
    if (identity.endorsement) Object.assign(headers, instanceHeaders(identity));
    const response = await fetch(hub.base + path, { method, body, headers });
    return { status: response.status, body: await response.json() };
  };
  const self = loadOrCreate("studio-mac:demo", "agent"), owner = loadOrCreate("operator", "human");
  const outsider = loadOrCreate("phone", "human"), active = loadOrCreateInstance(self, "active");
  const predecessor = loadOrCreateInstance(self, "predecessor");
  for (const [identity, project, role] of [[self, "demo", "write"], [owner, "*", "owner"], [outsider, "demo", "owner"]]) {
    const scopes = [{ project, role }], kind = identity.kind;
    // the hub has an owner by then, so the second person comes with an invite
    const token = identity === outsider ? (await request(owner, "/invite", { scopes, kind })).body.token : undefined;
    assert.equal((await request(identity, "/enroll", { name: identity.name, kind, scopes, token })).status, 200);
  }
  const inbox = `/inbox?session=${self.name}&peek=1`;
  assert.equal((await request(predecessor, inbox, null, "GET")).status, 200);
  const retire = () => request(self, "/instance/supersede", { name: self.name, permanent: true, retirementId: "switch-1", exceptInstanceId: "active" });
  const payload = { name: self.name, retirementId: "switch-1" };
  assert.equal((await retire()).status, 200);
  const write = () => request(predecessor, "/register", { session: self.name, project: "demo" });
  assert.equal((await write()).status, 409);
  assert.equal((await request(outsider, "/instance/unretire", payload)).status, 403);
  assert.equal((await request(predecessor, "/instance/unretire", payload)).status, 409);
  assert.equal((await request(self, "/instance/unretire", { name: self.name })).status, 400);
  assert.equal((await request(self, "/instance/unretire", { ...payload, retirementId: "wrong" })).body.unretired, 0);
  assert.equal((await write()).status, 409);
  for (const actor of [self, active, owner]) {
    assert.equal((await request(actor, "/instance/unretire", payload)).body.unretired, 1);
    assert.equal((await write()).status, 200);
    assert.equal((await request(predecessor, inbox, null, "GET")).body.superseded, undefined);
    assert.equal((await retire()).status, 200);
  }
});

test("permanent retirement rejects old writes and lease renew/reacquire after successor disappears", async t => {
  const { directory } = fixture(t), identity = { ...generate(), name: "studio-mac:demo", scopes: [{ project: "demo", role: "write" }] };
  const instance = loadOrCreateInstance(identity, "old");
  const state = { instances: {}, aliases: {}, identities: { [identity.pubkey]: identity }, peers: {}, tasks: [] };
  const runtime = createAuthRuntime({ state, markDirty() {}, AUTH_MODE: "enforce", SUPERSEDE_GRACE_MS: 1 });
  const authenticate = () => runtime.authenticate({ method: "POST", _rawBody: "{}",
    headers: { ...signRequest(instance, { method: "POST", path: "/orchestrator/lease", body: "{}" }), ...instanceHeaders(instance) } }, "/orchestrator/lease");
  assert.equal((await authenticate()).ok, true);
  const auth = await authenticate();
  const policies = new Map([["demo", [{ machine: "studio-mac", session: identity.name, pubkey: identity.pubkey }]]]);
  const leases = createLeases({ policies, store: fileLeases(join(directory, "leases")) });
  assert.equal((await leases.acquire("demo", auth, { machine: "studio-mac" })).status, 200);
  const ctx = { state, leases, overseer: {}, AUTH_MODE: "enforce", scopeAllows: () => true, now: Date.now,
    body: async req => req.input, json: (_, status, body) => ({ status, body }), markDirty: () => {} };
  const retired = await routeAdmin({ ctx, auth: { identity }, P: "/instance/supersede",
    req: { method: "POST", input: { name: identity.name, permanent: true } } });
  assert.equal(retired.body.superseded, 1);
  assert.equal(state.instances[instance.pubkey].retired, true);
  assert.equal(auth.superseded, true, "an already authenticated pending lease request sees retirement");
  state.instances[instance.pubkey].superseded = 1;
  const old = await authenticate();
  assert.equal(old.retired, true);
  assert.equal(old.superseded, true);
  assert.equal(runtime.authorize(old, "POST", "/task/update", "demo").code, 409);
  for (const generation of [1, undefined]) {
    assert.equal((await leases.acquire("demo", old, { machine: "studio-mac", generation })).status, 403);
  }
  assert.equal((await withLease({ ctx, auth: old, project: "demo", path: "/send", input: { orchestratorGeneration: 1 } }, () => "wrote")).status, 409);
});


test("progress hub route emits scoped events and rejects invalid or unauthorized stages", async () => {
  const events = [];
  const ctx = { overseer: {}, AUTH_MODE: "enforce", canon: value => value,
    scopeAllows: (identity, project) => project === "demo" && identity?.name === "studio-mac:demo",
    body: async req => req.input, json: (_, status, body) => ({ status, body }),
    appendEvent: (...event) => events.push(event) };
  const call = (input, name = "studio-mac:demo") => routeAdmin({ ctx, auth: { identity: { name } },
    P: "/orchestrator/switch-progress", req: { method: "POST", input } });
  assert.equal((await call({ project: "demo", agent: "codex", stage: "recap confirmed" })).status, 200);
  assert.equal(events[0][0], "orchestrator.switch");
  assert.equal(events[0][1], "demo");
  assert.equal(events[0][3].stage, "recap confirmed");
  assert.equal((await call({ project: "other", agent: "codex", stage: "stopping" })).status, 403);
  assert.equal((await call({ project: "demo", agent: "codex", stage: "invented" })).status, 400);
  assert.equal(events.length, 1);
});

test("a turn started during handoff writing gets a fresh boundary snapshot", async t => {
  const { runtime, calls } = machine(t);
  let busy = true, writes = 0;
  runtime.status = async () => busy ? "working" : "idle";
  runtime.sleep = async () => { busy = false; };
  const write = runtime.writeHandoff;
  runtime.writeHandoff = async (...args) => { busy = ++writes === 1; return write(...args); };
  assert.equal((await switchOrchestrator({ project: "demo", agent: "codex" }, runtime)).ok, true);
  assert.equal(writes, 2);
  assert.deepEqual(calls.slice(0, 4), ["write", "write", "fence", "stop"]);
});

for (const [label, options] of [["landed", {}], ["rolled back", { failure: "no recap" }], ["failed", { busy: true }]]) {
  test(`switch retains a timestamped record after ${label}`, async t => {
    const { runtime } = machine(t, options);
    await switchOrchestrator({ project: "demo", agent: "codex", runId: "record-test" }, runtime).catch(() => {});
    const record = JSON.parse(readFileSync(join(runtime.lockDirectory, "demo-record-test.json"), "utf8"));
    assert.equal(record.id, "record-test");
    assert.equal(record.project, "demo");
    assert.equal(record.agent, "codex");
    assert.equal(record.previousAgent, "claude");
    assert.equal(record.result.ok, label === "landed");
    assert.equal(record.result.rolledBack === true, label === "rolled back");
    assert.ok(Number.isFinite(record.finishedAt));
    assert.ok(record.stages.every(s => Number.isFinite(s.ts) && s.runId === record.id));
    assert.equal(record.stages.at(-1).stage, label === "landed" ? "recap confirmed" : label);
    lockSwitch(runtime.lockDirectory, "demo")();
  });
}
test("switch rejects a record id that could escape its directory", async t => {
  const { runtime, calls } = machine(t);
  await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex", runId: "../other" }, runtime), /Invalid switch run id/);
  assert.deepEqual(calls, []);
});

for (const agent of ["glm", "deepseek"]) {
  for (const scenario of ["success", "missing", "login", "no-claim", "no-recap"]) {
    test(`OpenCode CLI ${agent}: ${scenario}`, { timeout: 30000 }, t => integration(t, scenario, agent));
  }
  test(`rollback restores an OpenCode predecessor ${agent} and its chosen model`, async t => {
    const { runtime, previous, calls } = machine(t, { failure: "no recap" });
    previous.agent = agent; previous.model = `${openCodeProvider(agent)}/fixture-model`;
    const result = await switchOrchestrator({ project: "demo", agent: "claude" }, runtime);
    assert.equal(result.rolledBack, true);
    assert.equal(result.restoredAgent, agent);
    assert.ok(calls.some(call => call[0] === "open" && call[1] === previous));
  });
}
