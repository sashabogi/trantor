import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { watchHandoffs } from "../../hub/handoff-watch.mjs";
import { withLease } from "../../hub/orchestrator-leases.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

const minute = 60_000;
const session = "studio:demo";
// What the handoff hook really posts: the Claude transcript, never the bus session name.
const transcript = "63bfad6d-f5b0-478a-a83b-533513ad7bd9";

function watch(lastSeen, { kind = "orch", handoffs = [{ project: "demo", session: transcript, ts: 0, id: "h1" }] } = {}) {
  let time = 0;
  const events = [];
  const state = { handoffLog: handoffs, peers: { [session]: { project: "demo", kind, lastSeen } } };
  const at = minutes => {
    time = minutes * minute;
    watchHandoffs({ state, now: () => time, ONLINE_MS: 5 * minute, appendEvent: (...event) => events.push(event) });
    return events.length;
  };
  return { at, events };
}

test("a handoff nobody picks up alerts once, after the deadline", () => {
  const { at, events } = watch(minute);
  assert.equal(at(9), 0);
  assert.equal(at(10), 1);
  assert.equal(at(11), 1);
  assert.equal(events[0][0], "handoff.stranded");
  assert.match(events[0][3].text, /demo has no orchestrator/);
});

test("a successor, a plain session and old history stay quiet", () => {
  assert.equal(watch(9 * minute).at(10), 0);
  assert.equal(watch(minute, { kind: "agent" }).at(10), 0);
  assert.equal(watch(minute).at(61), 0);
});

test("two records from one handoff alert once", () => {
  const handoffs = [0, 8000].map((ts, i) => ({ project: "demo", session: transcript, ts, id: "h" + i }));
  assert.equal(watch(minute, { handoffs }).at(11), 1);
});

test("a message sent while nothing runs waits for the next session of the same agent", async t => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = resolve(mkdtempSync(".agent-bus-out/stranded-"));
  const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce" } });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const owner = generate();
  const call = async (method, path, fields) => {
    const body = fields && JSON.stringify(fields);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(owner, { method, path, body }) } });
    return { status: response.status, body: await response.json() };
  };
  await call("POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
  const publish = (project, id, agent) => call("POST", "/session/chat", { project, session: id, total: 0, turns: [], meta: { agent } });
  for (const [project, agent, expected] of [["same", "claude", "s2"], ["other", "codex", "s1"]]) {
    await publish(project, "s1", "claude");
    const { id } = (await call("POST", "/session/prompt", { project, text: "Morning. Catch me up" })).body;
    await call("POST", "/session/prompt/claim", { id, host: "mac" });
    const ack = await call("POST", "/session/prompt/ack", { id, host: "mac", outcome: "no_agent", error: "No agent" });
    assert.equal(ack.body.status, "held");
    await new Promise(done => setTimeout(done, 1100));
    await publish(project, "s2", agent);
    const claim = await call("POST", "/session/prompt/claim", { id, host: "mac" });
    assert.equal(claim.status, 200, JSON.stringify(claim.body));
    assert.equal(claim.body.prompt.session, expected);
  }
});

test("a message sent before the hub knows any session reaches the first one", async t => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const dir = resolve(mkdtempSync(".agent-bus-out/unbound-"));
  const hub = await startTestHub({ dir });
  t.after(async () => { await hub.stop(); rmSync(dir, { recursive: true, force: true }); });
  const post = async (path, fields) => (await fetch(hub.base + path, { method: "POST", body: JSON.stringify(fields),
    headers: { "content-type": "application/json" } })).json();
  const { id } = await post("/session/prompt", { project: "demo", text: "Morning" });
  await post("/session/prompt/claim", { id, host: "mac" });
  assert.equal((await post("/session/prompt/ack", { id, host: "mac", outcome: "no_agent" })).status, "held");
  await new Promise(done => setTimeout(done, 1100));
  await post("/session/chat", { project: "demo", session: "s1", total: 0, turns: [], meta: { agent: "claude" } });
  assert.equal((await post("/session/prompt/claim", { id, host: "mac" })).prompt.session, "s1");
});

test("the owner can answer a question without holding the orchestrator lease", async () => {
  const messages = [{ id: 7, kind: "ask", from: session, to: "owner", project: "demo" },
    { id: 8, kind: "delivery", from: session, to: "owner", project: "demo" },
    { id: 9, kind: "ask", from: "seat:demo", to: session, project: "demo" }];
  const ctx = { state: { peers: {}, tasks: [], messages, projectMeta: {} }, scopeAllows: identity => identity.owner,
    leases: { policies: new Map([["demo", []]]), now: () => 0, store: { locked: (_, run) => run(null) } },
    json: (_, status) => status };
  const human = { trusted: true, pubkey: "k", identity: { name: "owner", kind: "human", owner: true } };
  const send = (input, auth = human) => withLease({ ctx, auth, path: "/send", project: "demo",
    input: { to: session, text: "Yes", re: 7, ...input } }, () => 200);
  assert.equal(await send({}), 200);
  for (const input of [{ re: undefined }, { re: 8 }, { re: 9, to: "seat:demo" }, { to: "seat:demo" },
    { kind: "contract" }, { text: "Contract #12: build it" }]) {
    assert.equal(await send(input), 409, JSON.stringify(input));
  }
  assert.equal(await send({}, { ...human, trusted: false }), 409);
  assert.equal(await send({}, { ...human, identity: { ...human.identity, kind: "agent" } }), 409);
  assert.equal(await send({}, { ...human, identity: { ...human.identity, owner: false } }), 409);
});
