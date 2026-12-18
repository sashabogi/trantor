import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";
import { orchestratorBrief } from "../../lib/dispatcher/preflight.mjs";

const root = new URL("../..", import.meta.url).pathname;
mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(join(root, ".agent-bus-out/redirect-"));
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
async function cli(args, expected = 0) {
  const proc = spawn(process.execPath, [join(root, "bin/capture-handoff.mjs"), ...args, "--json"], {
    cwd: root, env: { ...env, RELAY_URL: hub.base }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  proc.stdout.on("data", chunk => { stdout += chunk; });
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(proc, "close");
  assert.equal(code, expected, stdout + stderr);
  return JSON.parse(stdout);
}
async function stop() {
  const closed = once(hub.proc, "close");
  hub.proc.kill();
  await closed;
}
async function persisted(predicate) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try { if (predicate(JSON.parse(readFileSync(join(dir, "bus.json"), "utf8")))) return; }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("Hub did not persist redirect");
}
try {
  hub = await startTestHub({ dir });
  const people = [{ id: "sam", name: "Sam", roles: ["design"], about: "Design", projects: ["demo"] },
    { id: "lee", name: "Lee", roles: ["engineering"], about: "Implementation", projects: [] },
    { id: "outside", name: "Outside", roles: [], about: "", projects: ["other"] }];
  await api("/people", { people });
  await api("/register", { session: "orch:demo", project: "demo", kind: "orch" });
  const { task } = await api("/task", { project: "demo", title: "Question", by: "orch:demo", assignee: "seat:demo" });
  const asked = await api("/send", { project: "demo", from: "seat:demo", to: "person:sam", kind: "ask", text: `❓ ask on #${task.id}: Which color?` });
  const file = join(dir, "text.txt");
  writeFileSync(file, "Lee knows the rendering constraints.");
  const key = randomUUID();
  const args = ["--redirect-request", String(asked.request), "--to", "lee", "--text-file", file, "--by", "Owner", "--key", key];
  const redirected = await cli(args);
  check("CLI redirects the request while preserving its question", () => {
    assert.equal(redirected.id, asked.request);
    assert.equal(redirected.assignee, "person:lee");
    assert.deepEqual(redirected.to, { id: "lee", name: "Lee" });
    assert.equal(redirected.open_question, asked.id);
    assert.deepEqual(redirected.thread.at(-1), { id: redirected.thread.at(-1).id, from: "operator", by: "Owner",
      kind: "redirect", to: { id: "lee", name: "Lee" }, text: "Lee knows the rendering constraints.", at: redirected.thread.at(-1).at });
  });
  assert.deepEqual(await cli(args), redirected);
  const inbox = (await api("/inbox?session=seat%3Ademo&peek=1")).messages;
  const note = inbox.find(row => row.id === redirected.thread.at(-1).id);
  const contracts = (await api("/contracts?session=seat%3Ademo")).contracts;
  check("redirect sends one note and does not release the held asker", () => {
    assert.equal(note.kind, "status");
    assert.equal(note.wake, false);
    assert.equal(note.re, undefined);
    assert.equal(contracts.find(row => row.id === asked.id).answered, false);
    assert.equal(inbox.length, 1);
  });
  assert.equal((await api(`/card?id=${task.id}`)).task.status, "blocked");
  assert.deepEqual((await cli(["--requests"])).requests[0].to, { id: "lee", name: "Lee" });
  for (const [to, reason] of [["nobody", /Unknown person/], ["outside", /outside project/], ["Lee", /Unknown person/]]) {
    const refused = await cli(args.map((value, index) => index === 3 ? to : index === 9 ? randomUUID() : value), 1);
    check(`refuses redirect to ${to}`, () => assert.match(refused.errors[0], reason));
  }
  await persisted(state => state.tasks.find(row => row.id === asked.request)?.captureRedirectKeys?.[key]);
  await stop();
  const snapshot = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
  snapshot.messages = [];
  writeFileSync(join(dir, "bus.json"), JSON.stringify(snapshot));
  hub = await startTestHub({ dir });
  assert.deepEqual(await cli(args), redirected);
  check("redirect thread and retry key survive restart and bus trimming", () => assert.ok(redirected.thread.at(-1).id));
  const answer = await cli(["--answer-request", String(asked.request), "--text-file", file, "--by", "Lee", "--key", randomUUID()]);
  assert.equal(answer.status, "done");
  assert.equal(answer.open_question, null);
  assert.equal(answer.thread.length, 3);
  const delivered = (await api("/inbox?session=seat%3Ademo&peek=1")).messages;
  check("only the eventual answer resumes the original ask", () => assert.equal(delivered[0].re, asked.id));
  const capture = (await api("/task", { project: "demo", title: "Capture ticket", source: "capture", by: "orch:demo" })).task;
  const question = await api("/send", { project: "demo", from: "orch:demo", to: "recorder", kind: "ask", text: `❓ ask on #${capture.id}: Which screen?` });
  const forwardArgs = ["--redirect-request", String(capture.id), "--to", "lee", "--text-file", file, "--by", "Sam", "--key", randomUUID()];
  const forwarded = await cli(forwardArgs);
  const ticket = (await api(`/capture/status?project=demo&cards=${capture.id}`)).cards[0];
  check("Capture forwarding closes the recorder question and links both cards", () => {
    assert.equal(ticket.open_question, null);
    assert.equal(ticket.status, "blocked");
    assert.equal(ticket.thread.at(-1).kind, "redirect");
    assert.equal(ticket.thread.at(-1).request, forwarded.id);
    assert.deepEqual(ticket.thread.at(-1).to, { id: "lee", name: "Lee" });
    assert.match(ticket.thread.at(-1).text, /passed to Lee/);
    assert.equal(forwarded.card, capture.id);
    assert.equal(forwarded.open_question, question.id);
    assert.match(forwarded.title, new RegExp(`Capture #${capture.id}`));
  });
  assert.deepEqual(await cli(forwardArgs), forwarded);
  assert.equal((await api("/contracts?session=orch%3Ademo")).contracts.find(row => row.id === question.id).answered, false);
  await cli(["--answer-request", String(forwarded.id), "--text-file", file, "--by", "Lee", "--key", randomUUID()]);
  assert.equal((await api(`/card?id=${capture.id}`)).task.status, "doing");
  const newQuestion = await api("/send", { project: "demo", from: "orch:demo", to: "recorder", kind: "ask", text: `❓ ask on #${capture.id}: Next screen?` });
  await cli(forwardArgs);
  const afterRetry = (await api(`/capture/status?project=demo&cards=${capture.id}`)).cards[0];
  check("forward retry cannot close a new recorder question", () => assert.equal(afterRetry.open_question, newQuestion.id));
  const brief = orchestratorBrief();
  check("brief routes one person by about then role and reserves owner decisions", () => {
    assert.match(brief, /ticket question.*recorder/i);
    assert.match(brief, /ONE roster person.*about.*role/);
    assert.match(brief, /product, domain-expert, design, testing, engineering, operations/);
    assert.match(brief, /priorities.*money.*irreversible.*no fit.*tie.*owner/i);
    assert.match(brief, /never.*everyone with a role/i);
  });
  console.log(`request redirects: ${checks} checks passed`);
} finally {
  if (hub?.proc.exitCode === null && hub.proc.signalCode === null) await stop();
  rmSync(dir, { recursive: true, force: true });
}
