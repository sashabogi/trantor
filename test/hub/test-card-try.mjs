#!/usr/bin/env node
// #17891: a card the operator can try. Who asks, who answers, what the orchestrator hears, and who leaves it alone.
import { drillEnv, scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { captureWaiting } from "../../hub/capture-waiting.mjs";
import { staleTesting } from "../../hub/testing-reminder.mjs";
import { loadOrCreate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

scrubIdentityEnv();
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "card-try-"));
const busDir = join(dir, ".agent-bus");
mkdirSync(busDir, { recursive: true });
Object.assign(process.env, { HOME: dir, AGENT_BUS_DIR: busDir });
const project = "tp", ORCH = "mac:tp", SEAT = "codex:tp";
const ASK = { what: "Open the board and tap a question", lookFor: "It folds to one line with Undo", build: "TestFlight 21" };
let hub, owner, orch, seat, phone;

async function call(identity, method, path, payload) {
  const body = payload && JSON.stringify(payload);
  const res = await fetch(hub.base + path, { method, body,
    headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
  return { status: res.status, json: await res.json() };
}
const post = (who, path, payload) => call(who, "POST", path, payload);
const update = (who, by, payload) => post(who, "/task/update", { by, ...payload });
const answer = (who, payload) => post(who, "/task/try-answer", payload);
const card = async id => (await call(orch, "GET", `/card?project=${project}&id=${id}`)).json.task;
const slim = async (who, id) => (await call(who, "GET", `/tasks?project=${project}&fields=slim`)).json.tasks.find(t => t.id === id);
const heard = async id => (await call(orch, "GET", `/inbox?session=${encodeURIComponent(ORCH)}&since=0&peek=1`)).json.messages
  .filter(m => m.text.startsWith(`#${id},`));

async function enroll(name, { kind = "agent", role = "write", scope = project, register = null } = {}) {
  const identity = loadOrCreate(name, kind);
  const inv = await post(owner, "/invite", { scopes: [{ project: scope, role }], ttlSec: 600, kind });
  assert.equal((await post(identity, "/enroll", { token: inv.json.token, name, kind })).status, 200);
  if (register) assert.equal((await post(identity, "/register", { session: name, project, ...register })).status, 200);
  return identity;
}
const boot = () => startTestHub({ dir, env: { AGENT_BUS_DIR: busDir, RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu" } });

before(async () => {
  hub = await boot();
  owner = loadOrCreate("operator", "human");
  assert.equal((await post(owner, "/enroll", { name: "operator", kind: "human" })).status, 200);
  orch = await enroll(ORCH, { register: { kind: "orch" } });
  seat = await enroll(SEAT, { register: { kind: "agent", persona: "codex", agent: "codex", adapterVersion: "1", role: "seat" } });
  phone = await enroll("phone", { kind: "human", role: "approver", scope: "*" });
});
after(async () => { await hub?.stop(); rmSync(dir, { recursive: true, force: true }); });

const make = async (extra = {}) => {
  const r = await post(orch, "/task", { project, title: "board", assignee: SEAT, status: "testing", by: ORCH, tryIt: ASK, ...extra });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.task;
};

test("an orchestrator sets it, the phone's board read shows it, and the card log says so", async () => {
  const t = await make();
  const { id, at, by, ...words } = t.tryIt;
  assert.deepEqual(words, ASK);
  assert.equal(by, ORCH);
  assert.ok(id && at > 0);
  assert.deepEqual((await slim(phone, t.id)).tryIt, t.tryIt);
  assert.match((await card(t.id)).log.at(-1).text, /^ready to try: Open the board.*Look for: It folds.*TestFlight 21/);
  const plain = await make({ tryIt: undefined, status: "doing" });
  assert.equal("tryIt" in plain, false);
  const moved = await update(orch, ORCH, { id: plain.id, status: "testing", tryIt: { what: "a", lookFor: "b" } });
  assert.equal(moved.json.task.tryIt.what, "a", "in the same request as the move");
  assert.equal((await update(owner, "operator", { id: plain.id, tryIt: ASK })).json.task.tryIt.by, "operator");
});

test("a seat cannot set, change or take it back, and nothing else in its request happens", async () => {
  const t = await make();
  for (const tryIt of [{ what: "x", lookFor: "y" }, null]) {
    const r = await update(seat, SEAT, { id: t.id, tryIt, title: "mine" });
    assert.equal(r.status, 403);
    assert.match(r.json.error, /only the orchestrator or the operator/);
  }
  assert.equal((await post(seat, "/task", { project, title: "s", status: "testing", tryIt: ASK, by: SEAT })).status, 403);
  const now = await card(t.id);
  assert.deepEqual([now.title, now.tryIt], ["board", t.tryIt]);
});

test("limits: too long, missing or unknown parts are refused whole, and only in testing", async () => {
  const t = await make();
  const bad = [{ ...ASK, what: "x".repeat(141) }, { ...ASK, lookFor: "x".repeat(201) }, { ...ASK, build: "x".repeat(41) }, { what: "only" },
    { ...ASK, what: "  " }, { ...ASK, more: 1 }, "text", [], { ...ASK, what: "use sk-" + "a1".repeat(12) }];
  for (const tryIt of bad) {
    const r = await update(orch, ORCH, { id: t.id, tryIt, title: "changed" });
    assert.equal(r.status, 400, JSON.stringify([tryIt, r.json]));
    assert.doesNotMatch(r.json.error, /a1a1/);
  }
  assert.equal((await card(t.id)).title, "board");
  const edge = { what: "w".repeat(140), lookFor: "l".repeat(200), build: "b".repeat(40) };
  assert.equal((await update(orch, ORCH, { id: t.id, tryIt: edge })).status, 200);
  assert.equal((await update(orch, ORCH, { id: t.id, status: "doing", tryIt: ASK })).status, 409);
  assert.equal((await post(orch, "/task", { project, title: "t", status: "todo", tryIt: ASK, by: ORCH })).status, 409);
});

test("it clears when the card leaves testing, when it is taken back, and a replacement is a new question", async () => {
  const t = await make();
  const again = (await update(orch, ORCH, { id: t.id, tryIt: ASK })).json.task;
  assert.deepEqual(again.tryIt, t.tryIt, "the same words again are the same question");
  const other = (await update(orch, ORCH, { id: t.id, tryIt: { ...ASK, build: "TestFlight 22" } })).json.task;
  assert.notEqual(other.tryIt.id, t.tryIt.id);
  assert.equal("tryIt" in (await update(orch, ORCH, { id: t.id, tryIt: null })).json.task, false);
  const m = await make();
  assert.equal("tryIt" in (await update(seat, SEAT, { id: m.id, status: "doing" })).json.task, false);
  assert.equal("tryIt" in (await update(orch, ORCH, { id: m.id, status: "testing" })).json.task, false, "and it does not come back");
  const asked = await make();
  await post(seat, "/send", { from: SEAT, to: ORCH, project, kind: "ask", text: `❓ ask on #${asked.id}: which one?` });
  const blocked = await card(asked.id);
  assert.deepEqual([blocked.status, "tryIt" in blocked], ["blocked", false]);
});

test("It works: the operator's words go on the card log and to the orchestrator once, and the card stays where it is", async () => {
  const t = await make();
  const r = await answer(phone, { id: t.id, ok: true, tryId: t.tryIt.id, text: "nice and quick" });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.told, ORCH);
  const now = await card(t.id);
  assert.deepEqual([now.status, "tryIt" in now], ["testing", false]);
  assert.deepEqual([now.log.at(-1).by, now.log.at(-1).text], ["phone", "It works: nice and quick"]);
  for (const repeat of [{ tryId: t.tryIt.id }, {}]) {
    const same = await answer(phone, { id: t.id, ok: true, text: "nice and quick", ...repeat });
    assert.deepEqual([same.status, same.json.deduped, same.json.message], [200, true, r.json.message]);
  }
  assert.equal((await answer(phone, { id: t.id, ok: false, text: "wait, no" })).status, 409, "the first answer counts");
  const [message, ...more] = await heard(t.id);
  assert.deepEqual(more, []);
  assert.deepEqual([message.id, message.from, message.to], [r.json.message, "phone", ORCH]);
  assert.notEqual(message.wake, false);
  assert.match(message.text, /on TestFlight 21: Open the board[\s\S]*It works\. "nice and quick"/);
  assert.equal((await card(t.id)).log.length, now.log.length);
});

test("Not right carries his words and needs some", async () => {
  const t = await make();
  assert.equal((await answer(phone, { id: t.id, ok: false })).status, 400);
  assert.equal((await answer(phone, { id: t.id, ok: false, text: "  " })).status, 400);
  assert.equal((await answer(phone, { id: t.id, ok: "yes", text: "x" })).status, 400);
  assert.equal((await answer(phone, { id: t.id, ok: false, text: "x".repeat(1001) })).status, 400);
  assert.equal((await answer(phone, { id: t.id, ok: false, text: "key sk-" + "a1".repeat(12) })).status, 400);
  assert.ok((await card(t.id)).tryIt, "a refused answer leaves the question open");
  const words = "The text is cut off\nwhen I turn the phone";
  assert.equal((await answer(phone, { id: t.id, ok: false, text: words })).status, 200);
  assert.equal((await card(t.id)).log.at(-1).text, "Not right: " + words);
  assert.ok((await heard(t.id))[0].text.includes(words));
});

test("two taps at the same time give one message, and a late answer cannot reach a newer question", async () => {
  const t = await make();
  const both = await Promise.all([1, 2].map(() => answer(phone, { id: t.id, ok: true, tryId: t.tryIt.id })));
  assert.deepEqual(both.map(r => r.status), [200, 200]);
  assert.equal((await heard(t.id)).length, 1);
  const next = (await update(orch, ORCH, { id: t.id, tryIt: { ...ASK, build: "TestFlight 22" } })).json.task;
  assert.equal((await answer(phone, { id: t.id, ok: true, tryId: t.tryIt.id })).json.deduped, true);
  assert.equal((await answer(phone, { id: t.id, ok: true, tryId: "another" })).status, 409);
  assert.equal((await card(t.id)).tryIt.id, next.tryIt.id, "still open");
  assert.equal((await answer(phone, { id: t.id, ok: true, tryId: next.tryIt.id })).status, 200);
  assert.equal((await heard(t.id)).length, 2);
});

test("only a person with approver rights in this project answers", async () => {
  const t = await make();
  const writer = await enroll("writer", { kind: "human" });
  const elsewhere = await enroll("elsewhere", { kind: "human", role: "approver", scope: "other" });
  const agent = await enroll("robot:tp", { role: "approver" });
  for (const who of [orch, seat, writer, elsewhere, agent]) assert.equal((await answer(who, { id: t.id, ok: true })).status, 403);
  assert.ok((await card(t.id)).tryIt);
  assert.equal((await answer(owner, { id: t.id, ok: true })).status, 200);
  assert.equal((await answer(owner, { id: 999999, ok: true })).status, 404);
  const quiet = await make({ tryIt: undefined });
  assert.equal((await answer(phone, { id: quiet.id, ok: true })).status, 409);
});

test("a sweep passes it by, and question and answer survive a hub restart", async () => {
  const waiting = await make(), done = await make(), plain = await make({ tryIt: undefined });
  await answer(phone, { id: done.id, ok: true });
  const swept = (await post(owner, "/sweep", { project, olderMs: 0, dryRun: true })).json.candidates.map(c => c.id);
  assert.ok(swept.includes(plain.id) && swept.includes(done.id));
  assert.equal(swept.includes(waiting.id), false);
  await new Promise(resolve => setTimeout(resolve, 1200));
  await hub.stop(); hub = await boot();
  assert.deepEqual((await card(waiting.id)).tryIt, waiting.tryIt);
  assert.equal((await answer(phone, { id: done.id, ok: true })).json.deduped, true);
  assert.equal((await heard(done.id)).length, 1);
});

test("the reminder waits for the operator's answer and then starts over, and a ticket waits on the operator", () => {
  const hour = 3_600_000, time = 100 * hour;
  const task = { id: 1, project, status: "testing", source: "capture", assignee: SEAT, ts: hour,
    history: [{ from: "doing", to: "testing", ts: hour }] };
  const ctx = { now: () => time, ONLINE_MS: 300_000,
    state: { projectMeta: {}, messages: [], tasks: [task], peers: { [ORCH]: { kind: "orch", project, lastSeen: time } } } };
  assert.equal(staleTesting(ctx, task).since, hour);
  task.tryIt = { ...ASK, id: "q", by: ORCH, at: 50 * hour };
  assert.equal(staleTesting(ctx, task), null);
  const waiting = captureWaiting(ctx, task);
  assert.deepEqual([waiting.waiting_on, waiting.waiting_since], ["operator", new Date(50 * hour).toISOString()]);
  delete task.tryIt;
  task.tryAnswer = { ok: false, at: 98 * hour };
  assert.equal(staleTesting(ctx, task), null, "two hours after the answer");
  task.tryAnswer.at = 90 * hour;
  assert.equal(staleTesting(ctx, task).since, 90 * hour);
});

test("the tools set it, show it, take it back, and tell a refused seat why", async () => {
  const open = async session => {
    const client = new Client({ name: "card-try", version: "1" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(ROOT, "mcp.mjs")], cwd: dir, stderr: "ignore",
      env: drillEnv({ HOME: dir, AGENT_BUS_DIR: busDir, RELAY_URL: hub.base, RELAY_SESSION: session, RELAY_PROJECT: project,
        TRANTOR_NO_UPDATE_CHECK: "1" }) }));
    return client;
  };
  const a = await open(ORCH), b = await open(SEAT);
  const tool = (client, name, args) => client.callTool({ name, arguments: args });
  try {
    const added = await tool(a, "relay_task_add", { title: "via tool", status: "testing", assignee: SEAT, tryIt: ASK });
    assert.match(added.content[0].text, /waiting for the operator to try it/);
    const id = Number(/#(\d+)/.exec(added.content[0].text)[1]);
    const refused = await tool(b, "relay_task_move", { id, status: "testing", note: "n", tryIt: null });
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /REFUSED.*only the orchestrator/);
    const seen = await tool(b, "relay_board", { card: id });
    assert.match(seen.content[0].text, /waiting for the operator to try it: Open the board/);
    assert.equal(seen.structuredContent.card.tryIt.build, ASK.build);
    assert.equal((await tool(a, "relay_task_move", { id, status: "testing", note: "n", tryIt: null })).structuredContent.moved, true);
    assert.equal("tryIt" in await card(id), false);
  } finally { await a.close(); await b.close(); }
});
