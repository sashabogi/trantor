import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { createServer as httpServer } from "node:http";
import { createServer as socketServer } from "node:net";
import { switchOrchestrator, lockSwitch, handoffReceipt } from "../../lib/orchestrator-switch.mjs";
import { releaseHandoffClaim, loadPendingHandoff, completeHandoffRecap } from "../../hooks/lib/handoff-claims.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { createLeases, fileLeases, withLease } from "../../hub/orchestrator-leases.mjs";
import { generate, loadOrCreateInstance, signRequest, instanceHeaders } from "../../lib/identity.mjs";
import { drillEnv } from "../drill-env.mjs";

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
    ready: async () => options.ready || "ready",
    open: async choice => { opened++; calls.push(["open", choice]); },
    kickoff: async agent => {
      calls.push(["kickoff", agent]);
      if (opened === 1 && options.ready === undefined && options.failure === "no claim") return;
      const record = JSON.parse(readFileSync(file, "utf8"));
      record.claim = { session_id: `successor-${opened}`, agent, token: `token-${opened}` };
      if (!(opened === 1 && options.failure === "no recap")) {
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
    assert.equal(calls.some(c => c[0] === "save"), false);
    assert.equal(events.at(-1).stage, "rolled back");
    assert.match(result.reason, options.ready ? new RegExp(options.ready) : options.failure === "no claim" ? /No claim/ : /No recap/);
    assert.equal(JSON.parse(readFileSync(file, "utf8")).summary, "Authored handoff");
  });
}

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
  await assert.rejects(switchOrchestrator({ project: "demo", agent: "codex" }, runtime), /already running/);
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
    const child = spawn(cmd, args, { timeout: 20_000, killSignal: "SIGKILL", ...options, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, stdout, stderr }));
  });
}

async function integration(t, scenario, target = "codex", model = "") {
  const children = [], servers = [];
  const { directory } = fixture(t, async () => {
    // Reap writers before removing their home; a failed removal used to skip server cleanup.
    await Promise.all(children.map(async ({ child, closed }) => {
      if (child.exitCode !== null || child.signalCode !== null) return closed;
      child.kill("SIGTERM");
      const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
      try { await closed; } finally { clearTimeout(timer); }
    }));
    await Promise.all(servers.map(server => new Promise((resolve, reject) => {
      server.closeAllConnections?.();
      server.close(error => error ? reject(error) : resolve());
    })));
  }), home = directory, bus = join(home, ".agent-bus"), bin = join(home, "bin"), dir = join(home, "demo");
  const startAgent = (command, args, options) => new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"] });
    const closed = new Promise(done => child.once("close", done));
    children.push({ child, closed });
    let stdout = "", stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`Agent readiness timeout: ${stderr}`)); }, 5000);
    child.stderr.on("data", data => { stderr += data; });
    child.stdout.on("data", data => {
      stdout += data;
      if (stdout.includes("ready\n")) { clearTimeout(timer); resolve(); }
    });
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", code => { clearTimeout(timer); reject(new Error(`Agent exited before ready (${code}): ${stderr}`)); });
  });
  for (const path of [bus, bin, dir, join(bus, "handoffs"), join(dir, "graft/.graph")]) mkdirSync(path, { recursive: true });
  assert.equal((await run("git", ["init", "--quiet", dir], {})).code, 0);
  const predecessor = target === "codex" ? "claude" : "codex";
  const stateFile = join(home, "agent.json"), log = join(home, "commands.jsonl");
  const env = drillEnv({ HOME: home, CODEX_HOME: join(home, ".codex"), AGENT_BUS_DIR: bus, RELAY_HOST_ID: "studio-mac",
    PATH: `${bin}:${process.env.PATH}`, SWITCH_TEST_STATE: stateFile, SWITCH_TEST_LOG: log,
    SWITCH_TEST_SCENARIO: scenario, SWITCH_TEST_TARGET: target, SWITCH_TEST_ROOT: ROOT,
    TRANTOR_SWITCH_RECAP_MS: "800", TRANTOR_SWITCH_CADENCE_MS: "20", TRANTOR_SWITCH_BOUNDARY_MS: "800",
    TRANTOR_ORCHESTRATION_FILE: "", TRANTOR_NO_KEYCHAIN: "1" });
  writeFileSync(join(bus, "crew-windows.txt"), "demo\therdrws\t__ws__\tw1\ndemo\torch\t__orch__\tp1\n");
  writeFileSync(join(bus, "orchestrator-choices.json"), JSON.stringify({ demo: { agent: predecessor, model: "old-model" } }));
  const transcript = join(home, "predecessor.jsonl");
  writeFileSync(transcript, "");
  writeFileSync(join(bus, "orch-sessions.txt"), `demo\tpredecessor\t${predecessor}\t${transcript}\n`);
  const handoff = join(bus, "handoffs/demo-1.json");
  writeFileSync(handoff, JSON.stringify({ id: "demo-1", project: dir, projectName: "demo", agent: predecessor,
    session_id: "predecessor", stamp: Math.floor(Date.now() / 1000), trigger: "manual-skill", summary: "Exact authored handoff", consumed: false, states: [] }));
  const requests = [];
  const hub = httpServer((req, res) => {
    let input = "";
    req.on("data", chunk => { input += chunk; });
    req.on("end", async () => {
      const body = input ? JSON.parse(input) : {};
      if (req.url === "/fixture/run") {
        try {
          await startAgent("/bin/sh", ["-c", `exec ${body.command}`], { cwd: dir, env: body.env });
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
const args=process.argv.slice(2), path=process.env.SWITCH_TEST_STATE;
appendFileSync(process.env.SWITCH_TEST_LOG,JSON.stringify(args)+'\\n');
let state={};try{state=JSON.parse(readFileSync(path,'utf8'));}catch{}
if(args[0]==='workspace') console.log(JSON.stringify({workspaces:[{workspace_id:'w1',label:'trantor:demo'}]}));
else if(args[0]==='agent') console.log(JSON.stringify({result:{agent:state.pid?{agent_status:'idle'}:null}}));
else if(args[1]==='process-info') console.log(JSON.stringify({result:{process_info:{shell_pid:1,foreground_process_group_id:state.pid||1,foreground_processes:state.pid?[{pid:state.pid,name:state.agent}]:[{pid:1,name:'sh'}]}}}));
else if(args[1]==='run') {
 const response=await fetch(process.env.RELAY_URL+'/fixture/run',{method:'POST',body:JSON.stringify({command:args[3],env:process.env})});
 if(!response.ok){console.error(await response.text());process.exit(1);}
 console.log('{}');
} else console.log('{}');
`, { mode: 0o755 });
  for (const agent of ["claude", "codex"]) {
    writeFileSync(join(bin, agent), `#!${process.execPath}
import {readFileSync,writeFileSync,mkdirSync} from 'node:fs'; import {join} from 'node:path';
const agent=${JSON.stringify(agent)}, args=process.argv.slice(2);
if(args.includes('--version')){console.log(agent==='codex'?'codex-cli 0.177.3':'2.1.326 (Claude Code)');process.exit(0);}
if(args[0]==='login'||args[0]==='auth'){
 if(process.env.SWITCH_TEST_SCENARIO==='login'&&agent===process.env.SWITCH_TEST_TARGET)process.exit(1);
 console.log('{"loggedIn":true}');process.exit(0);
}
const id=agent+'-'+process.pid, transcript=join(process.env.HOME,id+'.jsonl');
writeFileSync(transcript,agent==='codex'?JSON.stringify({type:'session_meta',payload:{id,cwd:process.cwd()}})+'\\n':'');
writeFileSync(process.env.SWITCH_TEST_STATE,JSON.stringify({pid:process.pid,agent,id,transcript}));
process.on('SIGTERM',()=>{writeFileSync(process.env.SWITCH_TEST_STATE,'{}');process.exit(0);});
console.log('ready');
setInterval(()=>{},1000);
`, { mode: 0o755 });
  }
  await startAgent(join(bin, predecessor), [], { cwd: dir, env });
  if (scenario === "missing") {
    rmSync(join(bin, target));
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
    socket.on("data", data => {
      const req = JSON.parse(data.toString()); prompts.push(req.params.text);
      const state = JSON.parse(readFileSync(stateFile, "utf8"));
      const failed = state.agent === target;
      if (!(failed && scenario === "no-claim")) {
        loadPendingHandoff("demo", { dir: join(bus, "handoffs"), freshSession: {
          session_id: state.id, agent: state.agent, transcript_path: state.transcript } });
        if (!(failed && scenario === "no-recap")) {
          const reply = state.agent === "codex"
            ? { type: "response_item", payload: { type: "message", role: "assistant", channel: "final", content: [{ type: "output_text", text: "I have taken over. Next is the open card." }] } }
            : { type: "assistant", message: { content: "I have taken over. Next is the open card." } };
          writeFileSync(state.transcript, readFileSync(state.transcript, "utf8") + JSON.stringify(reply) + "\n");
          completeHandoffRecap({ sessionId: state.id, transcriptPath: state.transcript, dir: join(bus, "handoffs") });
        }
      }
      socket.end('{"result":{"type":"agent_prompted"}}\n');
    });
  });
  await new Promise(resolve => server.listen(socketPath, resolve));
  servers.push(server);
  const result = await run(process.execPath, [join(ROOT, "bin/cli.mjs"), "switch", "demo", "--agent", target, ...(model ? ["--model", model] : [])], { cwd: dir, env, signal: t.signal });
  const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.equal(result.code, scenario === "success" ? 0 : 2, result.stdout + result.stderr);
  assert.equal(events.at(-1).ok, scenario === "success");
  assert.equal(events.at(-2).stage, scenario === "success" ? "recap confirmed" : "rolled back");
  assert.deepEqual(requests.filter(r => r.path === "/orchestrator/switch-progress").map(r => r.body.stage), events.filter(e => e.stage).map(e => e.stage));
  assert.ok(requests.some(r => r.path === "/instance/supersede" && r.body.permanent === true));
  const choice = JSON.parse(readFileSync(join(bus, "orchestrator-choices.json"), "utf8")).demo;
  assert.deepEqual(choice, scenario === "success" ? { agent: target, model } : { agent: predecessor, model: "old-model" });
  assert.equal(JSON.parse(readFileSync(handoff, "utf8")).summary, "Exact authored handoff");
  const commands = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse).filter(args => args[1] === "run");
  assert.ok(commands.length);
  if (scenario === "success") assert.equal(commands[0][3].includes("--model"), !!model);
  if (prompts.some(p => p.includes("trantor claim"))) assert.ok(target === "codex" || predecessor === "codex");
  if (target === "codex" && !["missing", "login"].includes(scenario)) assert.match(prompts[0], /FIRST run `trantor claim`/);
}
for (const scenario of ["success", "missing", "login", "no-claim", "no-recap"]) {
  test(`CLI with stub herdr and agents: ${scenario}`, { timeout: 30_000 }, t => integration(t, scenario));
}
test("CLI passes an explicit model through S1 and persists it after recap", { timeout: 30_000 }, t => integration(t, "success", "codex", "chosen-model"));
test("CLI switches back to Claude with a fresh session", { timeout: 30_000 }, t => integration(t, "success", "claude"));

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
