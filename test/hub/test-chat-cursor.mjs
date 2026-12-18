import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSessionRuntime } from "../../hub/routes/session.mjs";

test("cursor probe avoids transcript bytes and detects an empty hub mirror", async () => {
  const runtime = createSessionRuntime({ state: { sessionPrompts: [] }, markDirty() {},
    appendEvent() {}, pushEventToStreams() {}, now: () => 1 });
  let response;
  const ctx = { body: async req => req.payload, canon: value => value,
    json: (_res, status, body) => { response = { status, body }; return true; } };
  const call = (method, q, payload) => runtime.route({ req: { method, payload }, res: {},
    P: "/session/chat", q, auth: { identity: { name: "mac" } }, ctx });
  await call("GET", { project: "p", cursor: "1" });
  assert.deepEqual(response.body, { session: "", have: 0 });
  await call("POST", {}, { project: "p", session: "s", total: 2,
    turns: [{ idx: 0, blocks: [{ text: "x".repeat(200_000) }] }] });
  await call("GET", { project: "p", cursor: "1" });
  assert.deepEqual(response.body, { session: "s", have: 1 });
  assert.ok(JSON.stringify(response.body).length < 50);
  await call("GET", { project: "p" });
  assert.equal(response.body.turns[0].blocks[0].text.length, 200_000);
  await call("POST", {}, { project: "p", session: "new", total: 0, turns: [] });
  await call("GET", { project: "p", cursor: "1" });
  assert.deepEqual(response.body, { session: "new", have: 0 });
});
