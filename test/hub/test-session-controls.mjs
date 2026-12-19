import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";

const scratch = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, "controls-"));
const hub = await startTestHub({ dir, env: { RELAY_AUTH: "enforce" } });
async function request(key, method, path, fields) {
  const body = fields === undefined ? undefined : JSON.stringify(fields);
  const response = await fetch(hub.base + path, { method, headers: { "content-type": "application/json", ...signRequest(key, { method, path, body }) }, body });
  return { status: response.status, body: await response.json() };
}
try {
  const owner = generate();
  assert.equal((await request(owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] })).status, 200);
  async function phone(role, project) {
    const key = generate();
    const invite = await request(owner, "POST", "/invite", { scopes: [{ project, role }], kind: "human" });
    assert.equal((await request(key, "POST", "/enroll", { token: invite.body.token, name: role + project, kind: "human" })).status, 200);
    return key;
  }
  const approver = await phone("approver", "demo");
  const writer = await phone("write", "demo");
  const foreign = await phone("approver", "other");
  const controls = { models: [{ value: "opus", label: "Opus" }], modes: [{ value: "plan", label: "Plan" }], permissions: [{ value: "auto", label: "Full auto" }], mode: "default", permission: "prompt" };
  const publish = session => request(owner, "POST", "/session/chat", { project: "demo", session, total: 0, turns: [], meta: { model: "claude-sonnet", controls } });
  assert.equal((await publish("s1")).status, 200);
  assert.deepEqual((await request(approver, "GET", "/session/chat?project=demo")).body.meta.controls, controls);
  const change = { project: "demo", session: "s1", dial: "permission", value: "auto" };
  assert.equal((await request(writer, "POST", "/session/control", change)).status, 403);
  assert.equal((await request(foreign, "POST", "/session/control", change)).status, 403);
  assert.equal((await request(approver, "POST", "/session/control", { ...change, value: "shell" })).status, 400);
  assert.equal((await request(approver, "POST", "/session/control", { ...change, session: "old" })).status, 409);
  const queued = await request(approver, "POST", "/session/control", change);
  assert.equal(queued.status, 200);
  const id = queued.body.id;
  assert.equal((await request(approver, "POST", "/session/prompt/claim", { id, host: "phone" })).status, 403);
  const claimed = await request(owner, "POST", "/session/prompt/claim", { id, host: "mac" });
  assert.equal(claimed.body.prompt.kind, "control");
  assert.equal(claimed.body.prompt.session, "s1");
  assert.equal(claimed.body.prompt.value, "auto");
  assert.equal((await request(owner, "POST", "/session/prompt/ack", { id, host: "mac", outcome: "blocked", error: "A prompt is open" })).status, 200);
  const receipt = await request(approver, "GET", `/session/prompt?id=${id}`);
  assert.equal(receipt.body.status, "failed", "controls never wait in the text prompt held queue");
  assert.equal(receipt.body.error, "A prompt is open");
  assert.equal((await request(approver, "GET", "/session/chat?project=demo")).body.meta.controls.permission, "prompt", "queued intent never replaces actual state");
  await publish("s2");
  assert.equal((await request(approver, "POST", "/session/control", change)).status, 409);
  for (const [dial, value] of [["model", "opus"], ["mode", "plan"]]) {
    assert.equal((await request(approver, "POST", "/session/control", { ...change, session: "s2", dial, value })).status, 200);
  }
  console.log("session controls: scoped queue, claim, failure, stale-session and readback checks passed");
} finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
