import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { loadOrCreate } from "../../lib/identity.mjs";
import { readRelayStatus } from "../../lib/relay-service.mjs";
import {
  CrewRelay, crewArgv, outputTail, projectStartArgv, rosterFromProviderOutput, runProcess, validSpec,
} from "../../lib/relay-crew.mjs";

const root = resolve(".");
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "relay-crew-"));
const bus = join(dir, "bus");
mkdirSync(bus, { recursive: true });
const savedEnv = Object.fromEntries([
  "AGENT_BUS_DIR", "HOME", "TRANTOR_NO_KEYCHAIN", "TRANTOR_IDENTITY", "RELAY_OWNER_IDENTITY", "RELAY_URL", "RELAY_PROJECT",
].map(name => [name, process.env[name]]));
process.env.AGENT_BUS_DIR = bus;
process.env.HOME = dir;
process.env.TRANTOR_NO_KEYCHAIN = "1";
delete process.env.TRANTOR_IDENTITY;
delete process.env.RELAY_OWNER_IDENTITY;
delete process.env.RELAY_URL;
delete process.env.RELAY_PROJECT;
const owner = loadOrCreate("owner", "human");
loadOrCreate("host-named:trantor", "agent");
writeFileSync(join(bus, "config.json"), JSON.stringify({ ownerIdentity: owner.name, machineLabel: "remotehost", relay: { crew: true } }));

let passed = 0;
const ok = label => { passed++; console.log(`ok ${passed} - ${label}`); };
const withDeadline = async (promise, label, timeoutMs = 10000) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} exceeded ${timeoutMs}ms`)), timeoutMs);
  });
  try { return await Promise.race([promise, timeout]); }
  finally { clearTimeout(timer); }
};
const deferred = () => {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
};
const waitFor = async (predicate, label = "condition", timeoutMs = 10000) => {
  const expires = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= expires) assert.fail(`${label} did not become true within ${timeoutMs}ms`);
    await sleep(10);
  }
};

function testHub() {
  const prompts = [];
  const rosters = new Map();
  const requests = [];
  let rejectStatus = 0;
  let failAcks = 0;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    let body = {};
    if (req.method === "POST") {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      body = raw ? JSON.parse(raw) : {};
    }
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (url.pathname === "/enroll") return send(200, { ok: true });
    if (rejectStatus || req.headers["x-trantor-pubkey"] !== owner.pubkey) {
      return send(rejectStatus || 401, { error: "owner key required" });
    }
    requests.push({ method: req.method, path: url.pathname, body });
    if (url.pathname === "/keys/usage") return send(200, { ok: true });
    if (url.pathname === "/session/prompts" && req.method === "GET") {
      const status = url.searchParams.get("status");
      const project = url.searchParams.get("project");
      return send(200, { prompts: prompts.filter(p => (!status || p.status === status) && (!project || p.project === project)) });
    }
    if (url.pathname === "/crew/roster" && req.method === "POST") {
      if (!/^[a-z0-9-]{1,24}$/.test(body.machine || "")) return send(400, { error: "invalid machine" });
      rosters.set(body.machine, { ...body });
      return send(200, { ok: true, machine: body.machine });
    }
    const prompt = prompts.find(p => p.id === Number(body.id));
    if (url.pathname === "/session/prompt/claim" && req.method === "POST") {
      if (!prompt) return send(404, { error: "prompt not found" });
      if (body.host !== owner.name || body.machine !== "remotehost") return send(400, { error: "owner host and machine required" });
      if (body.renew === true) {
        if (prompt.status !== "claimed" || prompt.host !== body.host || prompt.machine !== body.machine) return send(409, { error: "no matching live claim" });
        prompt.renewals = (prompt.renewals || 0) + 1;
        return send(200, { ok: true });
      }
      if (prompt.machine !== body.machine) return send(409, { error: "machine mismatch" });
      if (prompt.status !== "queued") return send(409, { error: "already claimed" });
      prompt.status = "claimed";
      prompt.host = body.host;
      return send(200, { ok: true, prompt });
    }
    if (url.pathname === "/session/prompt/ack" && req.method === "POST") {
      if (failAcks > 0) { failAcks--; return send(500, { error: "temporary ack failure" }); }
      if (!prompt || prompt.status !== "claimed" || prompt.host !== body.host || prompt.machine !== body.machine) {
        return send(409, { error: "no matching live claim" });
      }
      prompt.status = body.outcome;
      prompt.output = body.output;
      prompt.error = body.error;
      return send(200, { ok: true });
    }
    return send(404, { error: "not found" });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  const sockets = new Set();
  server.on("connection", socket => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  const close = () => {
    const closing = withDeadline(new Promise((resolveClose, rejectClose) => {
      server.close(error => error ? rejectClose(error) : resolveClose());
    }), "test hub close", 2000);
    for (const socket of sockets) socket.destroy();
    return closing;
  };
  return {
    prompts, rosters, requests, server, close,
    set rejectStatus(value) { rejectStatus = value; },
    set failAcks(value) { failAcks = value; },
  };
}

const hub = testHub();
await withDeadline(new Promise((resolveListen, rejectListen) => {
  hub.server.once("error", rejectListen);
  hub.server.listen(0, "127.0.0.1", resolveListen);
}), "test hub listen", 2000);
const base = `http://127.0.0.1:${hub.server.address().port}`;
const list = [
  { agent: "kimi", spec: "kimi", available: true, tier: "max" },
  { agent: "glm", spec: "glm:zai-coding-plan", available: true, tier: "api" },
  { agent: "codex", spec: "codex", available: true, tier: "plus" },
  { agent: "claude", spec: "claude", available: true, tier: "max" },
  { agent: "bad", spec: "other", available: true, tier: "api" },
];
const statuses = [
  { provider: "zai", state: "not_logged_in", reason: "Sign in to Z.ai" },
  { provider: "codex", state: "unknown" },
];
const executions = [];
let commandHandler = null;
const runCommand = async (program, args, options) => {
  if (args[0] === "provider") {
    const listing = args[1] === "list";
    return { success: true, stdout: JSON.stringify(listing ? list : statuses), stderr: "", error: "" };
  }
  executions.push({ program, args, options });
  if (commandHandler) return commandHandler(program, args, options);
  return { success: true, stdout: "\x1b[31mstarted\x1b[0m\n", stderr: "", error: "" };
};
const logs = [];
const devRoot = join(dir, "projects");
mkdirSync(join(devRoot, "existing"), { recursive: true });
mkdirSync(join(devRoot, "fresh"), { recursive: true });
const relayOptions = () => ({
  hub: base, machine: "remotehost", project: "trantor", cwd: dir,
  runCommand, checkoutFor: project => project === "missing" ? "" : project === "existing" ? join(devRoot, "existing") : `/checkouts/${project}`,
  env: { ...process.env, TRANTOR_DEV_ROOT: devRoot, RELAY_SESSION: "claude:wrong", RELAY_AGENT: "claude", HERDR_PANE_ID: "wrong", CLAUDE_PROJECT_DIR: "/wrong" },
  renewMs: 20, pollMs: 10, log: message => logs.push(message),
});
const relay = new CrewRelay(relayOptions());
const tick = (label = "relay tick") => withDeadline(relay.tick(), label);
const stop = target => withDeadline(target.stop(), "relay stop", 2000);
try {
  assert.ok(validSpec("kimi"));
  assert.ok(validSpec("glm:zai-coding-plan/glm-5.2"));
  assert.ok(validSpec("openrouter:openrouter/vendor/model"));
  for (const spec of ["claude", "claude-2", "claude:sonnet", "-x", "Kimi", "kimi:", "kimi:bad model"]) assert.equal(validSpec(spec), false, spec);
  assert.deepEqual(crewArgv({ action: "up", seats: ["kimi", "codex"] }), ["up", "kimi", "codex"]);
  assert.deepEqual(crewArgv({ action: "swap", from: "kimi", to: "codex" }), ["swap", "kimi", "codex"]);
  assert.throws(() => crewArgv({ action: "up", seats: ["claude"] }), /claude and flags/);
  assert.throws(() => crewArgv({ action: "up", seats: ["kimi", "kimi", "kimi", "kimi", "kimi", "kimi", "kimi"] }), /claude and flags/);
  assert.throws(() => crewArgv({ action: "up", seats: [] }), /at least one/);
  ok("seat validation and argv reject claude, flags, bad shapes, and more than six seats");

  assert.deepEqual(projectStartArgv({ project: "fresh", machine: "remotehost", permissions: "ask", source: "https://example/repo", adopt: true }, "/projects").args,
    ["new", "fresh", "--dir", "/projects", "--permissions", "ask", "--from", "https://example/repo", "--adopt"]);
  assert.throws(() => projectStartArgv({ project: "fresh", machine: "remotehost", permissions: "bypass" }, "/projects"), /ask permissions/);
  assert.throws(() => projectStartArgv({ project: "../fresh", machine: "remotehost", permissions: "ask" }, "/projects"), /Invalid project/);
  assert.throws(() => projectStartArgv({ project: "fresh", machine: "remotehost", permissions: "ask", source: "--bad" }, "/projects"), /Invalid project source/);
  assert.deepEqual(projectStartArgv({ project: "existing", machine: "remotehost", permissions: "ask", existing: true }, "/projects").args,
    ["open", "existing", "--permissions", "ask"]);
  const own = { project: "existing", machine: "remotehost", permissions: "ask", ownPermissions: true };
  assert.deepEqual(projectStartArgv({ ...own, existing: true }, "/projects").args, ["open", "existing"]);
  assert.ok(projectStartArgv(own, "/projects").args.includes("ask"), "a new project still asks");
  assert.throws(() => projectStartArgv({ project: "existing", machine: "remotehost", permissions: "ask", existing: true, brief: "no" }, "/projects"), /do not accept brief or source/);
  assert.throws(() => projectStartArgv({ project: "existing", machine: "remotehost", permissions: "bypass", existing: true }, "/projects"), /ask permissions/);
  ok("project start argv revalidates the phone payload and always uses the local projects root");

  assert.equal(outputTail("\x1b[31mred\x1b[0m\x1b]0;title\x07\n"), "red\n");
  assert.equal(outputTail(`x${"🙂".repeat(2100)}`).length > 2000, true);
  assert.equal(Array.from(outputTail(`x${"🙂".repeat(2100)}`)).length, 2000);
  assert.equal(Array.from(outputTail(`x${"🙂".repeat(2100)}`))[0], "🙂");
  const real = await withDeadline(runProcess(process.execPath, ["-e", "console.log('real command')"], { cwd: root, timeoutMs: 2000 }), "real process", 5000);
  assert.equal(real.success, true);
  assert.match(real.stdout, /real command/);
  ok("output tails strip terminal controls, keep Unicode, and the real process runner executes");

  await withDeadline(relay.start(), "relay start");
  const roster = hub.rosters.get("remotehost");
  assert.deepEqual(roster.seats.map(s => [s.agent, s.available, s.reason]), [
    ["kimi", true, ""], ["glm", false, "Sign in to Z.ai"], ["codex", true, ""],
  ]);
  assert.equal(roster.seats[1].metered, true);
  assert.deepEqual(roster.projects, ["existing", "fresh"]);
  const journal = readRelayStatus(bus);
  assert.equal(journal.session, owner.name);
  assert.equal(journal.machine, "remotehost");
  assert.ok(journal.rosterPublishedAt > 0);
  assert.equal(journal.lastError, "");
  assert.ok(hub.requests.every(r => r.path !== "/crew/roster" || r.body.machine === "remotehost"));
  assert.throws(() => rosterFromProviderOutput("{}", "[]", "remotehost"), /expected an array/);
  ok("startup resolves the enrolled owner and publishes the provider-derived machine roster");

  hub.prompts.push(
    { id: 1, project: "trantor", kind: "crew", action: "down", seats: [], machine: "elsewhere", status: "queued" },
    { id: 2, project: "trantor", kind: "prompt", text: "not crew", machine: "remotehost", status: "queued" },
    { id: 3, project: "trantor", kind: "crew", action: "up", seats: ["kimi"], machine: "remotehost", status: "queued" },
  );
  await tick();
  assert.equal(executions.length, 1);
  assert.deepEqual(executions[0].args, ["up", "kimi"]);
  assert.equal(executions[0].options.cwd, "/checkouts/trantor");
  assert.equal(executions[0].options.env.TRANTOR_SWAP_HERE, "1");
  assert.equal(executions[0].options.env.RELAY_PROJECT, "trantor");
  assert.equal(executions[0].options.env.RELAY_SESSION, undefined);
  assert.equal(executions[0].options.env.RELAY_AGENT, undefined);
  assert.equal(executions[0].options.env.HERDR_PANE_ID, undefined);
  assert.equal(executions[0].options.env.CLAUDE_PROJECT_DIR, undefined);
  assert.equal(hub.prompts[0].status, "queued");
  assert.equal(hub.prompts[1].status, "queued");
  assert.equal(hub.prompts[2].status, "done");
  assert.equal(hub.prompts[2].output, "started\n");
  assert.equal(hub.requests.filter(r => r.path === "/session/prompt/claim").length, 1);
  ok("only exact-machine crew rows are claimed, and commands run with the local-swap environment");

  let briefPath = "";
  commandHandler = async (_program, args) => {
    if (args[0] === "new") {
      briefPath = args[args.indexOf("--brief") + 1];
      assert.equal(readFileSync(briefPath, "utf8"), "A brief from the phone");
      return { success: true, stdout: "created\n", stderr: "", error: "" };
    }
    assert.deepEqual(args, ["open", "fresh"]);
    return { success: true, stdout: "opened\n", stderr: "", error: "" };
  };
  hub.prompts.push({ id: 10, project: "fresh", kind: "crew", action: "start", seats: [], machine: "remotehost",
    permissions: "ask", brief: "A brief from the phone", adopt: true, dir: "/phone/path/must/not/win", status: "queued" });
  await tick();
  const startCalls = executions.slice(-2);
  assert.deepEqual(startCalls[0].args.slice(0, 7), ["new", "fresh", "--dir", devRoot, "--permissions", "ask", "--adopt"]);
  assert.equal(startCalls[0].args.includes("/phone/path/must/not/win"), false);
  assert.equal(startCalls[1].options.cwd, join(devRoot, "fresh"));
  assert.equal(startCalls[1].options.env.RELAY_PROJECT, "fresh");
  assert.equal(existsSync(briefPath), false);
  assert.equal(hub.prompts.at(-1).status, "done");
  assert.equal(hub.prompts.at(-1).output, "created\nopened\n");
  executions.splice(-2);
  commandHandler = null;
  ok("project start runs new then open in the local checkout and removes the temporary brief");

  commandHandler = async (_program, args) => {
    assert.deepEqual(args, ["open", "existing", "--permissions", "ask"]);
    return { success: true, stdout: "resumed\n", stderr: "", error: "" };
  };
  hub.prompts.push({ id: 11, project: "existing", kind: "crew", action: "start", seats: [], machine: "remotehost",
    permissions: "ask", existing: true, dir: "/phone/path/must/not/win", status: "queued" });
  await tick();
  assert.equal(executions.at(-1).args[0], "open");
  assert.equal(executions.at(-1).options.cwd, join(devRoot, "existing"));
  assert.equal(executions.at(-1).args.includes("/phone/path/must/not/win"), false);
  assert.equal(hub.prompts.at(-1).status, "done");
  assert.equal(hub.prompts.at(-1).output, "resumed\n");
  executions.splice(-1);
  commandHandler = null;
  ok("existing project start skips new and opens the machine's own registered checkout in ask mode");

  hub.prompts.push({ id: 12, project: "missing", kind: "crew", action: "start", seats: [], machine: "remotehost",
    permissions: "ask", existing: true, status: "queued" });
  await tick();
  assert.equal(executions.length, 1);
  assert.equal(hub.prompts.at(-1).status, "failed");
  assert.match(hub.prompts.at(-1).error, /not registered on this machine/);
  ok("an existing project absent from this machine fails clearly without spawning");

  hub.prompts.push({ id: 4, project: "trantor", kind: "crew", action: "up", seats: ["claude"], machine: "remotehost", status: "queued" });
  await tick();
  assert.equal(executions.length, 1);
  assert.equal(hub.prompts.at(-1).status, "failed");
  assert.match(hub.prompts.at(-1).error, /claude and flags/);
  ok("an invalid claimed command acks failed without spawning a process");

  hub.prompts.push({ id: 5, project: "trantor", kind: "crew", action: "down", seats: [], machine: "remotehost", status: "queued" });
  hub.failAcks = 1;
  await tick();
  assert.equal(executions.length, 2);
  assert.equal(hub.prompts.at(-1).status, "claimed");
  await tick();
  assert.equal(executions.length, 2);
  assert.equal(hub.prompts.at(-1).status, "done");
  ok("a recoverable ack failure retries only the ack, never the crew command");

  const held = deferred();
  commandHandler = () => held.promise;
  hub.prompts.push({ id: 6, project: "trantor", kind: "crew", action: "up", seats: ["kimi"], machine: "remotehost", status: "queued" });
  const ticking = relay.tick();
  try {
    await waitFor(() => executions.length === 3, "held command start");
    await waitFor(() => (hub.prompts.at(-1).renewals || 0) >= 2, "two claim renewals");
  } finally {
    held.release({ success: true, stdout: "renewed", stderr: "", error: "" });
  }
  await withDeadline(ticking, "renewal relay tick");
  commandHandler = null;
  assert.equal(hub.prompts.at(-1).status, "done");
  const claimsAfter = hub.requests.filter(r => r.path === "/session/prompt/claim" && r.body.id === 6 && r.body.renew).length;
  await withDeadline(new Promise(resolveTurn => setImmediate(resolveTurn)), "post-ack event-loop turn", 1000);
  assert.equal(hub.requests.filter(r => r.path === "/session/prompt/claim" && r.body.id === 6 && r.body.renew).length, claimsAfter);
  ok("live claims renew during execution and renewals stop before the ack");

  const first = deferred();
  commandHandler = async (_program, args) => {
    if (args[0] === "up") return first.promise;
    return { success: true, stdout: "done", stderr: "", error: "" };
  };
  hub.prompts.push(
    { id: 7, project: "trantor", kind: "crew", action: "up", seats: ["kimi"], machine: "remotehost", status: "queued" },
    { id: 8, project: "trantor", kind: "crew", action: "down", seats: [], machine: "remotehost", status: "queued" },
    { id: 9, project: "other", kind: "crew", action: "down", seats: [], machine: "remotehost", status: "queued" },
  );
  const serialized = relay.tick();
  try {
    await waitFor(() => executions.length === 5, "serialized commands start");
    await waitFor(() => hub.prompts.find(p => p.id === 9).status === "done", "independent project ack");
    assert.equal(hub.prompts.find(p => p.id === 8).status, "queued");
    assert.equal(hub.prompts.find(p => p.id === 9).status, "done");
  } finally {
    first.release({ success: true, stdout: "first done", stderr: "", error: "" });
  }
  await withDeadline(serialized, "serialized relay tick");
  commandHandler = null;
  assert.equal(hub.prompts.find(p => p.id === 8).status, "done");
  assert.equal(executions.length, 6);
  ok("commands serialize per project while independent projects can proceed");

  hub.rejectStatus = 403;
  const refused = new CrewRelay({ ...relayOptions(), resolveIdentity: async () => owner });
  await assert.rejects(() => withDeadline(refused.start(), "refused relay start"), /Owner authentication failed.*403.*enrolled owner/);
  hub.rejectStatus = 0;
  ok("startup fails loudly when the hub refuses the owner key");

  const optOut = await withDeadline(runProcess(process.execPath, ["bin/relay.mjs"], {
    cwd: root,
    env: { ...process.env, AGENT_BUS_DIR: join(dir, "disabled"), HOME: dir },
    timeoutMs: 5000,
  }), "opt-out CLI", 7000);
  assert.equal(optOut.success, false);
  assert.equal(optOut.error, "");
  assert.match(optOut.stderr, /disabled.*relay\.crew.*true/);
  ok("the CLI refuses to run unless relay.crew is explicitly true");

  await stop(relay);
} finally {
  try { await stop(relay); }
  finally {
    try { await hub.close(); }
    finally {
      for (const [name, value] of Object.entries(savedEnv)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
console.log(`${passed} passed`);
