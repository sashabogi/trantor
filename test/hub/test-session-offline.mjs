import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createSessionRuntime } from "../../hub/routes/session.mjs";

import { createStoreRuntime } from "../../hub/store.mjs";
import { routeCards } from "../../hub/routes/cards.mjs";

const scratch = new URL("../../.agent-bus-out/", import.meta.url).pathname;
const day = 86400000;
function fixture(state = {}, attachmentsDir, markDirty = () => {}) {
  const events = [], pushed = [];
  const runtime = createSessionRuntime({ state, attachmentsDir, markDirty,
    appendEvent: (type, project, by, fields) => events.push({ type, project, by, ...fields }),
    pushEventToStreams: event => pushed.push(event) });
  async function post(path, data, expected = 200) {
    let result;
    await runtime.route({ req: { method: "POST" }, res: {}, P: "/session/" + path,
      auth: { identity: { name: "owner" } }, ctx: { canon: x => x, body: async () => data,
        json: (_, code, value) => { assert.equal(code, expected, JSON.stringify(value)); result = value; } } });
    return result;
  }
  const mirror = (session, agent = "codex", project = "demo") =>
    post("chat", { project, session, total: 0, turns: [], meta: { agent } });
  async function chat(project, query = {}) {
    let result;
    await runtime.route({ req: { method: "GET" }, res: {}, P: "/session/chat", q: { project, ...query },
      ctx: { canon: x => x, json: (_, code, value) => { assert.equal(code, 200); result = value; } } });
    return result;
  }
  return { state, events, pushed, post, mirror, chat, forgetChat: runtime.forgetChat, sweep: runtime.expireQueued };
}

test("offline photos survive restart, release in order once, and respect cancellation", async t => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const hub = fixture({}, dir);
  await hub.mirror("old");
  const jpeg = Buffer.from([255, 216, 255, 1]);
  const attachments = [{ name: "one.jpg", data: jpeg.toString("base64") }];
  for (const text of ["one", "cancel", "three"]) {
    await hub.post("prompt", { project: "demo", text, attachments });
  }
  for (const p of hub.state.sessionPrompts) p.ts -= 121000;
  assert.equal(hub.sweep(), true);
  assert.equal(hub.sweep(), false);
  assert.deepEqual(hub.events.filter(e => e.type === "chat.prompt.held").map(e => e.promptId), [1, 2, 3]);
  await hub.post("prompt/cancel", { id: 2 });
  const restarted = fixture(structuredClone(hub.state), dir);
  assert.deepEqual(readdirSync(dir).sort(), ["1-0.jpg", "3-0.jpg"]);
  await restarted.mirror("other", "codex", "elsewhere");
  await restarted.post("prompt/claim", { id: 1, host: "a" }, 409);
  await restarted.mirror("new");
  await restarted.mirror("new");
  await restarted.post("prompt/claim", { id: 3, host: "b" }, 409);
  for (const id of [1, 3]) {
    const { prompt } = await restarted.post("prompt/claim", { id, host: "a" });
    assert.equal(prompt.session, "new");
    assert.deepEqual(readFileSync(join(dir, id + "-0.jpg")), jpeg);
    await restarted.post("prompt/claim", { id, host: "b" }, 409);
    await restarted.post("prompt/ack", { id, host: "a", outcome: "delivered" });
  }
  assert.deepEqual(restarted.pushed.filter(e => e.type === "chat.prompt").map(e => e.id), [1, 3]);
  assert.deepEqual(readdirSync(dir), []);
  const again = fixture(structuredClone(restarted.state), dir);
  await again.mirror("later");
  for (const id of [1, 2, 3]) await again.post("prompt/claim", { id, host: "b" }, 409);
});

test("first returning mirror can discover the timeout but cannot redirect to another agent", async () => {
  const hub = fixture();
  await hub.mirror("old");
  await hub.post("prompt", { project: "demo", text: "continue" });
  hub.state.sessionPrompts[0].ts -= 121000;
  await hub.mirror("new", "claude");
  const { prompt } = await hub.post("prompt/claim", { id: 1, host: "a" });
  assert.equal(prompt.session, "old");
});

test("momentary actions, stale claims and messages past the offline deadline expire", () => {
  const ts = Date.now() - 301000;
  const rows = [{ kind: "crew", action: "up" }, { kind: "crew", action: "start" },
    { kind: "answer", choice: "allow" }, { kind: "answer", picks: [1] }, { kind: "control", dial: "mode" },
    { status: "claimed", claimedAt: ts }, { ts: ts - day }, { kind: "prompt" }]
    .map((row, i) => ({ id: i + 1, project: "demo", status: "queued", text: "go", ts, ...row }));
  const hub = fixture({ sessionPrompts: rows });
  hub.sweep();
  assert.ok(rows.slice(0, -1).every(row => row.status === "expired"));
  assert.match(rows[6].error, /never delivered.*send.*again/i);
  assert.equal(rows.at(-1).status, "held");
});

test("200 offline messages retain their slots until cancelled or expired", async () => {
  const ts = Date.now() - 121000;
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: i + 1, project: "demo", status: "queued", text: "go", ts }));
  const hub = fixture({ sessionPrompts: rows, sessionPromptSeq: 200 });
  await hub.post("prompt", { project: "demo", text: "full" }, 429);
  await hub.post("prompt/cancel", { id: 1 });
  await hub.post("prompt", { project: "demo", text: "fits" });
  assert.equal(rows.length, 200);
  assert.equal(rows[0].id, 2);
  assert.equal(rows.at(-1).id, 201);
});

test("a lost claim stays terminal and cancellation advances the same project's queue", async () => {
  const hub = fixture();
  for (const text of ["lost", "cancel", "last"]) await hub.post("prompt", { project: "demo", text });
  for (const p of hub.state.sessionPrompts) p.ts -= 121000;
  await hub.mirror("first");
  const claim = await hub.post("prompt/claim", { id: 1, host: "a" });
  assert.equal(claim.prompt.session, "first");
  const restarted = fixture(structuredClone(hub.state));
  await restarted.mirror("first");
  await restarted.post("prompt/claim", { id: 1, host: "b" }, 409);
  await restarted.post("prompt/claim", { id: 2, host: "b" }, 409);
  restarted.state.sessionPrompts[0].claimedAt -= 301000;
  restarted.sweep();
  assert.equal(restarted.state.sessionPrompts[0].status, "expired");
  await restarted.post("prompt/claim", { id: 1, host: "b" }, 409);
  await restarted.post("prompt/cancel", { id: 2 });
  assert.deepEqual(restarted.pushed.filter(e => e.type === "chat.prompt").map(e => e.id), [2, 3]);
  await restarted.post("prompt/claim", { id: 3, host: "b" });
});

test("a brief reconnection cannot renew the 24 hour deadline", async () => {
  const hub = fixture();
  await hub.post("prompt", { project: "demo", text: "time sensitive" });
  const row = hub.state.sessionPrompts[0];
  row.ts -= 121000;
  hub.sweep();
  const deadline = row.heldAt + day;
  await hub.mirror("first");
  row.ts -= 121000;
  hub.sweep();
  assert.equal(row.offlineUntil, deadline);
  row.offlineUntil = Date.now() - 1;
  await hub.mirror("second");
  assert.equal(row.status, "expired");
  assert.match(row.error, /never delivered.*send.*again/i);
  await hub.post("prompt/claim", { id: 1, host: "a" }, 409);
});

test("a phone can address the last Mac after a file-store restart without restoring chat content", async t => {
  mkdirSync(scratch, { recursive: true });
  const dir = mkdtempSync(join(scratch, "chat-host-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const DATA = join(dir, "bus.json");
  const store = await createStoreRuntime({ DATA });
  const hub = fixture(store.state, undefined, store.markDirty);
  await hub.mirror("first");
  await hub.post("chat", { project: "demo", host: "laptop", session: "second", total: 1,
    meta: { agent: "claude", blocked: true }, turns: [{ idx: 0, blocks: [{ text: "private turn" }] }] });
  await store.flush();
  assert.ok(!readFileSync(DATA, "utf8").includes("private turn"));
  const restart = await createStoreRuntime({ DATA });
  const phone = fixture(restart.state, undefined, restart.markDirty);
  assert.deepEqual(await phone.chat("demo"), { host: "laptop", session: "second", meta: { agent: "claude" },
    total: 0, turns: [], updatedAt: 0, prompt: null });
  assert.deepEqual(await phone.chat("demo", { cursor: "1" }), { session: "", have: 0 });
  assert.equal((await phone.chat("other")).host, "");
  await phone.post("prompt", { project: "demo", session: "first", text: "stale" }, 409);
  await phone.post("prompt", { project: "demo", session: "second", text: "send" });
  const row = phone.state.sessionPrompts[0];
  assert.equal(row.agent, "claude");
  assert.equal(row.status, "queued");
  row.ts -= 121000;
  phone.sweep();
  assert.equal(row.status, "held");
  await phone.mirror("third", "claude");
  assert.equal(row.status, "queued");
  assert.equal(row.session, "third");
});

test("project deletion forgets both the running and saved chat destination", async () => {
  const hub = fixture({ tasks: [], peers: {}, messages: [], projectMeta: {}, events: [] });
  await hub.mirror("one");
  await hub.mirror("two", "codex", "other");
  await routeCards({ req: { method: "POST" }, P: "/project/delete", ctx: {
    state: hub.state, forgetChat: hub.forgetChat, body: async () => ({ project: "demo" }),
    markDirty() {}, json: (_, code) => assert.equal(code, 200) } });
  assert.equal((await hub.chat("demo")).host, "");
  const restarted = fixture(structuredClone(hub.state));
  assert.equal((await restarted.chat("demo")).host, "");
  assert.equal((await restarted.chat("other")).session, "two");
});
