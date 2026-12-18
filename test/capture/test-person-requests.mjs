import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";

const root = new URL("../..", import.meta.url).pathname;
mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(join(root, ".agent-bus-out/requests-"));
const env = drillEnv({ HOME: dir, RELAY_SESSION: "owner:demo", TRANTOR_NO_UPDATE_CHECK: "1" });
let hub;
let checks = 0;
const check = (name, fn) => { fn(); console.log(`ok ${++checks} - ${name}`); };
async function api(path, payload, status = 200) {
  const response = await fetch(hub.base + path, { method: payload === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  return body;
}
async function cli(args) {
  const proc = spawn(process.execPath, [join(root, "bin/capture-handoff.mjs"), ...args, "--json"], {
    cwd: root, env: { ...env, RELAY_URL: hub.base }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  proc.stdout.on("data", chunk => { stdout += chunk; });
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(proc, "close");
  assert.equal(code, 0, stdout + stderr);
  return JSON.parse(stdout);
}
async function stop() {
  await new Promise(resolve => setTimeout(resolve, 1200));
  const closed = once(hub.proc, "close");
  hub.proc.kill();
  await closed;
}
try {
  hub = await startTestHub({ dir });
  const roster = join(dir, "roster.json");
  const people = [{ id: "sam", name: "Sam", roles: ["design"], about: "Design decisions", projects: ["demo"] },
    { id: "alex1", name: "Alex", roles: [], about: "", projects: [] },
    { id: "alex2", name: "Alex", roles: [], about: "", projects: [] },
    { id: "outside", name: "Outside", roles: [], about: "", projects: ["other"] }];
  writeFileSync(roster, JSON.stringify({ people }));
  assert.deepEqual(await cli(["--roster", roster]), { people });
  await api("/people", { people: [...people, people[0]] }, 400);
  await api("/people", { people: [{ id: "bad" }] }, 400);
  check("invalid roster replacement preserves the stored roster", () => {});
  assert.deepEqual(await api("/people"), { people });
  const { task } = await api("/task", { project: "demo", title: "Choose design", by: "orch:demo", assignee: "seat:demo" });
  await api("/register", { session: "seat:demo", project: "demo", kind: "crew" });
  const ask = (to, card = task.id) => api("/send", { project: "demo", from: "seat:demo", to, kind: "ask", text: `❓ ask on #${card}: Which color?` });
  for (const [to, reason] of [["person:nobody", /Unknown/], ["person:Alex", /Ambiguous/], ["person:outside", /outside project/]]) {
    const refused = await api("/send", { project: "demo", from: "seat:demo", to, kind: "ask", text: `❓ ask on #${task.id}: Which?` }, 400);
    check(`refuses ${to}`, () => assert.match(refused.error, reason));
  }
  const client = new Client({ name: "request-test", version: "1" });
  let first;
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: root,
      env: { ...env, RELAY_URL: hub.base, RELAY_SESSION: "seat:demo", RELAY_PROJECT: "demo", TRANTOR_SEAT: "1" }, stderr: "pipe" }));
    first = await client.callTool({ name: "relay_ask", arguments: { card: task.id, question: "Which color?", to: "person:Sam" } });
    assert.ok(!first.isError, JSON.stringify(first));
  } finally { await client.close(); }
  const question = Number(first.content[0].text.match(/^ask #(\d+)/)[1]);
  const requests = await cli(["--requests"]);
  const request = requests.requests[0];
  check("MCP person ask creates assigned request with exact public question shape", () => {
    assert.equal(request.kind, "request");
    assert.equal(request.assignee, "person:sam");
    assert.equal(request.open_question, question);
    assert.deepEqual(request.thread, [{ id: question, from: "agent", by: "seat:demo", kind: "question", text: "Which color?", at: request.thread[0].at }]);
  });
  assert.equal((await api(`/card?id=${task.id}`)).task.status, "blocked");
  const contracts = await api("/contracts?session=seat%3Ademo");
  check("asker has an unanswered ask contract", () => assert.ok(contracts.contracts.some(row => row.id === question && !row.answered)));
  const text = join(dir, "answer.txt");
  writeFileSync(text, "Blue");
  const args = ["--answer-request", String(request.id), "--text-file", text, "--by", "Owner", "--key", randomUUID()];
  const answered = await cli(args);
  check("operator answer closes request", () => {
    assert.equal(answered.status, "done");
    assert.equal(answered.open_question, null);
    assert.equal(answered.thread.at(-1).from, "operator");
    assert.equal(answered.thread.at(-1).by, "Owner");
    assert.equal(answered.thread.at(-1).re, question);
  });
  assert.equal((await api(`/card?id=${task.id}`)).task.status, "doing");
  const inbox = await api("/inbox?session=seat%3Ademo");
  check("answer resumes original asker by reply id", () => assert.ok(inbox.messages.some(row => row.re === question && row.kind === "delivery")));
  assert.deepEqual(await cli(args), answered);
  const next = await ask("person:sam", request.id);
  const retry = await cli(args);
  check("retry cannot answer a subsequent question", () => {
    assert.equal(next.request, request.id);
    assert.equal(retry.status, "todo");
    assert.equal(retry.open_question, next.id);
    assert.equal(retry.thread.length, 3);
  });
  await stop();
  const snapshotPath = join(dir, "bus.json");
  const snapshot = JSON.parse(readFileSync(snapshotPath, "utf8"));
  snapshot.messages = [];
  writeFileSync(snapshotPath, JSON.stringify(snapshot));
  hub = await startTestHub({ dir });
  assert.deepEqual(await api("/people"), { people });
  assert.equal((await cli(args)).open_question, next.id);
  args[args.length - 1] = randomUUID();
  const afterRestart = await cli(args);
  check("roster, thread and keys survive restart and bus trimming", () => {
    assert.equal(afterRestart.open_question, null);
    assert.equal(afterRestart.thread.length, 4);
  });
  writeFileSync(roster, "[]");
  assert.deepEqual(await cli(["--roster", roster]), { people: [] });
  check("empty import replaces rather than merges roster", () => {});
  const capture = await api("/task", { project: "demo", title: "Capture check", by: "orch:demo", source: "capture", drill: "Open and see blue" });
  const note = "Opened product and saw blue; verified at abc1234";
  await api("/task/update", { id: capture.task.id, status: "done", by: "orch:demo", note });
  const status = await api(`/capture/status?project=demo&cards=${capture.task.id}`);
  check("status exposes close evidence as checked", () => assert.equal(status.cards[0].checked, note));
  console.log(`person requests: ${checks} checks passed`);
} finally {
  if (hub?.proc.exitCode === null && hub.proc.signalCode === null) await stop();
  rmSync(dir, { recursive: true, force: true });
}
