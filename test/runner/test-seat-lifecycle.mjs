import { drillEnv } from "../drill-env.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createReaper } from "../../hub/reaper.mjs";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { routeMessages } from "../../hub/routes/messages.mjs";
import { allocatePersona } from "../../lib/persona.mjs";
import { runnerCommand } from "../../bin/crew/core.mjs";
import { readRows } from "../../bin/crew/state.mjs";
import { matchesRunner, missingLocalRunners, seatProcesses } from "../../bin/crew/processes.mjs";
import { remoteOccupied } from "../../bin/crew/remote-up.mjs";
import { sendMessage } from "../../hub/send-message.mjs";
import { releaseDeadSeat, retireIdleSeat } from "../../lib/seat-retirement.mjs";
import { seatWhy } from "../../lib/seat-why.mjs";
import { readTurnState, writeTurnState } from "../../lib/turnstate.mjs";

const project = "fixture";
const persona = "codex-18";
const session = persona + ":" + project;
const sender = "orchestrator:fixture";

function fixture() {
  const now = Date.now();
  const state = { seq: 10, tasks: [], peers: { [session]: { project, phase: "idle", lastSeen: now, deliveredUpTo: 10 },
    [sender]: { project, lastSeen: now } }, messages: [] };
  const ctx = {
    state, now: () => now, AUTH_MODE: "off", ONLINE_MS: 300000, REAP_INTERVAL_MS: 60000,
    CONTRACT_ABANDON_MS: 3600000, CONTRACT_WINDOW_MS: 3600000,
    stripNulText: text => text, assertNoSecrets: () => ({ ok: true }), crossProjectGuard: () => ({ ok: true }),
    healthOf: () => "ok", pushToStreams() {}, appendEvent() {},
    overseer: {}, canon: x => x, scopeAllows: () => true, markDirty() {}, touch() {}, sweepPresence() {},
    json: (_, code, payload) => ({ code, payload }), body: req => req.body, canUseInboxSession: () => true,
    inboxWindow: since => ({ since }), inboxResponse: (_, messages) => ({ messages }),
  };
  Object.assign(ctx, createReaper(ctx));
  const peek = () => routeMessages({ ctx, req: { method: "GET" }, P: "/inbox",
    q: { session, since: 10, peek: "1", retirement: "1" } });
  const unregister = retiring => routeAdmin({ ctx, req: { method: "POST", body: { session, project, retiring } }, P: "/unregister" });
  const send = patch => state.messages.push({ id: state.messages.length + 1, ts: now - 86400000 + state.messages.length,
    from: sender, to: session, text: "Contract #17135", project, ...patch });
  return { state, peek, unregister, send, ctx };
}

test("a delivered contract older than the ledger window holds retirement until answered", async () => {
  const { peek, send, unregister, state } = fixture();
  send({ wake: false });
  send({ kind: "receipt" });
  assert.equal((await peek()).payload.openContract, false);
  send({});
  send({ from: session, to: sender, kind: "ask", re: 3, text: "Which file?" });
  assert.deepEqual((await peek()).payload, { messages: [], openContract: true });
  assert.equal((await unregister(true)).code, 409);
  assert.ok(state.peers[session]);
  send({ from: session, to: sender, kind: "delivery", re: 3, text: "#17135 testing" });
  assert.equal((await peek()).payload.openContract, false);
  assert.equal((await unregister(true)).code, 200);
  assert.equal(state.peers[session], undefined);
});

test("working presence and a dispatch after the last peek veto auto-retirement only", async () => {
  const { peek, send, unregister, state } = fixture();
  state.peers[session].phase = "working";
  assert.equal((await unregister(true)).code, 409);
  state.peers[session].phase = "idle";
  assert.equal((await peek()).payload.openContract, false);
  send({ kind: "contract" });
  assert.equal((await unregister(true)).code, 409);
  assert.equal((await unregister(false)).code, 200);
});

test("a working phase with stale output cannot park, stop containers or unregister", async () => {
  const bus = mkdtempSync(join(process.env.AGENT_BUS_DIR, "seat-"));
  writeTurnState(persona, project, { phase: "retired", reason: "idle for 2h without work" }, bus);
  writeTurnState(persona, project, { phase: "working", turn: 22, card: 16736, lastBytesAt: 1 }, bus);
  assert.equal(readTurnState(persona, project, bus).reason, undefined);
  const file = join(bus, "crew-windows.txt");
  writeFileSync(file, "fixture\therdr\tcodex-18\tp1\n");
  const never = () => assert.fail("destructive step reached");
  await assert.rejects(retireIdleSeat({ bus, project, persona, session, worktree: bus,
    park: never, stopContainers: never, post: never }), /working/);
  assert.match(readFileSync(file, "utf8"), /codex-18/);
});

function localFixture() {
  const home = mkdtempSync(join(process.env.AGENT_BUS_DIR, "local-"));
  const bus = join(home, ".agent-bus");
  mkdirSync(join(bus, "logs"), { recursive: true });
  const statePath = join(bus, "crew-windows.txt");
  writeFileSync(statePath, "fixture\therdr\tcodex-18\tp1\nfixture\therdr\tcodex-2\tp2\nfixture\torch\torch\tp3\nother\therdr\tcodex-18\tp1\n");
  const ctx = { dir: home, project, statePath, seatDir: join(bus, "seats"), env: drillEnv({ HOME: home, CREW_NO_PROC_KILL: "0" }) };
  return { ctx, bus };
}

test("a dead runner releases a fresh pane row for named up and a live runner keeps it", async () => {
  const { ctx, bus } = localFixture();
  writeTurnState(persona, project, { phase: "idle", runnerDir: ctx.dir }, bus);
  const script = join(ctx.dir, "crew-runner.mjs");
  writeFileSync(script, "console.log('ready'); setInterval(() => {}, 5000);");
  const runner = spawn(process.execPath, [script, persona, ctx.dir, "--await-contract"], { env: ctx.env, stdio: ["ignore", "pipe", "ignore"] });
  const exited = once(runner, "exit");
  try {
    await once(runner.stdout, "data");
    assert.deepEqual(releaseDeadSeat(ctx, persona), []);
    assert.equal(missingLocalRunners([{ session, machine: "here" }], "here", bus).size, 0);
    assert.ok(seatProcesses(ctx, project, persona).includes(runner.pid));
    assert.throws(() => releaseDeadSeat(ctx, persona, () => ({ status: 1 })), /cannot verify/);
  } finally {
    runner.kill("SIGKILL");
    await exited;
  }
  writeTurnState(persona, project, { phase: "working", turn: 22 }, bus);
  const diagnosis = seatWhy(project, persona, { dir: bus, pidCheck: () => [] });
  assert.equal(diagnosis.turnState, null);
  assert.equal(diagnosis.state, "no-runner");
  assert.equal(missingLocalRunners([{ session, machine: "here" }], "here", bus).has(session), true);
  assert.equal(releaseDeadSeat(ctx, persona).length, 1);
  const rows = readRows(ctx);
  assert.deepEqual(rows.map(row => row.handle), ["p2", "p3", "p1"]);
  const occupied = rows.filter(row => row.project === project).map(row => row.persona);
  assert.equal(allocatePersona({ dir: bus, agent: "codex", project, name: persona, occupied }).persona, persona);
  assert.ok(matchesRunner("node /path/crew-runner.mjs swap-label /work dir --await-contract", "swap-label", "/work dir", persona));
  for (const line of ["node /x/crew-runner.mjs codex-180 /demo", "node /x/crew-runner.mjs codex-18 /demo2",
    "sh -c node /x/crew-runner.mjs codex-18 /demo", "node /x/crew-runner.mjs any /other --persona codex-18"]) {
    assert.equal(matchesRunner(line, persona, "/demo"), false);
  }
});

test("remote up may reuse only the named seat on this machine", async () => {
  const { ctx } = localFixture();
  ctx.env.TRANTOR_EXPECT_MACHINE = "local";
  ctx.env.RELAY_SESSION = sender;
  ctx.requested = persona;
  const peers = [{ session, machine: "local" }, { session: "other:fixture", machine: "local" }];
  const get = async () => ({ ok: true, json: { peers } });
  assert.deepEqual(await remoteOccupied(ctx, get), ["other"]);
  peers[0].machine = "elsewhere";
  assert.deepEqual(await remoteOccupied(ctx, get), [persona, "other"]);
});

test("a late runner exit cannot erase a replacement and a contract reports a down seat", async () => {
  const { state, ctx } = fixture();
  state.peers[session].runnerId = "new";
  const exit = runnerId => routeAdmin({ ctx, req: { method: "POST", body: { session, project, runnerId } }, P: "/unregister" });
  const contract = () => sendMessage(ctx, {}, { from: sender, to: session, text: "Contract #17135" }).payload;
  assert.equal((await exit("old")).payload.removed, false);
  assert.equal(contract().seatDown, undefined);
  Object.assign(state.peers[session], { kind: "agent", machine: "here", adapterVersion: "v1" });
  assert.equal(contract().runnerMachine, "here");
  state.peers[session].lastSeen -= 600000;
  assert.equal(contract().seatDown, true);
  assert.equal((await exit("new")).payload.removed, true);
  assert.equal(contract().seatDown, true);
  assert.equal(sendMessage(ctx, {}, { from: sender, to: session, text: "thanks" }).payload.seatDown, undefined);
});

test("pane shell records a runner exit and unregisters only its launch ID", async () => {
  const { ctx, bus } = localFixture();
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push({ path: req.url, body: JSON.parse(body) });
    res.end("{}");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    ctx.hub = "http://127.0.0.1:" + server.address().port;
    const cmd = runnerCommand(ctx, "codex", "", null, persona);
    const id = cmd.match(/CREW_RUNNER_ID=([a-f0-9-]+)/)[1];
    const bin = join(ctx.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "node"), '#!/bin/sh\ncase "$1" in\n  */crew-runner.mjs) exit 137;;\nesac\nexec "$NODE_BIN" "$@"\n', { mode: 0o755 });
    const child = spawn("/bin/sh", ["-c", cmd], { env: { ...ctx.env, NODE_BIN: process.execPath, PATH: bin + ":" + ctx.env.PATH }, stdio: "ignore" });
    assert.equal((await once(child, "exit"))[0], 137);
    assert.deepEqual(calls, [{ path: "/unregister", body: { project, session, runnerId: id } }]);
    assert.equal(readRows(ctx).length, 3);
    assert.equal(JSON.parse(readFileSync(join(bus, "logs", "codex-18-fixture.jsonl"), "utf8")).runnerExit, 137);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test("a fresh heartbeat cannot hide a missing local runner, a remote or unknown process list stays untouched", () => {
  const { bus } = localFixture();
  const peers = [{ session, machine: "here" }, { session: "codex-2:fixture", machine: "away" }];
  assert.deepEqual([...missingLocalRunners(peers, "here", bus, () => ({ status: 0, stdout: "/bin/sh" }))], [session]);
  assert.equal(missingLocalRunners(peers, "here", bus, () => ({ status: 1 })).size, 0);
  mkdirSync(join(bus, "seats"));
  writeFileSync(join(bus, "seats", "fixture-codex-18.runner.json"), JSON.stringify({ label: "swap-2" }));
  const ps = () => ({ status: 0, stdout: "node /fixture/bin/crew-runner.mjs swap-2 /fixture" });
  assert.equal(missingLocalRunners(peers, "here", bus, ps).size, 0);
});
