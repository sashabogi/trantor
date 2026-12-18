import "../isolate-bus.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createReaper } from "../../hub/reaper.mjs";
import { routeAdmin } from "../../hub/routes/admin.mjs";
import { routeMessages } from "../../hub/routes/messages.mjs";
import { retireIdleSeat } from "../../lib/seat-retirement.mjs";
import { readTurnState, writeTurnState } from "../../lib/turnstate.mjs";

const project = "fixture";
const persona = "codex-18";
const session = persona + ":" + project;
const sender = "orchestrator:fixture";

function fixture() {
  const now = Date.now();
  const state = { peers: { [session]: { project, phase: "idle", lastSeen: now, deliveredUpTo: 10 },
    [sender]: { project, lastSeen: now } }, messages: [] };
  const ctx = {
    state, now: () => now, AUTH_MODE: "off", ONLINE_MS: 300000, REAP_INTERVAL_MS: 60000,
    CONTRACT_ABANDON_MS: 3600000, CONTRACT_WINDOW_MS: 3600000,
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
