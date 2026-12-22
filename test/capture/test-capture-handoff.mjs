import { owesReadContract } from "../../lib/turn-policy.mjs";
import { orchestratorBrief } from "../../lib/dispatcher/preflight.mjs";
import { drillEnv } from "../drill-env.mjs";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync, spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { startTestHub } from "../lib/test-hub.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { captureThread, openQuestion } from "../../hub/capture-thread.mjs";
import { readBundle, validateCapture } from "../../lib/capture/bundle.mjs";
import { handoff } from "../../lib/capture/handoff.mjs";
import { lockBundle } from "../../lib/capture/receipt.mjs";
import { captureStatus } from "../../lib/capture/status.mjs";
import { CAPTURE_KEY_TTL, findCapture, rememberCapture } from "../../hub/capture-keys.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const dir = mkdtempSync(join(tmpdir(), "capture-"));
const dev = join(dir, "projects");
const checkout = join(dev, "demo");
mkdirSync(checkout, { recursive: true });
execFileSync("git", ["init", "-q", checkout]);
const fixtures = join(dir, "fixtures");
mkdirSync(fixtures);
execFileSync("tar", ["-xzf", join(root, "test/fixtures/capture/1eee291.tar.gz"), "-C", fixtures]);
const original = join(fixtures, "fixtures/one-hour");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const env = drillEnv({ HOME: dir, XDG_CACHE_HOME: join(dir, "cache"), TRANTOR_DEV_ROOT: dev, RELAY_HOST_ID: "capture-test", RELAY_SESSION: "capture-test:demo", TRANTOR_NO_UPDATE_CHECK: "1" });
let hub;
let proxy;
let checks = 0;
function check(name, fn) { fn(); checks++; console.log(`ok ${checks} - ${name}`); }
function bundle(name, extra = false) {
  const path = join(dir, name);
  // Validate the full hour once below. Repeated handoffs need just the cited click
  // and screenshot plus the second pair for deletion and retry coverage.
  mkdirSync(join(path, "tickets"), { recursive: true });
  mkdirSync(join(path, "shots"));
  for (const file of ["shots/e2.jpg", "shots/e4.jpg", "transcript.jsonl"]) {
    copyFileSync(join(original, file), join(path, file));
  }
  const timeline = readFileSync(join(original, "timeline.jsonl"), "utf8").split("\n", 4);
  writeFileSync(join(path, "timeline.jsonl"), timeline.join("\n") + "\n");
  const session = read(join(original, "session.json")); session.id = name;
  writeFileSync(join(path, "session.json"), JSON.stringify(session));
  const ticket = readFileSync(join(original, "tickets/1.md"), "utf8").replace("one-hour/1", `${name}/1`);
  writeFileSync(join(path, "tickets/1.md"), ticket);
  if (extra) writeFileSync(join(path, "tickets/2.md"), ticket.replace(`${name}/1`, `${name}/2`));
  return path;
}
async function api(path, payload) {
  // Synchronous bundle copies can outlast the hub's idle timeout while the
  // event loop cannot process socket closure. Never reuse that socket for a POST.
  const response = await fetch(`${hub.base}${path}`, {
    method: payload === undefined ? "GET" : "POST",
    headers: { connection: "close", "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  return body;
}
// These hubs use directories owned by this test. A signal exit leaves exitCode
// null, so the shared stop helper would poll for five seconds per hub.
async function stopHub({ proc }) {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const closed = once(proc, "close", { signal: AbortSignal.timeout(10000) });
  proc.kill("SIGTERM");
  await closed;
}
async function cli(args, url = hub.base, overrides = {}) {
  const proc = spawn(process.execPath, [join(root, "bin/cli.mjs"), "capture-handoff", ...args, "--json"], { cwd: root, env: { ...env, RELAY_URL: url, ...overrides }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  proc.stdout.on("data", chunk => { stdout += chunk; });
  proc.stderr.on("data", chunk => { stderr += chunk; });
  const [code] = await once(proc, "close");
  assert.ok(stdout.trim(), stderr);
  return { code, output: JSON.parse(stdout) };
}
const options = source => ({ project: "demo", source, checkout, sender: "capture-test:demo", request: api, recipient: async () => "orch:demo" });

function askMessageId(result) {
  assert.ok(!result.isError, result.content[0].text);
  const match = /^ask #(\d+)\b/.exec(result.content[0].text);
  assert.ok(match, result.content[0].text);
  return Number(match[1]);
}

async function relayAsk(card, session, run) {
  const client = new Client({ name: "capture-ask", version: "1" });
  const role = session === "orch:demo" ? { TRANTOR_ORCH: "demo" } : { TRANTOR_SEAT: "1" };
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(root, "mcp.mjs")], cwd: root,
      env: { ...env, ...role, RELAY_URL: hub.base, RELAY_SESSION: session, RELAY_PROJECT: "demo" }, stderr: "pipe" }));
    return await run((question, to) => client.callTool({ name: "relay_ask", arguments: { card, question, to } }));
  } finally { await client.close(); }
}

try {
  const project = "demo";
  const crewAsk = (card, id, seat) => ({ project, id, ts: id, kind: "ask", from: `${seat}:${project}`, to: `orch:${project}`, text: `❓ ask on #${card}: Clarify?` });
  const cached = msg => ({ id: msg.id, kind: "question", from: "agent", by: msg.from, text: "Clarify?", at: new Date(msg.ts).toISOString() });
  check("#17040 crew asks 48134 and 48185 stay private even in pre-upgrade card snapshots", () => {
    const messages = [crewAsk(17040, 48134, "codex-12"), crewAsk(17040, 48185, "codex-13")];
    const task = { id: 17040, project, captureThread: messages.map(cached) };
    assert.deepEqual(captureThread(task, messages), []);
    assert.equal(openQuestion(captureThread(task, [])), null);
  });
  check("#17060 crew exchange stays private and reply 48233 settles 48232 if addressed to the recorder", () => {
    const ask = crewAsk(17060, 48232, "codex-2");
    const answer = { project, id: 48233, ts: 48233, from: "operator", to: ask.to, re: ask.id, text: "Approved" };
    const task = { id: 17060, project, status: "testing", captureThread: [cached(ask), { id: answer.id, from: "operator", kind: "answer", re: ask.id }] };
    assert.deepEqual(captureThread(task, [ask, answer]), []);
    const thread = captureThread(task, [{ ...ask, to: "recorder" }, answer]);
    assert.equal(thread.length, 2);
    assert.equal(thread[1].kind, "answer");
    assert.equal(thread[1].re, 48232);
    assert.equal(thread[1].id, 48233);
    assert.equal(openQuestion(thread), null);
    const saved = captureThread({ ...task, captureThread: thread }, []);
    assert.deepEqual(saved, thread);
    assert.equal(openQuestion(saved), null);
  });
  const manifest = read(join(fixtures, "schemas/fixtures/manifest.json"));
  for (const entry of manifest.cases.filter(item => item.schema !== "bridge.v1.json")) {
    const raw = readFileSync(join(fixtures, "schemas/fixtures", entry.file), "utf8");
    const values = entry.file.endsWith(".jsonl") ? raw.trim().split("\n").map(JSON.parse) : [JSON.parse(raw)];
    const definition = entry.definition || (entry.schema === "ticket.v1.json" ? "ticket" : "session");
    check(`upstream ${entry.file}`, () => {
      for (const value of values) {
        if (entry.valid) assert.doesNotThrow(() => validateCapture(value, definition));
        else assert.throws(() => validateCapture(value, definition));
      }
    });
  }
  check("complete one-hour bundle validates", () => assert.equal(readBundle(original).tickets.length, 1));
  const heartbeat = bundle("heartbeat");
  const heartbeatSession = { ...read(join(heartbeat, "session.json")), heartbeat_t: 3600000 };
  writeFileSync(join(heartbeat, "session.json"), JSON.stringify(heartbeatSession));
  check("Capture 0.1.5 heartbeat fixture stays compatible with vendored schema", () => {
    assert.equal(readBundle(heartbeat).session.heartbeat_t, 3600000);
    for (const heartbeat_t of [-1, "3600000", null]) {
      assert.throws(() => validateCapture({ ...heartbeatSession, heartbeat_t }, "session"));
    }
    assert.throws(() => validateCapture({ ...heartbeatSession, unknown_field: true }, "session"));
  });
  hub = await startTestHub({ dir: join(dir, "hub"), env: { RELAY_PERSIST_RETRY_BASE_MS: "10" } });
  const asks = await fetch(`${hub.base}/policy`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ capture: { demo: "ask" } }) });
  assert.equal(asks.status, 200);
  await api("/register", { session: "orch:demo", project: "demo", kind: "orch" });
  const version = await cli(["--version"]);
  check("CLI version advertises supported schemas", () => { assert.equal(version.code, 0); assert.deepEqual(version.output.bundle_schemas, [1]); assert.deepEqual(version.output.ticket_schemas, [1]); });
  const list = await cli(["--list"]);
  check("CLI lists local checkouts", () => assert.deepEqual(list.output, [{ id: "demo", checkout }]));

  const bad = bundle("bad");
  const session = read(join(bad, "session.json")); session.schema = 9;
  writeFileSync(join(bad, "session.json"), JSON.stringify(session));
  const before = await api("/tasks?project=demo");
  const invalid = await cli(["demo", bad]);
  check("unknown bundle schema has no side effects", () => { assert.equal(invalid.code, 1); assert.equal(existsSync(join(checkout, ".capture")), false); assert.equal(existsSync(join(bad, "handoff.json")), false); assert.equal(existsSync(join(bad, "handoff.lock")), false); });
  session.schema = 1; writeFileSync(join(bad, "session.json"), JSON.stringify(session));
  appendFileSync(join(bad, "tickets/1.md"), "\n");
  writeFileSync(join(bad, "tickets/2.md"), readFileSync(join(bad, "tickets/1.md"), "utf8").replace("schema: 1", "schema: 9").replace("bad/1", "bad/2"));
  const badTicket = await cli(["demo", bad]);
  check("all tickets validated before copying or filing", () => { assert.equal(badTicket.code, 1); assert.equal(existsSync(join(checkout, ".capture")), false); });
  check("invalid schemas file no cards", () => assert.equal(before.tasks.length, 0));
  assert.equal((await api("/tasks?project=demo")).tasks.length, 0);

  const source = bundle("happy", true);
  mkdirSync(join(source, "tickets/dropped")); writeFileSync(join(source, "tickets/dropped/3.md"), "schema: 99");
  appendFileSync(join(source, "timeline.jsonl"), '\n{"id":"e99999","t":3600000,"source":"mac","kind":"shot_deleted","for":"e4"}\n');
  appendFileSync(join(source, "tickets/1.md"), "\n" + "Long observation. ".repeat(250) + "END-OF-TICKET\n");
  const success = await cli(["demo", source]);
  check("CLI files each card and one message", () => { assert.equal(success.code, 0, JSON.stringify(success)); assert.equal(success.output.cards.length, 2); assert.equal(success.output.message.state, "done"); });
  const destination = join(checkout, ".capture/happy");
  check("copy excludes dropped drafts, deleted shots, and receipt", () => { assert.ok(existsSync(join(destination, "shots/e2.jpg"))); assert.equal(existsSync(join(destination, "shots/e4.jpg")), false); assert.equal(existsSync(join(destination, "tickets/dropped")), false); assert.equal(existsSync(join(destination, "handoff.json")), false); assert.equal(existsSync(join(destination, "handoff.lock")), false); });
  check("source receipt matches pinned schema", () => validateCapture(read(join(source, "handoff.json")), "handoff"));
  const card = (await api(`/card?id=${success.output.cards[0].card}`)).task;
  check("standalone card retains full ticket and drill", () => { assert.ok(card.log[0].text.startsWith("capture:happy/1\n")); assert.ok(card.log[0].text.includes("END-OF-TICKET")); assert.ok(card.drill.includes(destination)); assert.ok(card.log[0].text.includes(`Bundle: ${destination}`)); });
  const repeated = await cli(["demo", source]);
  check("completed retry preserves ids", () => { assert.equal(repeated.code, 0); assert.deepEqual(repeated.output.cards, success.output.cards); assert.deepEqual(repeated.output.message, success.output.message); });
  check("git common exclude contains capture once", () => assert.equal(readFileSync(join(checkout, ".git/info/exclude"), "utf8").split("\n").filter(line => line === ".capture/").length, 1));

  const heartbeatResult = await cli(["demo", heartbeat]);
  check("CLI hands off heartbeat session and preserves its timestamp", () => {
    assert.equal(heartbeatResult.code, 0, JSON.stringify(heartbeatResult));
    assert.equal(heartbeatResult.output.cards.length, 1);
    assert.equal(heartbeatResult.output.message.state, "done");
    assert.equal(read(join(checkout, ".capture/heartbeat/session.json")).heartbeat_t, 3600000);
  });

  const retarget = await handoff({ ...options(source), project: "other" });
  check("retarget refused", () => { assert.equal(retarget.code, 2); assert.match(retarget.errors[0], /retarget refused/); assert.equal(read(join(source, "handoff.json")).project, "demo"); });
  appendFileSync(join(source, "tickets/1.md"), "edited\n");
  const edited = await cli(["demo", source]);
  check("edited filed ticket reported without refiling", () => { assert.equal(edited.code, 2); assert.match(edited.output.errors[0], /edited after submission/); assert.deepEqual(edited.output.cards, success.output.cards); });

  const offline = bundle("offline", true);
  const unavailable = await handoff({ ...options(offline), request: async (path, payload) => {
    if (path === "/send") throw new Error("hub disconnected before message");
    return api(path, payload);
  } });
  check("message outage reports partial with every filed card", () => { assert.equal(unavailable.code, 2); assert.equal(unavailable.cards.filter(card => card.state === "done").length, 2); assert.equal(unavailable.message.state, "pending"); });
  const recovered = await cli(["demo", offline]);
  check("message outage retry preserves cards", () => { assert.equal(recovered.code, 0); assert.deepEqual(recovered.output.cards, unavailable.cards); });

  const linked = join(dir, "linked-checkout");
  execFileSync("git", ["-C", checkout, "-c", "user.name=Capture Test", "-c", "user.email=capture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]);
  execFileSync("git", ["-C", checkout, "worktree", "add", "--detach", linked], { stdio: "pipe" });
  const linkedSource = bundle("linked");
  const linkedResult = await handoff({ ...options(linkedSource), checkout: linked });
  check("linked worktree uses git common info/exclude", () => { assert.equal(linkedResult.code, 0); assert.ok(existsSync(join(linked, ".capture/linked/session.json"))); assert.equal(readFileSync(join(checkout, ".git/info/exclude"), "utf8").split("\n").filter(line => line === ".capture/").length, 1); });
  execFileSync("git", ["-C", checkout, "worktree", "remove", "--force", linked]);

  const recopy = bundle("recopy", true);
  const interrupted = await handoff({ ...options(recopy), request: async () => { throw new Error("offline before first card"); } });
  assert.equal(interrupted.code, 2);
  mkdirSync(join(recopy, "tickets/dropped"));
  rmSync(join(recopy, "tickets/2.md"));
  appendFileSync(join(recopy, "timeline.jsonl"), '\n{"id":"e99998","t":3600000,"source":"mac","kind":"shot_deleted","for":"e4"}\n');
  const recopied = await cli(["demo", recopy]);
  check("retry removes newly dropped drafts and deleted shots from destination", () => { assert.equal(recopied.code, 0); assert.equal(existsSync(join(checkout, ".capture/recopy/tickets/2.md")), false); assert.equal(existsSync(join(checkout, ".capture/recopy/shots/e4.jpg")), false); });

  const locked = bundle("locked");
  const release = lockBundle(locked);
  try {
    const concurrent = await cli(["demo", locked]);
    check("concurrent handoff is excluded", () => { assert.equal(concurrent.code, 1); assert.match(concurrent.output.errors[0], /locked/); });
  } finally { release(); }

  const unsafe = bundle("unsafe");
  rmSync(join(unsafe, "shots/e2.jpg")); symlinkSync(join(original, "shots/e2.jpg"), join(unsafe, "shots/e2.jpg"));
  const symlink = await cli(["demo", unsafe]);
  check("bundle symlinks refused", () => { assert.equal(symlink.code, 1); assert.match(symlink.output.errors[0], /Symlink/); });

  // The proxy commits to the real hub, then kills only the CLI child it owns before returning its response.
  async function crashAt(name, route, afterRead = false) {
    const taskCount = (await api("/tasks?project=demo")).tasks.length;
    const crashSource = bundle(name, true);
    let child;
    let killed = false;
    proxy = createServer(async (req, res) => {
      try {
        const chunks = []; for await (const chunk of req) chunks.push(chunk);
        const body = Buffer.concat(chunks);
        const upstream = await fetch(`${hub.base}${req.url}`, { method: req.method, headers: { "content-type": "application/json" }, body: req.method === "GET" ? undefined : body });
        const response = await upstream.text();
        if (req.url === route && !killed) {
          killed = true;
          if (afterRead) await api("/inbox?session=orch%3Ademo&since=0");
          child.kill("SIGKILL");
          res.destroy();
          return;
        }
        res.writeHead(upstream.status, { "content-type": "application/json" }); res.end(response);
      } catch (error) { res.writeHead(500); res.end(JSON.stringify({ error: error.message })); }
    });
    proxy.listen(0, "127.0.0.1"); await once(proxy, "listening");
    const url = `http://127.0.0.1:${proxy.address().port}`;
    // Launch the command directly so the PID is the process that owns handoff.lock.
    child = spawn(process.execPath, [join(root, "bin/capture-handoff.mjs"), "demo", crashSource, "--json"], { cwd: root, env: { ...env, RELAY_URL: url }, stdio: ["ignore", "pipe", "pipe"] });
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    await exited; clearTimeout(timer);
    proxy.closeAllConnections(); await new Promise(resolveClose => proxy.close(resolveClose)); proxy = null;
    assert.ok(killed, `did not reach ${route}`);
    const pending = read(join(crashSource, "handoff.json"));
    assert.equal(route === "/task" ? pending.tickets[`${name}/1`].state : pending.message.state, "pending");
    const retry = await cli(["demo", crashSource]);
    assert.equal(retry.code, 0, JSON.stringify(retry));
    assert.equal(retry.output.cards.length, 2);
    const tasks = (await api("/tasks?project=demo")).tasks;
    assert.equal(tasks.length - taskCount, 2, "no orphan duplicate cards after crash");
    const ids = retry.output.cards.map(ticket => ticket.card);
    assert.equal(tasks.filter(task => ids.includes(task.id)).length, 2);
    const messages = (await api("/inbox?session=orch%3Ademo&since=0&peek=1")).messages.filter(message => message.text.includes(`/.capture/${name}.`));
    assert.equal(messages.length, 1);
    check(`SIGKILL after ${route}${afterRead ? " and inbox read" : ""} retries exactly once`, () => assert.equal(existsSync(join(crashSource, "handoff.lock")), false));
    return retry;
  }
  await crashAt("card-crash", "/task");
  const messageCrash = await crashAt("message-crash", "/send", true);

  const keyMessage = { project: "demo", from: "capture-test:demo", to: "orch:demo", key: "capture:message-crash", text: "retry after trimming" };
  const savedDir = hub.dir;
  const statePath = join(savedDir, "bus.json");
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      const state = read(statePath);
      if (findCapture(state, "demo", "message", keyMessage.key, Date.now())?.id === messageCrash.output.message.id &&
          findCapture(state, "demo", "card", "capture:message-crash/1", Date.now())?.id === messageCrash.output.cards[0].card) break;
    } catch (error) {
      // The snapshot may not exist before the first persist.
      if (error.code !== "ENOENT") throw error;
    }
    assert.ok(Date.now() < deadline, "hub did not persist both message-crash keys");
    await delay(25);
  }
  await stopHub(hub);
  const stored = read(statePath); stored.messages = []; stored.tasks = [];
  writeFileSync(statePath, JSON.stringify(stored));
  hub = await startTestHub({ dir: savedDir });
  const afterRestart = await api("/send", keyMessage);
  const afterCardTrim = await api("/task", { project: "demo", title: "retry", note: "capture:message-crash/1\nretry" });
  check("durable keys survive hub restart and trimmed records", () => { assert.equal(afterRestart.id, messageCrash.output.message.id); assert.equal(afterCardTrim.task.id, messageCrash.output.cards[0].card); });
  const other = await api("/send", { ...keyMessage, project: "other", to: "orch:other" });
  check("capture keys scoped to project", () => assert.notEqual(other.id, afterRestart.id));
  const ledger = { projectMeta: {} };
  rememberCapture(ledger, "demo", "message", "capture:ttl", 42, 100);
  check("dedup expires at 30 days without extending on lookup", () => { assert.equal(findCapture(ledger, "demo", "message", "capture:ttl", CAPTURE_KEY_TTL + 99).id, 42); assert.equal(findCapture(ledger, "demo", "message", "capture:ttl", CAPTURE_KEY_TTL + 100), null); });

  // --status (#16748): Capture's read-only progress poll.
  const statusSource = bundle("status", true);
  const filed = await handoff(options(statusSource));
  assert.equal(filed.code, 0, JSON.stringify(filed));
  const [firstCard, secondCard] = filed.cards.map(ticket => ticket.card);
  const receiptBytes = readFileSync(join(statusSource, "handoff.json"), "utf8");
  const reads = [];
  const hubRead = async path => { reads.push(path); const response = await fetch(`${hub.base}${path}`); return { status: response.status, body: await response.json() }; };
  const drill = `Reproduce the steps; screenshots, if on this Mac, are in ${join(checkout, ".capture", "status")}.`;
  const fresh = await cli(["--status", statusSource]);
  check("status of a fresh hand-off: todo, unassigned, unseen, message unread", () => {
    assert.equal(fresh.code, 0);
    assert.deepEqual(fresh.output, { project: "demo", tickets: [
      { id: "status/1", card: firstCard, status: "todo", assignee: null, seen: false, updated_at: fresh.output.tickets[0].updated_at, waiting_on: "approval", waiting_request: null, waiting_since: fresh.output.tickets[0].waiting_since, needs_approval: true, approved_by: null, approved_at: null, checked: null, live: null, drill, done_at: null, thread: [], open_question: null, note: "", note_plain: "", marks: [] },
      { id: "status/2", card: secondCard, status: "todo", assignee: null, seen: false, updated_at: fresh.output.tickets[1].updated_at, waiting_on: "approval", waiting_request: null, waiting_since: fresh.output.tickets[1].waiting_since, needs_approval: true, approved_by: null, approved_at: null, checked: null, live: null, drill, done_at: null, thread: [], open_question: null, note: "", note_plain: "", marks: [] },
    ], message: { id: filed.message.id, read: false } });
    assert.match(fresh.output.tickets[0].updated_at, /^\d{4}-\d\d-\d\dT[\d:.]+Z$/);
  });
  // Capture tickets wait for the owner's approval by default (#16685); a seat works them after it.
  await api("/capture/approve", { id: firstCard, by: "capture-test:demo" });
  await api("/task/update", { id: firstCard, by: "seat:demo", status: "doing", assignee: "seat:demo", reassign: true, note: "Reproduced on the billing tab.\nSecond line stays out." });
  const worked = await captureStatus({ bundle: statusSource, request: hubRead });
  check("status follows the card: seat, doing, last note on one line, one hub read", () => {
    assert.deepEqual({ ...worked.tickets[0], updated_at: "" }, { id: "status/1", card: firstCard, status: "doing", assignee: "seat:demo", seen: true, updated_at: "", waiting_on: "seat", waiting_request: null, waiting_since: worked.tickets[0].waiting_since, needs_approval: false, approved_by: "capture-test:demo", approved_at: worked.tickets[0].approved_at, checked: null, live: null, drill, done_at: null, thread: [], open_question: null, note: "Reproduced on the billing tab.", note_plain: "Reproduced on the billing tab.", marks: [] });
    assert.equal(worked.tickets[1].seen, false);
    assert.equal(reads.length, 1, reads.join(" "));
  });
  const wake = (await api("/inbox?session=orch%3Ademo&since=0")).messages.find(message => message.id === filed.message.id);
  check("hand-off message names every card and asks the orchestrator to assign and move them", () => {
    assert.ok(wake.text.includes(`2 cards (#${firstCard}, #${secondCard}), bundle at `), wake.text);
    assert.match(wake.text, /Assign each card to whoever works it and move it as the work goes \(doing, then testing or done\)/);
  });
  const signedMover = await captureStatus({ bundle: statusSource, request: async path => path.startsWith("/tasks") ? { status: 200, body: { tasks: [{ id: firstCard, status: "testing", assignee: "orch:demo", workedBy: "codex:demo", updated: 1, log: [] }] } } : { status: 404, body: {} } });
  check("the seat that signed the move outranks the filing assignee", () => assert.equal(signedMover.tickets[0].assignee, "codex:demo"));
  const delivered = await cli(["--status", statusSource]);
  check("a delivered message marks every ticket seen", () => { assert.equal(delivered.output.message.read, true); assert.deepEqual(delivered.output.tickets.map(ticket => ticket.seen), [true, true]); assert.equal(delivered.output.tickets[1].status, "todo"); });
  const olderHub = await captureStatus({ bundle: statusSource, request: async path => path.startsWith("/capture/status") ? { status: 404, body: { error: "not found" } } : hubRead(path) });
  check("an older hub preserves status but cannot report the waiting transition timestamp", () => {
    const withoutWaitingTime = result => ({ ...result, tickets: result.tickets.map(({ waiting_since, ...ticket }) => ticket) });
    assert.deepEqual(withoutWaitingTime(olderHub), withoutWaitingTime(delivered.output));
    assert.ok(olderHub.tickets.every(ticket => ticket.waiting_since === null));
  });
  const batchStatus = await cli(["--status", statusSource, statusSource]);
  check("batch status on the real hub preserves the single-session output", () => {
    assert.equal(batchStatus.code, 0);
    assert.deepEqual(batchStatus.output, { sessions: [0, 1].map(() => ({ session: statusSource, ...delivered.output })) });
  });
  const batchMarks = await hubRead(`/capture/status?project=demo&cards=${firstCard}&messages=${filed.message.id},999999`);
  check("batch delivery marks distinguish read and missing messages", () => {
    assert.deepEqual(batchMarks.body.messages, [{ id: filed.message.id, read: true }, { id: 999999, read: false }]);
    assert.equal(batchMarks.body.cards.length, 1);
  });
  const otherProject = await hubRead(`/capture/status?project=other&cards=${firstCard}&message=${filed.message.id}`);
  check("hub status read never answers for another project's cards or message", () => assert.deepEqual(otherProject.body, { project: "other", cards: [], message: { id: filed.message.id, read: false } }));
  check("status never writes or locks the bundle", () => { assert.equal(readFileSync(join(statusSource, "handoff.json"), "utf8"), receiptBytes); assert.equal(existsSync(join(statusSource, "handoff.lock")), false); });
  await relayAsk(firstCard, "seat:demo", async ask => {
    const denied = await ask("Private", "recorder");
    assert.equal(denied.isError, true);
    for (const to of [undefined, "crew"]) {
      const sent = await ask("Internal question", to);
      const sentId = askMessageId(sent);
      await api("/send", { from: "observer:demo", to: "orch:demo", project: "demo", text: "Unrelated inbox traffic" });
      const question = (await api("/inbox?session=orch%3Ademo&since=0&peek=1")).messages.find(message => message.id === sentId);
      assert.ok(question, `ask #${sentId} is in the orchestrator inbox`);
      const ticket = (await api(`/capture/status?project=demo&cards=${firstCard}`)).cards[0];
      check(`relay_ask ${to ?? "default"} blocks privately and reaches the orchestrator`, () => {
        assert.equal(question.kind, "ask");
        assert.equal(question.from, "seat:demo");
        assert.equal(ticket.status, "blocked");
        assert.equal(ticket.note, "");
        assert.equal(ticket.open_question, null);
        assert.deepEqual(ticket.thread, []);
      });
      await api("/send", { from: "orch:demo", to: "seat:demo", project: "demo", text: "Crew answer", re: question.id });
      const resumed = (await api(`/capture/status?project=demo&cards=${firstCard}`)).cards[0];
      assert.equal(resumed.status, "doing");
      assert.equal(resumed.note, "");
      assert.deepEqual(resumed.thread, []);
    }
  });
  const ask = text => api("/send", { from: "orch:demo", to: "recorder", kind: "ask", project: "demo", text: `❓ ask on #${firstCard}: ${text}` });
  const sentQuestion = await relayAsk(firstCard, "orch:demo", send => send(`Which tab? See #${secondCard}.`, "recorder"));
  const sentQuestionId = askMessageId(sentQuestion);
  const question = (await api(`/card?id=${firstCard}`)).messages.find(message => message.id === sentQuestionId);
  assert.ok(question, `ask #${sentQuestionId} is on the card`);
  const followup = await ask("Which date?");
  await api("/send", { from: "other:elsewhere", to: "seat:demo", project: "elsewhere", text: "Wrong project", re: followup.id });
  const blocked = await cli(["--status", statusSource]);
  check("relay_ask blocks only its first referenced card and exposes the newest unanswered question", () => {
    const [ticket, sibling] = blocked.output.tickets;
    assert.equal(ticket.status, "blocked");
    assert.equal(ticket.open_question, followup.id);
    assert.deepEqual(ticket.thread, [question, followup].map(({ id }, i) => ({
      id, from: "agent", by: "orch:demo", kind: "question", text: i ? "Which date?" : `Which tab? See #${secondCard}.`,
      at: new Date(ticket.thread[i].at).toISOString(),
    })));
    assert.deepEqual(sibling.thread, []);
    assert.equal(sibling.open_question, null);
  });
  const operator = await api("/send", { from: "operator:demo", to: "seat:demo", project: "demo", text: "Today.", re: followup.id });
  const answered = (await cli(["--status", statusSource])).output.tickets[0];
  check("a reply to another session closes the referenced ask and leaves the earlier ask open", () => {
    assert.deepEqual(answered.thread.slice(0, 2), blocked.output.tickets[0].thread);
    assert.deepEqual(answered.thread[2], { id: operator.id, from: "operator", by: "operator:demo", kind: "answer",
      text: "Today.", at: new Date(answered.thread[2].at).toISOString(), re: followup.id });
    assert.equal(answered.open_question, question.id);
    assert.equal(answered.status, "doing");
  });

  const replyFile = join(dir, "answer.txt");
  const answerText = "Billing.\nUse the current invoice.";
  writeFileSync(replyFile, answerText);
  const reply = key => cli(["--reply", statusSource, "status/1", "--text-file", replyFile, "--by", "Sam Rivera", "--key", key]);
  const key = randomUUID();
  const sent = await reply(key);
  const repeatedReply = await reply(key);
  const current = (await cli(["--status", statusSource])).output.tickets[0];
  check("a recorder reply prints the ticket, and a retry after the ask closes is harmless", () => {
    assert.equal(sent.code, 0, JSON.stringify(sent));
    assert.deepEqual(sent.output, current);
    assert.deepEqual(repeatedReply, sent);
    assert.equal(current.open_question, null);
    assert.equal(current.thread.length, 4);
    const answer = current.thread.at(-1);
    assert.deepEqual(answer, { id: answer.id, from: "recorder", by: "Sam Rivera", kind: "answer",
      text: answerText, at: new Date(answer.at).toISOString(), re: question.id });
  });
  const refusedReply = await reply(randomUUID());
  check("a new key without an open question exits 1", () => {
    assert.equal(refusedReply.code, 1);
    assert.match(refusedReply.output.errors[0], /no open question/i);
  });
  const next = await ask("Which row?");
  const late = await reply(key);
  check("replaying a key never consumes the next question", () => {
    assert.equal(late.code, 0);
    assert.equal(late.output.open_question, next.id);
    assert.equal(late.output.status, "blocked");
    assert.equal(late.output.thread.length, 5);
  });
  const stale = await fetch(hub.base + "/capture/reply", { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: "demo", card: firstCard, re: question.id, from: "capture-test:demo", by: "Sam", key: randomUUID(), text: "Late" }) });
  check("a competing answer to an earlier ask cannot land on a new ask", () => assert.equal(stale.status, 409));
  writeFileSync(replyFile, "The first row.");
  const resumed = await reply(randomUUID());
  const inbox = (await api("/inbox?session=orch%3Ademo&since=0&peek=1")).messages;
  const contracts = (await api("/contracts?session=orch%3Ademo")).contracts;
  const logs = (await api(`/card?id=${firstCard}`)).task.log;
  check("the direct wake settles the exact ask, moves blocked to doing, and notes each reply once", () => {
    assert.equal(resumed.code, 0);
    assert.equal(resumed.output.status, "doing");
    assert.equal(resumed.output.open_question, null);
    const deliveries = inbox.filter(m => m.from === "capture-test:demo" && m.to === "orch:demo" && m.re);
    assert.match(orchestratorBrief(), /relay_ask with to: "recorder"/);
    assert.deepEqual(deliveries.map(m => m.re), [question.id, next.id]);
    for (const m of deliveries) {
      assert.notEqual(m.wake, false);
      assert.equal(m.kind, "delivery");
      assert.equal(contracts.find(c => c.id === m.re).answer.id, m.id);
      assert.equal(logs.filter(row => row.text.includes(m.text)).length, 1);
    }
    assert.equal(deliveries[1].id, resumed.output.thread.at(-1).id);
    assert.match(deliveries[1].text, /Sam Rivera.*The first row\./);
    assert.equal(readFileSync(join(statusSource, "handoff.json"), "utf8"), receiptBytes);
  });

  const pending = await ask("Which account?");
  const bumpText = "Any update on my ticket?";
  writeFileSync(replyFile, bumpText);
  const bumpArgs = ["--ask", statusSource, "status/1", "--text-file", replyFile, "--by", "Sam Rivera", "--key", randomUUID()];
  const bump = await cli(bumpArgs);
  const retry = await cli(bumpArgs);
  const bumped = (await cli(["--status", statusSource])).output.tickets[0];
  const bumpMessages = (await api("/inbox?session=orch%3Ademo&since=0&peek=1")).messages.filter(m => m.text.includes(bumpText));
  const bumpLogs = (await api(`/card?id=${firstCard}`)).task.log.filter(row => row.text.includes(bumpText));
  const recorderContracts = async () => (await api("/contracts?session=capture-test%3Ademo")).contracts;
  const waiting = await recorderContracts();
  check("a bump wakes the project orchestrator once and leaves the agent question open", () => {
    assert.equal(bump.code, 0, JSON.stringify(bump));
    assert.deepEqual(retry, bump);
    assert.deepEqual(bump.output, bumped);
    assert.equal(bumped.status, "blocked");
    assert.equal(bumped.open_question, pending.id);
    assert.equal(bumpLogs.length, 1);
    assert.equal(bumpMessages.length, 1);
    const [message] = bumpMessages;
    assert.equal(message.from, "capture-test:demo");
    assert.equal(message.to, "orch:demo");
    assert.equal(message.kind, "contract");
    assert.ok(owesReadContract(message, "orch:demo"));
    assert.equal(waiting.find(c => c.id === message.id).disposition, "waiting");
    const row = bumped.thread.at(-1);
    assert.deepEqual(row, { id: message.id, from: "recorder", by: "Sam Rivera", kind: "question",
      text: bumpText, at: new Date(message.ts).toISOString() });
    assert.match(orchestratorBrief(), /Capture bump.*relay_send.*plain words/);
  });
  const response = { from: "orch:demo", to: "capture-test:demo", project: "demo", re: bumpMessages[0].id,
    text: "We need the account name before we can continue." };
  await api("/send", { ...response, from: "other:demo", text: "Different sender" });
  await api("/send", { ...response, to: "seat:demo", text: "Different recipient" });
  const update = await api("/send", response);
  const settled = await recorderContracts();
  const afterBump = (await cli(["--status", statusSource])).output.tickets[0];
  const replay = await cli(bumpArgs);
  check("only the orchestrator's direct answer appears and a retry returns the current ticket", () => {
    assert.equal(settled.find(c => c.id === response.re).answer.id, update.id);
    assert.deepEqual(afterBump.thread.slice(0, -1), bumped.thread);
    const row = afterBump.thread.at(-1);
    assert.deepEqual(row, { id: update.id, from: "agent", by: response.from, kind: "answer",
      text: response.text, re: response.re, at: new Date(row.at).toISOString() });
    assert.equal(afterBump.status, "blocked");
    assert.equal(afterBump.open_question, pending.id);
    assert.deepEqual(replay.output, afterBump);
    assert.equal(readFileSync(join(statusSource, "handoff.json"), "utf8"), receiptBytes);
  });

  check("the orchestrator checks the deployed product before marking live", () => {
    assert.match(orchestratorBrief(), /only after you check the deployed product.*relay_task_move.*live \{where, sha\}/);
  });
  const closed = await api("/task/update", { id: firstCard, status: "done", note: "Live in production", by: "orch:demo" });
  const doneAt = new Date(closed.task.history.at(-1).ts).toISOString();
  await api("/task/update", { id: firstCard, note: "deployed", by: "orch:demo" });
  const done = (await cli(["--status", statusSource])).output.tickets[0];
  check("completion uses the done transition and never infers deployment from notes", () => {
    assert.equal(done.done_at, doneAt);
    assert.equal(done.drill, drill);
    assert.equal(done.live, null);
  });
  const at = closed.task.updated + 1000;
  const verified = await captureStatus({ bundle: statusSource, request: async path => {
    if (path.startsWith("/capture/status")) return { status: 404 };
    const response = await hubRead(path);
    if (path.startsWith("/tasks?")) response.body.tasks.find(task => task.id === firstCard).live = { at, where: "demo", sha: "a1b2c3d" };
    return response;
  } });
  check("fallback returns the explicit deployment time separately from completion", () => {
    assert.equal(verified.tickets[0].live, new Date(at).toISOString());
    assert.equal(verified.tickets[0].done_at, doneAt);
    assert.equal(verified.tickets[0].drill, drill);
  });

  const beforeDelete = await cli(["--status", statusSource]);
  await api("/task/update", { id: secondCard, by: "seat:demo", delete: true });
  const deletion = (await api("/card?id=" + secondCard)).events.findLast(event => event.type === "deleted");
  const mixed = await cli(["--status", statusSource]);
  check("deleted card uses its event time and leaves the other ticket unchanged", () => {
    assert.equal(mixed.code, 0);
    assert.deepEqual(mixed.output.tickets[0], beforeDelete.output.tickets[0]);
    assert.deepEqual(mixed.output.tickets[1], { id: "status/2", status: "removed", card: secondCard, removed_at: new Date(deletion.ts).toISOString() });
  });

  const retired = bundle("retired");
  const old = await api("/task", { project: "retired", title: "old ticket", by: "seat:retired" });
  writeFileSync(join(retired, "handoff.json"), JSON.stringify({ project: "retired", tickets: { old: { card: old.task.id } } }));
  await api("/project/delete", { project: "retired" });
  const start = Date.now();
  const batchRemoved = await cli(["--status", retired, statusSource]);
  const singleRemoved = await cli(["--status", retired]);
  check("deleted project keeps first observation across batch and single polls", () => {
    assert.equal(batchRemoved.code, 0);
    const [gone, active] = batchRemoved.output.sessions;
    const removed_at = gone.tickets[0].removed_at;
    assert.ok(Date.parse(removed_at) >= start && Date.parse(removed_at) <= Date.now());
    assert.deepEqual(gone.tickets, [{ id: "old", status: "removed", card: old.task.id, removed_at }]);
    assert.deepEqual(singleRemoved.output.tickets, gone.tickets);
    assert.deepEqual(active.tickets, mixed.output.tickets);
  });

  const intakeSource = bundle("intake", true);
  writeFileSync(join(intakeSource, "handoff.json"), JSON.stringify({ schema: 1, project: null, tickets: { "intake/1": {}, "intake/2": {} } }));
  const intake = await cli(["--status", intakeSource], "http://127.0.0.1:9");
  check("project-less receipt answers intake without a hub, and says the hub was not read", () => {
    assert.equal(intake.code, 0);
    assert.deepEqual(intake.output.tickets.map(({ note: _note, note_plain: _plain, marks: _marks, ...row }) => row), [{ id: "intake/1", intake_id: null, status: "intake", waiting_on: "operator", waiting_request: null, waiting_since: null, needs_approval: false, approved_by: null, approved_at: null, checked: null, live: null, drill: null, done_at: null, thread: [], open_question: null }, { id: "intake/2", intake_id: null, status: "intake", waiting_on: "operator", waiting_request: null, waiting_since: null, needs_approval: false, approved_by: null, approved_at: null, checked: null, live: null, drill: null, done_at: null, thread: [], open_question: null }]);
    assert.match(intake.output.tickets[0].note, /^hub intake not read: /);
  });
  const unsent = await cli(["--status", bundle("unsent")]);
  check("status without a receipt fails and says why", () => { assert.equal(unsent.code, 1); assert.match(unsent.output.errors[0], /No handoff\.json receipt/); });

  const authHub = await startTestHub({ dir: join(dir, "auth-hub"), env: { RELAY_AUTH: "enforce" } });
  try {
    const identityScript = `import { loadOrCreate, signRequest } from ${JSON.stringify(new URL("../../lib/identity.mjs", import.meta.url).href)};
      const id = loadOrCreate("capture-owner", "human");
      const body = JSON.stringify({ name: id.name, kind: "human" });
      const response = await fetch(process.env.CAPTURE_AUTH_HUB + "/enroll", { method: "POST", headers: { "content-type": "application/json", ...signRequest(id, { method: "POST", path: "/enroll", body }) }, body });
      if (!response.ok) throw new Error(await response.text());`;
    const enroll = spawn(process.execPath, ["--input-type=module", "-e", identityScript], { cwd: root, env: { ...env, CAPTURE_AUTH_HUB: authHub.base }, stdio: ["ignore", "pipe", "pipe"] });
    let enrollmentError = ""; enroll.stderr.on("data", chunk => { enrollmentError += chunk; });
    assert.equal((await once(enroll, "exit"))[0], 0, enrollmentError);
    const authSource = bundle("authenticated");
    const authResult = await cli(["demo", authSource], authHub.base, { RELAY_SESSION: "", TRANTOR_IDENTITY: "capture-owner" });
    const authStatus = await cli(["--status", authSource], authHub.base, { RELAY_SESSION: "", TRANTOR_IDENTITY: "capture-owner" });
    check("status reads with the operator's key on an enforcing hub, from a session of no project", () => { assert.equal(authStatus.code, 0, JSON.stringify(authStatus)); assert.equal(authStatus.output.tickets[0].status, "todo"); assert.deepEqual(authStatus.output.message, { id: null, read: false }); });
    const strangerStatus = await cli(["--status", authSource], authHub.base, { RELAY_SESSION: "stranger:elsewhere", TRANTOR_IDENTITY: "nobody-enrolled" });
    check("a refused read is reported, not guessed", () => { assert.equal(strangerStatus.code, 1); assert.match(strangerStatus.output.errors[0], /^Hub refused the read \(stranger:elsewhere: 40[13]/); });
    check("app invocation signs with existing human identity on enforcing hub", () => { assert.equal(authResult.code, 2); assert.equal(authResult.output.cards[0].state, "done"); assert.match(authResult.output.errors[0], /No orchestrator registered/); });
  } finally { await stopHub(authHub); }

  console.log(`capture-handoff: ${checks} checks passed`);
} finally {
  if (proxy) { proxy.closeAllConnections(); proxy.close(); }
  if (hub) await stopHub(hub);
  rmSync(dir, { recursive: true, force: true });
}
