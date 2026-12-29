// A session that only tries to reach its API again, as the phone reads it (#18754).
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSessionRuntime } from "../../hub/routes/session.mjs";
import { createLiveActivities } from "../../hub/live-activities.mjs";

function setup(notifier) {
  const events = [], log = [];
  const runtime = createSessionRuntime({ state: { sessionPrompts: [] }, markDirty() {},
    appendEvent: (...entry) => log.push(entry), pushEventToStreams: event => events.push(event), notifier });
  let response;
  const ctx = { body: async req => req.payload, canon: value => value,
    json: (_res, status, body) => { response = { status, body }; return true; } };
  const call = async (method, q, payload) => {
    await runtime.route({ req: { method, payload }, res: {}, P: "/session/chat", q, auth: { identity: { name: "mac" } }, ctx });
    return response;
  };
  const publish = (meta, turns = []) => call("POST", {}, { project: "p", session: "s", total: turns.length, turns, meta });
  const read = async () => (await call("GET", { project: "p" })).body;
  return { runtime, events, log, publish, read };
}
const retry = { cause: "connection", attempt: 3, of: 10 };

test("the phone reads what a working session waits for, and null once it is back", async () => {
  const { publish, read } = setup();
  await publish({ working: true, retry, turnStarted: 1798482819881 });
  let { meta } = await read();
  assert.deepEqual(meta.retry, retry);
  assert.equal(meta.turnStarted, 1798482819881);
  for (const cause of ["overloaded", "limit", "server", "unknown"]) {
    await publish({ working: true, retry: { cause, attempt: 1, of: 10 } });
    assert.equal((await read()).meta.retry.cause, cause);
  }
  await publish({ working: true, retry: null });
  ({ meta } = await read());
  assert.equal(meta.retry, null);
  assert.equal("turnStarted" in meta, false);
  await publish({ working: false, retry });
  assert.equal((await read()).meta.retry, null, "a session that does not work tries nothing");
});

test("a wrong shape is dropped and the rest of the publish is kept", async () => {
  const { publish, read } = setup();
  const wrong = [true, "connection", 7, [], {}, { ...retry, cause: "constructor" }, { ...retry, cause: ["connection"] },
    { ...retry, attempt: "3" }, { ...retry, attempt: -1 }, { ...retry, attempt: 1.5 }, { ...retry, of: 0 },
    { ...retry, of: 1e9 }, { cause: "connection" }];
  for (const value of wrong) {
    const { status } = await publish({ working: true, model: "m", retry: value });
    assert.equal(status, 200);
    const { meta } = await read();
    assert.equal(meta.retry, null, JSON.stringify(value));
    assert.equal(meta.model, "m");
  }
  await publish({ working: true, retry: { ...retry, note: "x".repeat(1000) } });
  assert.deepEqual((await read()).meta.retry, retry, "only the three fields go on");
  for (const turnStarted of ["1798482819881", 0, -5, 1.5, 1e300, null, {}]) {
    await publish({ working: true, turnStarted });
    assert.equal("turnStarted" in (await read()).meta, false, String(turnStarted));
  }
});

test("turns keep how a message left the queue and why Claude gave up", async () => {
  const { publish, read } = setup();
  const marker = how => ({ role: "system", blocks: [{ kind: "dequeue", text: "hello", ...how }] });
  const said = extra => ({ role: "user", blocks: [{ kind: "text", text: "hello" }], ...extra });
  const rows = [marker(), marker({ tool: "delivered" }), marker({ tool: "taken_back" }), marker({ tool: "else" }), marker({ tool: 5 }),
    said({ from_queue: true }), said({ from_queue: "yes" }), said({ gave_up: "connection" }), said({ gave_up: "toString" }), said({ gave_up: {} }), said({}),
    { role: "assistant", blocks: [{ kind: "tool", tool: "Bash" }, null] }];
  const { status } = await publish({}, rows.map((row, idx) => ({ idx, ...row })));
  assert.equal(status, 200);
  const { turns } = await read();
  assert.deepEqual(turns.slice(0, 5).map(turn => turn.blocks[0].tool), [undefined, "delivered", "taken_back", undefined, undefined]);
  assert.deepEqual(turns.slice(5, 7).map(turn => turn.from_queue), [true, undefined]);
  assert.deepEqual(turns.slice(7, 10).map(turn => turn.gave_up), ["connection", undefined, undefined]);
  assert.deepEqual(turns[10], { idx: 10, role: "user", blocks: [{ kind: "text", text: "hello" }] });
  assert.equal(turns[11].blocks[0].tool, "Bash", "other blocks are left alone");
});

test("an old Mac app claims nothing", async () => {
  const { publish, read } = setup();
  await publish({ working: true, model: "m" }, [{ idx: 0, role: "assistant", blocks: [] }]);
  const { meta, turns } = await read();
  assert.equal(meta.working, true);
  assert.equal(meta.retry, null);
  assert.equal("turnStarted" in meta, false);
  assert.deepEqual(turns, [{ idx: 0, role: "assistant", blocks: [] }]);
});

test("it is a state: no alert, no entry in needs you, no log, and Live Activity stays as it is", async () => {
  const alerts = [], sent = [];
  const peer = { kind: "agent", project: "p", phase: "working", phaseSince: 1000, status: "working", _on: true, llm: "claude" };
  const state = { identities: { key: {} }, devices: [{ pubkey: "key", apns_token: "device" }], peers: { "claude:p": peer }, notificationRefs: [] };
  let clock = 1_000_000;
  const activities = createLiveActivities({ state, markDirty() {}, canRead: () => true, now: () => (clock += 60_000),
    notifier: { configured: true, sendActivity: async (_device, _token, body) => { sent.push(body); return { status: 200 }; } } });
  const updates = [];
  const { runtime, events, log, publish } = setup({ notify: event => { alerts.push(event); },
    notifyActivities: event => { updates.push(activities.notify(event)); } });
  await activities.peerChanged("claude:p");
  await activities.register(state.devices[0], "activity", "push");
  assert.equal(sent.at(-1).aps["content-state"].state, "working");
  const before = sent.length;
  await publish({ working: true });
  for (let attempt = 1; attempt <= 10; attempt++) await publish({ working: true, retry: { ...retry, attempt } });
  await Promise.all(updates);
  assert.equal(updates.length, 11);
  assert.equal(sent.length, before, "a retry sends nothing to the lock screen");
  assert.deepEqual(alerts, []);
  assert.deepEqual(log, []);
  assert.deepEqual(runtime.listNeedsYouChat(), []);
  assert.ok(events.every(event => event.type === "chat.updated"));
  activities.close();
});
