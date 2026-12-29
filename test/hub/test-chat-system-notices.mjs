import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSessionRuntime } from "../../hub/routes/session.mjs";

test("session chat retains machine provenance and the Mac display setting", async () => {
  const runtime = createSessionRuntime({ state: { sessionPrompts: [] }, markDirty() {},
    appendEvent() {}, pushEventToStreams() {} });
  let response;
  const ctx = { body: async req => req.payload, canon: value => value,
    json: (_res, status, body) => { response = { status, body }; return true; } };
  const call = async (method, payload) => {
    await runtime.route({ req: { method, payload }, res: {}, P: "/session/chat", q: { project: "p" },
      auth: { identity: { name: "studio-mac" } }, ctx });
    assert.equal(response.status, 200);
    return response.body;
  };
  const text = "Stop hook feedback: Read the handoff before recapping.";
  const turns = [
    { idx: 0, role: "system", blocks: [{ kind: "system_notice", text }] },
    { idx: 1, role: "user", user_authored: true, blocks: [{ kind: "text", text }] },
  ];
  for (const systemMessages of ["all", "compact", "hide", "invalid"]) {
    await call("POST", { project: "p", session: "s", total: 2, turns, meta: { systemMessages } });
    const result = await call("GET");
    assert.deepEqual(result.turns, turns);
    assert.equal(result.meta.systemMessages, systemMessages === "invalid" ? "compact" : systemMessages);
  }
});
