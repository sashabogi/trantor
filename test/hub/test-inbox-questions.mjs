import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { createDuty } from "../../hub/duty.mjs";
import { SCHEMA_SQL } from "../../lib/store-contract.mjs";

const root = new URL("../..", import.meta.url).pathname;
mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(join(root, ".agent-bus-out/inbox-questions-"));
const hub = await startTestHub({ dir });
let checks = 0;
const check = (name, fn) => { fn(); console.log(`ok ${++checks} - ${name}`); };
const api = async (path, body, status = 200) => {
  const response = await fetch(hub.base + path, { method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const payload = await response.json();
  assert.equal(response.status, status, JSON.stringify(payload));
  return payload;
};
const mailbox = async session => (await api(`/inbox?session=${encodeURIComponent(session)}&peek=1`)).messages;
try {
  const { task } = await api("/task", { project: "demo", title: "Release target", by: "orch:demo", assignee: "seat:demo" });
  const client = new Client({ name: "inbox-question-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: root,
      env: drillEnv({ HOME: dir, RELAY_URL: hub.base, RELAY_SESSION: "seat:demo", RELAY_PROJECT: "demo", TRANTOR_SEAT: "1", TRANTOR_NO_UPDATE_CHECK: "1" }), stderr: "pipe" }));
    const result = await client.callTool({ name: "relay_ask", arguments: { card: task.id, to: "owner", question: "Where should we release?", options: ["Staging", "Wait"] } });
    assert.ok(!result.isError, JSON.stringify(result));
    for (const options of [[], ["Only one"], ["a", "b", "c", "d", "e"]]) {
      const refused = await client.callTool({ name: "relay_ask", arguments: { card: task.id, to: "owner", question: "Which?", options } });
      assert.equal(refused.isError, true);
    }
    check("MCP accepts authored options and rejects outside 2–4", () => assert.ok(!result.isError));
  } finally { await client.close(); }
  const question = (await mailbox("owner")).find(message => message.kind === "ask");
  check("owner receives exact choices and an open subject after ask auto-blocks the card", () => {
    assert.deepEqual(question.options, ["Staging", "Wait"]);
    assert.equal(question.inboxQuestion.state, "open");
    assert.deepEqual(question.refs, [task.id]);
  });
  let rejectedOptions = 0;
  for (const options of [[], ["only"], ["yes", ""], ["a", "b", "c", "d", "e"], "yes"]) {
    await api("/send", { from: "seat:demo", to: "owner", project: "demo", kind: "ask", text: "Which?", options }, 400);
    rejectedOptions++;
  }
  check("HTTP send validates options independently of MCP", () => assert.equal(rejectedOptions, 5));
  await api("/task/update", { id: task.id, status: "doing", by: "seat:demo", note: "Carrying on with the other parts" });
  const kept = (await mailbox("owner")).find(message => message.id === question.id);
  check("the asker moving its own card on leaves the unanswered question open (#17838)", () => assert.equal(kept.inboxQuestion.state, "open"));
  await api("/task/update", { id: task.id, status: "blocked", by: "orch:demo", note: "Waiting again" });
  await api("/task/update", { id: task.id, status: "doing", by: "orch:demo", note: "Decision already handled" });
  const moved = (await mailbox("owner")).find(message => message.id === question.id);
  check("a card moved by somebody else leaves the unanswered question open (#17933)", () => assert.equal(moved.inboxQuestion.state, "open"));
  await api("/send", { from: "hub", to: "owner", project: "demo", kind: "alert", text: "HOLLOW: where is the SHA?" });
  await api("/send", { from: "seat:demo", to: "orch:demo", project: "demo", kind: "ask", text: "Need more scope?" });
  const ownerMail = await mailbox("owner");
  check("notices are excluded and orchestrator mail stays in its mailbox", () => {
    assert.equal(ownerMail.find(message => message.kind === "alert").inboxQuestion, undefined);
    assert.ok(!ownerMail.some(message => message.to === "orch:demo"));
  });
  await api("/people", { people: [{ id: "sam", name: "Sam", roles: ["owner"], about: "", projects: ["demo"] }] });
  await api("/send", { from: "seat:demo", to: "person:sam", project: "demo", kind: "ask", text: `❓ ask on #${task.id}: Which target?` });
  const personMail = await mailbox("person:sam");
  check("person asks stay exact-recipient and omitted options stay absent", () => {
    assert.equal(personMail.length, 1);
    assert.equal(personMail[0].inboxQuestion.state, "open");
    assert.equal(personMail[0].options, undefined);
    assert.ok(!ownerMail.some(message => message.to === "person:sam"));
  });
  const now = Date.now();
  const dutySession = process.env.RELAY_DUTY_SESSION || "duty:demo";
  const dutyState = { dutySession, seq: 1, tasks: [], projectMeta: {}, events: [],
    peers: { [dutySession]: { lastSeen: now } },
    messages: [{ id: 1, ts: now - 180_000, from: "hub", to: "orch:demo", project: "demo", kind: "alert", text: "HOLLOW #10: review evidence" }] };
  const duty = createDuty({ state: dutyState, now: () => now, appendEvent() {}, appendTaskLog() {},
    copyTask: row => row, canon: value => value, markDirty() {}, pushToStreams() {}, OVERSEER_TICK_MS: 60_000 });
  duty.dutyTick();
  check("duty chases the orchestrator's undelivered notice without asking the operator", () => {
    assert.equal(dutyState.messages.length, 2);
    assert.equal(dutyState.messages[1].to, dutySession);
    assert.match(dutyState.messages[1].text, /orch:demo/);
    assert.ok(!dutyState.messages.some(message => message.to === "owner"));
  });
  const log = [];
  const pool = { query: async (sql, values) => {
    log.push({ sql, values });
    if (sql.includes("SELECT * FROM messages")) return { rows: [{ id: 1, ts: 1, from_session: "seat:demo", to_session: "owner", kind: "ask", options: ["Staging", "Wait"] }] };
    return { rows: [{ id: 1 }] };
  } };
  const store = new PgStore({ pool });
  await store.appendMessage("local", question);
  check("Postgres binds options as JSON and reloads them", () => {
    assert.match(SCHEMA_SQL, /ALTER TABLE messages ADD COLUMN IF NOT EXISTS options JSONB/);
    assert.match(log[0].sql, /\$11::jsonb/);
    assert.deepEqual(JSON.parse(log[0].values[10]), question.options);
  });
  assert.deepEqual((await store.readInbox("local", "owner", 0, { peek: true })).messages[0].options, question.options);
  console.log(`${checks} Inbox contract checks passed`);
} finally { await hub.stop(); rmSync(dir, { recursive: true, force: true }); }
