import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";
import { orchestratorBrief } from "../../lib/dispatcher/preflight.mjs";
import { generate, signRequest } from "../../lib/identity.mjs";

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
    // A slow runner can also deliver unrelated hub notices to the seat; only redirect notes and
    // anything answering the held ask count here.
    const about = inbox.filter(row => row.id === note.id || row.re === asked.id || /redirect/i.test(String(row.text)));
    assert.equal(about.length, 1, JSON.stringify(inbox));
  });
  assert.equal((await api(`/card?id=${task.id}`)).task.status, "blocked");
  assert.deepEqual((await cli(["--requests"])).requests[0].to, { id: "lee", name: "Lee" });
  for (const [to, reason] of [["nobody", /Unknown person/], ["outside", /outside project/], ["Lee", /Unknown person/]]) {
    const refused = await cli(args.map((value, index) => index === 3 ? to : index === 9 ? randomUUID() : value), 1);
    check(`refuses redirect to ${to}`, () => assert.match(refused.errors[0], reason));
  }
  const payload = { project: "demo", card: asked.request, from: "owner:demo", to: "lee", text: "Please check", by: "Owner", key: randomUUID() };
  for (const [change, code, reason] of [
    [{ key: "invalid" }, 400, /UUID key/], [{ by: "" }, 400, /recorder name/],
    [{ re: asked.id + 100 }, 409, /question changed/], [{ card: task.id }, 404, /Request or Capture/],
    [{ card: 999999 }, 404, /not found/], [{ project: "other" }, 404, /not found/],
  ]) {
    const refused = await api("/requests/redirect", { ...payload, ...change }, code);
    check(`refuses invalid redirect ${JSON.stringify(change)}`, () => assert.match(refused.error, reason));
  }
  assert.deepEqual((await api(`/requests?card=${asked.request}`)).requests[0], redirected);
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
  check("the redirected recipient answers as a person", () => assert.equal(answer.thread.at(-1).from, "person"));
  const closed = await api("/requests/redirect", { ...payload, key: randomUUID() }, 409);
  check("refuses redirect after the request closes", () => assert.match(closed.error, /No open question/));
  const delivered = (await api("/inbox?session=seat%3Ademo&peek=1")).messages;
  check("only the eventual answer resumes the original ask", () => assert.equal(delivered[0].re, asked.id));
  const blankFile = join(dir, "blank-note.txt");
  for (const [label, text] of [["empty", ""], ["whitespace-only", " \t\n "]]) {
    const parent = (await api("/task", { project: "demo", title: `${label} redirect note`, by: "orch:demo" })).task;
    const question = await api("/send", { project: "demo", from: "seat:demo", to: "person:sam", kind: "ask", text: `❓ ask on #${parent.id}: Which color?` });
    writeFileSync(blankFile, text);
    const blankArgs = ["--redirect-request", String(question.request), "--to", "lee", "--text-file", blankFile, "--by", "Owner", "--key", randomUUID()];
    const result = await cli(blankArgs);
    const stored = (await api(`/requests?card=${question.request}`)).requests[0];
    check(`${label} redirect note is stored as empty and preserves the question`, () => {
      assert.equal(result.thread.at(-1).text, "");
      assert.equal(result.thread.at(-1).kind, "redirect");
      assert.equal(result.open_question, question.id);
      assert.deepEqual(result.to, { id: "lee", name: "Lee" });
      assert.deepEqual(stored, result);
    });
    assert.deepEqual(await cli(blankArgs), result);
    const refused = await api("/requests/answer", { ...payload, card: question.request, text, key: randomUUID() }, 400);
    check(`${label} request answer is still refused`, () => assert.match(refused.error, /non-empty/));
  }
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
  await persisted(state => state.tasks.find(row => row.id === capture.id)?.captureRedirectKeys?.[forwardArgs.at(-1)]);
  await stop();
  const forwardedSnapshot = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
  forwardedSnapshot.messages = [];
  writeFileSync(join(dir, "bus.json"), JSON.stringify(forwardedSnapshot));
  hub = await startTestHub({ dir });
  assert.deepEqual(await cli(forwardArgs), forwarded);
  const savedTicket = (await api(`/capture/status?project=demo&cards=${capture.id}`)).cards[0];
  check("forwarded links and closed ticket question survive restart and bus trimming", () => {
    assert.equal(savedTicket.open_question, null);
    assert.equal(savedTicket.thread.at(-1).request, forwarded.id);
  });
  const lateRecorderReply = await api("/capture/reply", { project: "demo", card: capture.id, from: "owner:demo", text: "Too late", by: "Sam", key: randomUUID(), re: question.id }, 409);
  check("forwarded ticket no longer accepts recorder replies", () => assert.match(lateRecorderReply.error, /No open question/));
  await cli(["--answer-request", String(forwarded.id), "--text-file", file, "--by", "Lee", "--key", randomUUID()]);
  assert.equal((await api(`/card?id=${capture.id}`)).task.status, "doing");
  const newQuestion = await api("/send", { project: "demo", from: "orch:demo", to: "recorder", kind: "ask", text: `❓ ask on #${capture.id}: Next screen?` });
  await cli(forwardArgs);
  const afterRetry = (await api(`/capture/status?project=demo&cards=${capture.id}`)).cards[0];
  check("forward retry cannot close a new recorder question", () => assert.equal(afterRetry.open_question, newQuestion.id));
  const actorCard = (await api("/task", { project: "demo", title: "Person redirects", by: "orch:demo" })).task;
  const actorAsk = await api("/send", { project: "demo", from: "seat:demo", to: "person:sam", kind: "ask", text: `❓ ask on #${actorCard.id}: Who knows?` });
  await api("/requests/redirect", { ...payload, card: actorAsk.request, from: "person:sam", key: randomUUID() });
  const actorContract = (await api("/contracts?session=seat%3Ademo")).contracts.find(row => row.id === actorAsk.id);
  check("a status note from the original recipient is not an answer either", () => assert.equal(actorContract.answered, false));
  await api("/people", { people: people.filter(person => person.id !== "lee") });
  const afterRemoval = await cli(forwardArgs);
  check("a prior redirect key remains valid after its recipient leaves the roster", () => assert.equal(afterRemoval.id, forwarded.id));
  const brief = orchestratorBrief();
  check("brief routes one person by about then role and reserves owner decisions", () => {
    assert.match(brief, /ticket question.*recorder/i);
    assert.match(brief, /ONE roster person.*about.*role/);
    assert.match(brief, /product, domain-expert, design, testing, engineering, operations/);
    assert.match(brief, /priorities.*money.*irreversible.*no fit.*tie.*owner/i);
    assert.match(brief, /never.*everyone with a role/i);
  });
  await stop();
  hub = await startTestHub({ dir: join(dir, "auth"), env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "invite", RELAY_BOOTSTRAP_TOKEN: "redirect-test-bootstrap" } });
  const signed = async (identity, path, data, expected = 200) => {
    const body = JSON.stringify(data), method = data === undefined ? "GET" : "POST";
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(identity, { method, path, body }) } });
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const owner = generate(), seat = generate();
  await signed(owner, "/enroll", { name: "owner", kind: "human", token: "redirect-test-bootstrap" });
  const invite = await signed(owner, "/invite", { scopes: [{ project: "demo", role: "write" }] });
  await signed(seat, "/enroll", { name: "seat:demo", kind: "agent", token: invite.token });
  await signed(owner, "/people", { people });
  const signedCard = (await signed(seat, "/task", { project: "demo", title: "Signed redirect", by: "seat:demo" })).task;
  const signedAsk = await signed(seat, "/send", { project: "demo", from: "seat:demo", kind: "ask", to: "person:sam", text: `❓ ask on #${signedCard.id}: Color?` });
  const signedRedirect = { ...payload, card: signedAsk.request, from: "owner", key: randomUUID() };
  await signed(seat, "/requests/redirect", { ...signedRedirect, from: "seat:demo" }, 403);
  await api("/requests/redirect", signedRedirect, 401);
  const result = await signed(owner, "/requests/redirect", signedRedirect);
  const retry = await signed(owner, "/requests/redirect", signedRedirect);
  check("owner redirect succeeds once; unsigned and project-seat writes are refused", () => {
    assert.equal(retry.deduped, true);
    assert.deepEqual(retry.entry, result.entry);
    assert.equal(result.request.open_question, signedAsk.id);
    assert.equal(result.request.to.id, "lee");
  });
  console.log(`request redirects: ${checks} checks passed`);
} finally {
  if (hub?.proc.exitCode === null && hub.proc.signalCode === null) await stop();
  rmSync(dir, { recursive: true, force: true });
}
