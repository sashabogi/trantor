import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { createCaptureRelay, statusCadence } from "../../hub/capture-relay.mjs";
import { createCaptureRelayService } from "../../hub/capture-relay-service.mjs";
import { createCaptureRelayHub } from "../../hub/capture-relay-hub.mjs";
import { createStoreRuntime } from "../../hub/store.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { createSessionRuntime } from "../../hub/routes/session.mjs";
import { routeIntake } from "../../hub/routes/intake.mjs";
import { validateConfigValue } from "../../lib/config-schema.mjs";
import { sendMessage, sendCaptureMessage, captureMessageInput } from "../../hub/send-message.mjs";
import { eventually } from "../lib/waits.mjs";

const root = new URL("../../", import.meta.url).pathname;
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const key = "relay-test-key-never-log-32-characters";
const baseTime = Date.parse("2026-12-19T00:00:00Z");
const input = (id, project = null) => ({ session: { id, title: id, project, recorded_by: { name: "Sam" } },
  bundle_url: `https://capture.example.com/bundles/${id}.zip`, tickets: [{ id: `${id}/1`, title: `Fix ${id}`, text: "Reproduce this bug", revision: "revision-1" }] });
const sessionTemplate = JSON.parse(execFileSync("tar", ["-xOf", join(root, "test/fixtures/capture/1eee291.tar.gz"), "fixtures/one-hour/session.json"], { encoding: "utf8" }));
const digest = text => createHash("sha256").update(text).digest("hex");
function metadata(bundle) {
  const files = new Map([["session.json", JSON.stringify({ ...sessionTemplate, ...bundle.session })], ["timeline.jsonl", ""], ["transcript.jsonl", ""]]);
  for (const [index, ticket] of bundle.tickets.entries()) {
    files.set(`tickets/${index + 1}.md`, `---\n${JSON.stringify({ schema: 1, id: ticket.id, title: ticket.title, kind: "problem", platform: "web", url: "", shots: ["shots/1.jpg"], cites: [] })}\n---\n${ticket.text}`);
  }
  files.set("shots/1.jpg", "media-must-not-be-downloaded");
  return files;
}

async function mock(run) {
  const rows = new Map();
  const calls = [];
  const cloud = { people: [], ticketReplies: [], requestReplies: [], requests: new Map() };
  let at = baseTime;
  let fail = () => false;
  const stateOf = row => row.failed ? "failed" : row.receipt ? "done" : row.claim ? "relaying" : "requested";
  const doc = (id, row) => ({ session_id: id, project: Object.hasOwn(row, "project") ? row.project : row.input?.session.project ?? row.receipt?.project ?? null,
    state: stateOf(row), claimed_at: row.claim ? new Date(row.claim.at).toISOString() : null, receipt: row.receipt ?? null, status: row.status ?? null });
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
    const answer = (code, value) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== `Bearer relay:${key}`) return answer(401, {});
    if (fail(req, res)) return;
    const url = new URL(req.url, "http://mock");
    if (url.pathname === "/v1/relay/heartbeat") {
      assert.equal(body.name, "hub"); assert.ok(body.version);
      return answer(200, { ...body, seen_at: new Date(at).toISOString() });
    }
    if (url.pathname === "/v1/handoffs") return answer(200, { handoffs: [...rows].filter(([, row]) =>
      stateOf(row) === url.searchParams.get("state")).map(([id, row]) => doc(id, row)) });
    if (url.pathname === "/v1/people") return answer(200, { people: cloud.people });
    for (const [route, replies] of [["handoff-replies", cloud.ticketReplies], ["request-replies", cloud.requestReplies]]) {
      if (url.pathname === `/v1/${route}`) return answer(200, { replies: replies.filter(row => row.state === "pending") });
      if (url.pathname.startsWith(`/v1/${route}/`) && url.pathname.endsWith("/result")) {
        const row = replies.find(row => row.key === decodeURIComponent(url.pathname.split("/")[3]));
        if (!row) return answer(404, {});
        assert.ok(["failed", "delivered"].includes(body.state));
        assert.ok(body.error === null || body.error.length <= 4000);
        if (row.state !== "delivered") Object.assign(row, body);
        return answer(200, { reply: row });
      }
    }
    if (url.pathname.startsWith("/v1/requests/") && req.method === "PUT") {
      const id = decodeURIComponent(url.pathname.split("/")[3]);
      assert.equal(id, `${body.project}#${body.id}`);
      assert.ok(Array.isArray(body.thread)); assert.ok(body.to.id);
      cloud.requests.set(id, body);
      return answer(200, { request: body });
    }
    const [, , , id, action, claim] = url.pathname.split("/");
    const row = rows.get(decodeURIComponent(id));
    if (!row) return answer(404, {});
    if (action === "handoff" && req.method === "GET") return answer(200, { handoff: doc(id, row) });
    if (action === "handoff" && claim === "claim") {
      if (row.receipt || (row.claim && at - row.claim.at < 300_000)) return answer(409, {});
      row.claim = { relay: "relay", at };
      return answer(200, { handoff: doc(id, row) });
    }
    if (action === "handoff" && claim === "result") {
      assert.ok(["done", "failed"].includes(body.state));
      if (body.state === "done") assert.ok(body.receipt);
      else { assert.equal(body.receipt, null); assert.ok(body.error); }
      if (stateOf(row) !== "relaying") return answer(409, {});
      row.failed = body.state === "failed";
      row.receipt = body.receipt; return answer(200, { handoff: doc(id, row) });
    }
    if (action === "handoff" && claim === "status") {
      assert.ok(body.status);
      if (stateOf(row) !== "done") return answer(409, {});
      row.status = body.status; return answer(200, { handoff: doc(id, row) });
    }
    const files = metadata(row.input);
    if (action === "manifest") return answer(200, { schema: 1, session_id: row.input.session.id,
      files: [...files].map(([path, text]) => ({ path, size: Buffer.byteLength(text), sha256: digest(text) })) });
    if (action === "files") { res.end(files.get(url.pathname.split("/").slice(5).map(decodeURIComponent).join("/"))); return; }
    return answer(404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const serviceUrl = `http://127.0.0.1:${server.address().port}`;
  const now = () => at;
  const service = createCaptureRelayService({ serviceUrl, key, version: "test-version", now });
  try { await run({ rows, calls, cloud, service, serviceUrl, now, advance: ms => { at += ms; }, fail: fn => { fail = fn; } }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

async function context(dir) {
  const store = await createStoreRuntime({ STORE_KIND: "json", ORG_ID: "relay-test", DATA: join(dir, "bus.json") });
  const auth = createAuthRuntime({ state: store.state, markDirty: store.markDirty, AUTH_MODE: "enforce", LOOPBACK_BIND: true,
    ENROLL_MODE: "invite", seenNonces: new Map(), SUPERSEDE_GRACE_MS: 60_000 });
  const events = createEventRuntime({ state: store.state, markDirty: store.markDirty, AUTH_MODE: "enforce", ONLINE_MS: 300_000,
    canon: auth.canon, notifier: { notify: async () => {} } });
  const { queueProjectStart, cancelPrompt, machineReports } = createSessionRuntime({ state: store.state, markDirty: store.markDirty,
    appendEvent: events.appendEvent, pushEventToStreams: events.pushEventToStreams, attachmentsDir: join(dir, "attachments") });
  const ctx = { ...store, ...auth, ...events, queueProjectStart, cancelPrompt, machineReports,
    ONLINE_MS: 300_000, assertNoSecrets: () => ({ ok: true }), hubSend: () => {} };
  return ctx;
}

test("claimed project and unassigned hand-offs use hub intake, persist, dedupe after restart, and batch status", async () => {
  const dir = mkdtempSync(join(out, "relay-"));
  try {
    await mock(async ({ rows, calls, service, serviceUrl, advance, now }) => {
      let ctx = await context(dir);
      ctx.state.peers["orch:demo"] = { kind: "orch", project: "demo", lastSeen: Date.now() };
      ctx.state.orgPolicy.capture = { demo: "auto" };
      rows.set("loose", { input: input("loose") });
      rows.set("project", { input: input("project", "demo") });
      let batches = 0;
      let adapter = createCaptureRelayHub(ctx);
      const complete = service.complete;
      service.complete = async (id, receipt, signal) => {
        const persisted = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
        if (id === "loose") assert.equal(persisted.captureIntake.tickets.length, 1);
        else assert.ok(persisted.tasks.some(task => task.id === receipt.tickets[`${id}/1`].card));
        return complete(id, receipt, signal);
      };
      let relay = createCaptureRelay({ service, ...adapter, readStatuses: async (...args) => { batches++; return adapter.readStatuses(...args); }, now });
      await relay.tick();
      relay.stop();
      assert.equal(rows.get("loose").receipt.tickets["loose/1"].intake, 1);
      const card = rows.get("project").receipt.tickets["project/1"].card;
      assert.equal(rows.get("loose").status.tickets[0].status, "intake");
      assert.equal(rows.get("project").status.tickets[0].card, card);
      assert.equal(batches, 1);
      assert.equal(ctx.state.tasks.find(task => task.id === card).needsApproval, undefined);
      ctx.state.orgPolicy.capture.demo = "ask";
      const held = await adapter.intake(input("approval", "demo"), new AbortController().signal);
      assert.equal(ctx.state.tasks.find(task => task.id === held.tickets["approval/1"].card).needsApproval, true);
      assert.ok(ctx.state.tasks.find(task => task.id === card).log[0].text.includes(`Bundle (Trantor Tickets): ${serviceUrl}/v1/sessions/project/manifest`));
      assert.ok(calls.every(call => call.auth === `Bearer relay:${key}`));
      assert.equal(calls.filter(call => call.url.includes("/files/shots/")).length, 0);
      const count = { tasks: ctx.state.tasks.length, intake: ctx.state.captureIntake.tickets.length, messages: ctx.state.messages.length };
      ctx = await context(dir);
      adapter = createCaptureRelayHub(ctx);
      for (const row of rows.values()) { delete row.receipt; delete row.claim; }
      advance(30_000);
      relay = createCaptureRelay({ service, ...adapter, now });
      await relay.tick();
      relay.stop();
      assert.deepEqual({ tasks: ctx.state.tasks.length, intake: ctx.state.captureIntake.tickets.length, messages: ctx.state.messages.length }, count);
      assert.equal(rows.get("project").receipt.tickets["project/1"].card, card);
      assert.equal(ctx.state.events.filter(event => event.type === "intake.pending").length, 1);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("failed persistence prevents acknowledgement; the next pass retries the same intake", async () => {
  const dir = mkdtempSync(join(out, "relay-flush-"));
  try {
    await mock(async ({ rows, service, now, advance }) => {
      const ctx = await context(dir);
      const adapter = createCaptureRelayHub(ctx);
      rows.set("persist", { input: input("persist") });
      mkdirSync(join(dir, "bus.json"));
      const logs = [];
      const relay = createCaptureRelay({ service, ...adapter, now, log: message => logs.push(message) });
      await relay.tick();
      assert.equal(rows.get("persist").receipt, undefined);
      assert.equal(ctx.state.captureIntake.tickets.length, 1);
      rmSync(join(dir, "bus.json"), { recursive: true });
      // The store holds off after a failed save, so passes run until one is let through.
      await eventually(async () => { advance(30_000); await relay.tick(); return rows.get("persist").receipt; }, "the retried intake");
      relay.stop();
      assert.equal(ctx.state.captureIntake.tickets.length, 1);
      assert.equal(logs.some(line => line.includes(key)), false);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("fresh claims block filing; claims older than five minutes can be taken over", async () => {
  await mock(async ({ rows, service, now, advance }) => {
    rows.set("claim", { input: input("claim"), claim: { relay: "other-hub", at: now() } });
    let filed = 0;
    const relay = createCaptureRelay({ service, now, intake: async () => { filed++; return { project: null, tickets: {} }; }, readStatuses: async () => new Map() });
    await relay.tick();
    assert.equal(filed, 0);
    advance(300_001);
    await relay.tick();
    relay.stop();
    assert.equal(filed, 1);
  });
});

test("status replaces whole documents at open/done cadences with one batch read", async () => {
  await mock(async ({ rows, service, now, advance, calls }) => {
    const doneAt = new Date(now()).toISOString();
    const done = (at = doneAt, live = null) => ({ tickets: [{ id: "t", status: "done", done_at: at, live }] });
    for (const [id, status] of [["open", { tickets: [{ status: "doing" }] }], ["done", done()],
      ["live", done(doneAt, doneAt)], ["old", done(new Date(now() - 8 * 86400_000).toISOString())]]) {
      rows.set(id, { receipt: { project: "demo", tickets: {} }, status });
    }
    const batches = [];
    const relay = createCaptureRelay({ service, now, intake: async () => {}, readStatuses: async due => {
      batches.push(due.map(row => row.id));
      return new Map(due.map(row => [row.id, { project: "demo", tickets: rows.get(row.id).status.tickets, message: { id: null, read: false } }]));
    } });
    await relay.tick();
    assert.deepEqual(batches, [["open", "done"]]);
    advance(30_000); await relay.tick();
    assert.equal(batches.length, 1);
    advance(30_000); await relay.tick();
    assert.deepEqual(batches.at(-1), ["open"]);
    advance(540_000); await relay.tick();
    relay.stop();
    assert.deepEqual(batches.at(-1), ["open", "done"]);
    assert.equal(calls.filter(call => call.url === "/v1/relay/heartbeat").length, 4);
    assert.equal(calls.filter(call => call.url === "/v1/handoffs?state=done").length, 3);
    assert.ok(calls.filter(call => call.url.endsWith("/status")).every(call => call.method === "PUT" && "message" in call.body.status));
    assert.equal(statusCadence(done(), now() + 8 * 86400_000), Infinity);
  });
});

test("a failed session backs off independently and does not block its siblings", async () => {
  await mock(async ({ rows, calls, service, now, advance, fail }) => {
    for (const id of ["bad", "good"]) rows.set(id, { receipt: { project: "demo", tickets: {} } });
    fail((req, res) => {
      if (req.url !== "/v1/sessions/bad/handoff/status") return false;
      res.writeHead(503); res.end(key); return true;
    });
    const logs = [];
    const relay = createCaptureRelay({ service, now, log: line => logs.push(line), intake: async () => {},
      readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [{ status: "doing" }] }])) });
    await relay.tick();
    assert.ok(rows.get("good").status);
    advance(30_000); await relay.tick();
    advance(30_000); await relay.tick();
    assert.equal(calls.filter(call => call.url === "/v1/sessions/bad/handoff/status").length, 2);
    assert.equal(calls.filter(call => call.url === "/v1/sessions/good/handoff/status").length, 1);
    assert.equal(logs.some(line => line.includes(key)), false);
    advance(120_000); fail(() => false); await relay.tick();
    relay.stop();
    assert.ok(rows.get("bad").status);
  });
});

test("no overlapping passes; a hung response body times out and heartbeat continues", async () => {
  await mock(async ({ service, calls, now, advance, fail }) => {
    fail((req, res) => {
      if (!req.url.includes("state=requested")) return false;
      res.writeHead(200, { "content-type": "application/json" }); res.write('{"sessions":'); return true;
    });
    const relay = createCaptureRelay({ service, now, timeoutMs: 50, log: () => {}, intake: async () => {}, readStatuses: async () => new Map() });
    const pass = relay.tick();
    assert.deepEqual(await relay.tick(), { skipped: true });
    await pass;
    advance(30_000); fail(() => false);
    await relay.tick();
    relay.stop();
    assert.equal(calls.filter(call => call.url === "/v1/relay/heartbeat").length, 2);
  });
});

test("missing key disables the pass once, and stopping aborts an active call", async () => {
  const logs = [];
  const off = createCaptureRelay({ enabled: false, log: line => logs.push(line) });
  await off.tick(); await off.tick(); off.start(); off.stop();
  assert.equal(logs.length, 1);
  assert.match(logs[0], /CAPTURE_RELAY_KEY is not set/);
  let aborted = false;
  const relay = createCaptureRelay({ service: { heartbeat: signal => new Promise(resolve => {
    signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true });
  }) }, log: () => {} });
  const pass = relay.tick();
  relay.stop();
  await pass;
  assert.equal(aborted, true);
});

test("service URL configuration accepts a base path and rejects embedded credentials", () => {
  assert.equal(validateConfigValue("capture.serviceUrl", "https://capture.example.com/api"), "https://capture.example.com/api");
  assert.equal(validateConfigValue("capture.serviceUrl", ""), "");
  for (const url of ["file:///tmp/capture", "https://key@capture.example.com", "https://capture.example.com/?key=x"]) {
    assert.throws(() => validateConfigValue("capture.serviceUrl", url));
  }
});

test("real hub starts its relay with config and environment only; no Mac process or checkout", async () => {
  await mock(async ({ rows, serviceUrl }) => {
    const dir = mkdtempSync(join(out, "relay-startup-"));
    const configDir = join(dir, "config");
    mkdirSync(configDir);
    writeFileSync(join(configDir, "config.json"), JSON.stringify({ capture: { serviceUrl } }));
    rows.set("startup", { input: input("startup") });
    const proc = spawn(process.execPath, [join(root, "hub.mjs")], { cwd: root, stdio: ["ignore", "ignore", "pipe"],
      env: { PATH: process.env.PATH, HOME: dir, AGENT_BUS_DIR: configDir, RELAY_DATA_DIR: dir,
        RELAY_PORT: "0", RELAY_HOST: "127.0.0.1", RELAY_AUTH: "enforce", CAPTURE_RELAY_KEY: key } });
    let stderr = "";
    proc.stderr.on("data", data => { stderr += data; });
    const closed = once(proc, "close");
    try {
      await eventually(() => rows.get("startup").status || proc.exitCode !== null, "the hub's relay to report the startup session");
      assert.equal(proc.exitCode, null, stderr);
      assert.equal(rows.get("startup").status?.tickets[0].status, "intake", stderr);
      assert.equal(stderr.includes(key), false);
      const saved = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
      assert.equal(saved.captureIntake.tickets[0].bundle, `${serviceUrl}/v1/sessions/startup/manifest`);
    } finally {
      if (proc.exitCode === null) proc.kill("SIGTERM");
      await closed;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("bad claims never file: wrong session, invalid dedupe key, oversized text", async () => {
  await mock(async ({ rows, service, now, advance }) => {
    let filed = 0;
    const relay = createCaptureRelay({ service, now, log: () => {}, intake: async () => { filed++; }, readStatuses: async () => new Map() });
    rows.set("invalid", { input: input("different") });
    await relay.tick();
    rows.get("invalid").input = input("invalid");
    rows.get("invalid").input.tickets[0].id = "invalid/with space";
    advance(30_000); await relay.tick();
    rows.get("invalid").input = input("invalid");
    rows.get("invalid").input.tickets[0].text = "x".repeat(256 * 1024 + 1);
    advance(60_000); await relay.tick();
    relay.stop();
    assert.equal(filed, 0);
  });
});

test("restart takes over a stale claim after a failed result write without filing twice", async () => {
  const dir = mkdtempSync(join(out, "relay-takeover-"));
  try {
    await mock(async ({ rows, service, serviceUrl, now, advance, fail, calls }) => {
      rows.set("retry", { input: input("retry") });
      fail((req, res) => {
        if (!req.url.endsWith("/handoff/result")) return false;
        res.writeHead(503); res.end("{}"); return true;
      });
      let ctx = await context(dir);
      let relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now, log: () => {} });
      await relay.tick(); relay.stop();
      assert.equal(rows.get("retry").receipt, undefined);
      assert.equal(ctx.state.captureIntake.tickets.length, 1);
      const intakeId = ctx.state.captureIntake.tickets[0].id;
      ctx = await context(dir);
      const restarted = createCaptureRelayService({ serviceUrl, key, version: "restart", now });
      relay = createCaptureRelay({ service: restarted, ...createCaptureRelayHub(ctx), now });
      fail(() => false);
      advance(30_000); await relay.tick();
      assert.equal(rows.get("retry").receipt, undefined);
      advance(270_001); await relay.tick(); relay.stop();
      assert.equal(rows.get("retry").receipt.tickets["retry/1"].intake, intakeId);
      assert.equal(ctx.state.captureIntake.tickets.length, 1);
      assert.equal(ctx.state.events.filter(event => event.type === "intake.pending").length, 1);
      assert.equal(calls.filter(call => call.url.endsWith("/handoff/claim")).length, 2);
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("filing an intake ticket preserves service URLs and the existing Mac bundle wording", async () => {
  const dir = mkdtempSync(join(out, "relay-intake-"));
  try {
    const ctx = await context(dir);
    ctx.state.projectMeta.demo = {};
    const adapter = createCaptureRelayHub(ctx);
    for (const [id, bundle, machine] of [["url", "https://capture.example.com/v1/sessions/url/manifest", ""], ["mac", "/Users/alice/session", "studio-mac"]]) {
      await adapter.intake({ ...input(id), bundle_url: bundle, machine }, new AbortController().signal);
    }
    let answer;
    await routeIntake({ req: { method: "POST" }, res: {}, P: "/intake/file", q: {}, auth: { identity: { name: "operator" } },
      ctx: { ...ctx, body: async () => ({ project: "demo" }), json: (_res, status, body) => { answer = { status, body }; return true; } } });
    assert.equal(answer.status, 200);
    const remote = ctx.state.tasks.find(task => task.title === "Fix url");
    assert.match(remote.log[0].text, /Bundle \(Trantor Tickets\): https:\/\/capture\.example\.com\/v1\/sessions\/url\/manifest/);
    assert.doesNotMatch(remote.log[0].text, /on this Mac|\(on /);
    const local = ctx.state.tasks.find(task => task.title === "Fix mac");
    assert.match(local.log[0].text, /Bundle: \/Users\/alice\/session \(on studio-mac\)/);
    assert.match(local.drill, /screenshots, if on this Mac/);
    await ctx.flush();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const author = { id: "sam", display_name: "Sam" };
const queuedTicket = (ticket, kind = "answer") => ({ key: randomUUID(), ticket, kind, text: "Recorder text", by: author, state: "pending" });
const queuedRequest = (card, kind = "answer") => ({ key: randomUUID(), request: `demo#${card}`, project: "demo", card, kind,
  text: "Person text", by: author, state: "pending" });
async function hubFixture(run) {
  const dir = mkdtempSync(join(out, "relay-passes-"));
  try { await run(await context(dir)); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
async function projectTicket(ctx, id) {
  ctx.state.peers["orch:demo"] = { kind: "orch", project: "demo", lastSeen: Date.now() };
  ctx.state.orgPolicy.capture = { demo: "auto" };
  return createCaptureRelayHub(ctx).intake(input(id, "demo"), new AbortController().signal);
}
function fromOrchestrator(ctx, message) {
  const result = sendMessage(ctx, { identity: { name: "orch:demo", kind: "human", scopes: [{ project: "*", role: "owner" }] },
    checkOrchestrator: () => {} }, { from: "orch:demo", project: "demo", ...message });
  assert.equal(result.code, 200, JSON.stringify(result));
  return result.payload;
}

test("ticket answers and asks reach both parties, and replaying a UUID after restart adds no message", async () => {
  await hubFixture(async ctx => mock(async ({ rows, cloud, service, now, advance }) => {
    const receipt = await projectTicket(ctx, "conversation");
    rows.set("conversation", { receipt });
    const card = receipt.tickets["conversation/1"].card;
    fromOrchestrator(ctx, { to: "recorder", kind: "ask", text: `Question on #${card}: which browser?` });
    const answer = queuedTicket("conversation/1");
    cloud.ticketReplies.push(answer);
    let relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now });
    await relay.tick();
    assert.equal(answer.state, "delivered");
    assert.equal(rows.get("conversation").status.tickets[0].open_question, null);
    assert.ok(rows.get("conversation").status.tickets[0].thread.some(row => row.kind === "answer" && row.by === "Sam"));
    const question = queuedTicket("conversation/1", "ask");
    cloud.ticketReplies.push(question);
    advance(30_000); await relay.tick();
    assert.equal(question.state, "delivered");
    const before = ctx.state.messages.length;
    relay.stop(); question.state = "pending";
    relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now });
    await relay.tick();
    assert.equal(question.state, "delivered");
    assert.equal(ctx.state.messages.length, before);
    const task = ctx.state.tasks.find(task => task.id === card);
    const bump = Number(Object.keys(task.captureBumps)[0]);
    fromOrchestrator(ctx, { to: "capture-relay", re: bump, text: "The browser issue is being tested." });
    await ctx.flush();
    advance(60_000); await relay.tick(); relay.stop();
    assert.ok(rows.get("conversation").status.tickets[0].thread.some(row => row.text === "The browser issue is being tested."));
  }));
});

test("roster, requests, empty-note redirects and answers synchronize without repeated writes", async () => {
  await hubFixture(async ctx => mock(async ({ rows, cloud, calls, service, now, advance }) => {
    cloud.people = ["sam", "pat"].map(id => ({ id, name: id, roles: ["owner"], about: "Product", projects: ["demo"] }));
    const receipt = await projectTicket(ctx, "people");
    rows.set("people", { receipt });
    const adapter = createCaptureRelayHub(ctx);
    let rosterWrites = 0;
    const relay = createCaptureRelay({ service, ...adapter, now, pushRoster: async (...args) => { rosterWrites++; await adapter.pushRoster(...args); } });
    await relay.tick();
    assert.deepEqual(ctx.state.capturePeople, cloud.people);
    const parent = receipt.tickets["people/1"].card;
    const sent = fromOrchestrator(ctx, { to: "person:sam", kind: "ask", text: `Question on #${parent}: approve this change?` });
    const card = sent.request;
    advance(30_000); await relay.tick();
    assert.equal(cloud.requests.get(`demo#${card}`).to.id, "sam");
    const redirect = { ...queuedRequest(card, "redirect"), text: "", to: { id: "pat", name: "pat" } };
    cloud.requestReplies.push(redirect);
    advance(30_000); await relay.tick();
    assert.equal(redirect.state, "delivered");
    advance(30_000); await relay.tick();
    assert.equal(cloud.requests.get(`demo#${card}`).to.id, "pat");
    assert.ok(cloud.requests.get(`demo#${card}`).open_question);
    const answer = { ...queuedRequest(card), by: { id: "pat", display_name: "Pat" } };
    cloud.requestReplies.push(answer);
    advance(30_000); await relay.tick();
    assert.equal(answer.state, "delivered");
    advance(30_000); await relay.tick();
    assert.equal(cloud.requests.get(`demo#${card}`).open_question, null);
    assert.equal(cloud.requests.get(`demo#${card}`).status, "done");
    assert.equal(calls.filter(call => call.url === `/v1/requests/demo%23${card}`).length, 3);
    advance(450_000); await relay.tick();
    assert.equal(rosterWrites, 1);
    cloud.people[0].about = "Changed role description";
    advance(600_000); await relay.tick(); relay.stop();
    assert.equal(rosterWrites, 2);
    assert.equal(ctx.state.capturePeople[0].about, "Changed role description");
    assert.throws(() => captureMessageInput(ctx, { key: randomUUID(), by: "Sam", text: "" }), /non-empty/);
    for (const [target, ask, request] of [[parent, true, false], [parent, false, false], [card, false, true]]) {
      assert.equal(sendCaptureMessage(ctx, {}, { project: "demo", card: target, key: randomUUID(), by: "Sam", text: "" }, ask, request).code, 400);
    }
  }));
});

test("ticket and request replies each get exactly five refused attempts, then failed", async () => {
  await mock(async ({ rows, cloud, service, now, advance }) => {
    rows.set("refused", { receipt: { project: "demo", tickets: {} } });
    const ticket = queuedTicket("refused/1", "ask");
    const request = queuedRequest(42);
    cloud.ticketReplies.push(ticket); cloud.requestReplies.push(request);
    const counts = { ticket: 0, request: 0 };
    const reject = kind => { counts[kind]++; throw Object.assign(new Error("No open question on this ticket"), { hubRefusal: true }); };
    const relay = createCaptureRelay({ service, now, intake: async () => {}, readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [] }])),
      deliverTicket: async () => reject("ticket"), deliverRequestReply: async () => reject("request") });
    for (let index = 0; index < 5; index++) {
      await relay.tick();
      assert.equal(ticket.state, index === 4 ? "failed" : "pending");
      assert.equal(request.state, ticket.state);
      advance(30_000);
    }
    await relay.tick(); relay.stop();
    assert.deepEqual(counts, { ticket: 5, request: 5 });
    assert.match(ticket.error, /No open question/);
    assert.equal(request.error, ticket.error);
  });
});

test("a failed result PUT retries only the saved result for both reply classes", async () => {
  await mock(async ({ rows, cloud, service, now, advance, fail }) => {
    rows.set("result", { receipt: { project: "demo", tickets: {} } });
    const ticket = queuedTicket("result/1"); const request = queuedRequest(42);
    cloud.ticketReplies.push(ticket); cloud.requestReplies.push(request);
    let executions = 0;
    fail((req, res) => {
      if (!req.url.includes("-replies/") || !req.url.endsWith("/result")) return false;
      res.writeHead(503); res.end(key); return true;
    });
    const logs = [];
    const relay = createCaptureRelay({ service, now, log: line => logs.push(line), intake: async () => {},
      readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [] }])),
      deliverTicket: async () => { executions++; }, deliverRequestReply: async () => { executions++; } });
    await relay.tick(); advance(30_000); await relay.tick();
    assert.equal(executions, 2);
    assert.equal(ticket.state, "pending"); assert.equal(request.state, "pending");
    fail(() => false); advance(60_000); await relay.tick(); relay.stop();
    assert.equal(executions, 2);
    assert.equal(ticket.state, "delivered"); assert.equal(request.state, "delivered");
    assert.ok(logs.every(line => !line.includes(key)));
  });
});

test("reply acknowledgements wait for durable storage and retry with the original UUID", async () => {
  await hubFixture(async ctx => mock(async ({ rows, cloud, service, now, advance }) => {
    const receipt = await projectTicket(ctx, "durable"); rows.set("durable", { receipt });
    const card = receipt.tickets["durable/1"].card;
    fromOrchestrator(ctx, { to: "recorder", kind: "ask", text: `Question on #${card}: what happened?` });
    const reply = queuedTicket("durable/1"); cloud.ticketReplies.push(reply);
    const flush = ctx.flush;
    ctx.flush = async () => { throw new Error("persistence unavailable"); };
    const relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now, log: () => {} });
    await relay.tick();
    assert.equal(reply.state, "pending");
    const count = ctx.state.messages.length;
    ctx.flush = flush;
    advance(30_000); await relay.tick(); relay.stop();
    assert.equal(reply.state, "delivered");
    assert.equal(ctx.state.messages.length, count);
  }));
});

test("status settling accepts keyed tickets and updated_at; unchanged documents are not put", async () => {
  const recent = { tickets: { "s/1": { state: "done", updated_at: new Date(baseTime).toISOString() } } };
  assert.equal(statusCadence(recent, baseTime), 600_000);
  assert.equal(statusCadence(recent, baseTime + 7 * 86400_000), Infinity);
  assert.equal(statusCadence({ tickets: [{ status: "doing", live: true }] }, baseTime), Infinity);
  await mock(async ({ rows, calls, service, now, advance }) => {
    rows.set("unchanged", { receipt: { project: "demo", tickets: {} }, status: recent });
    let reads = 0;
    const relay = createCaptureRelay({ service, now, intake: async () => {}, readStatuses: async () => { reads++; return new Map([["unchanged", recent]]); } });
    await relay.tick(); advance(600_000); await relay.tick(); relay.stop();
    assert.equal(reads, 2);
    assert.equal(calls.filter(call => call.url.endsWith("/handoff/status")).length, 0);
  });
});

test("two relays and a restarted relay dedupe ticket asks and request redirects by UUID", async () => {
  await hubFixture(async ctx => mock(async ({ rows, cloud, service, now }) => {
    const receipt = await projectTicket(ctx, "parallel"); rows.set("parallel", { receipt });
    const adapter = createCaptureRelayHub(ctx);
    cloud.people = ["sam", "pat"].map(id => ({ id, name: id, roles: [], about: "", projects: ["demo"] }));
    await adapter.pushRoster({ people: cloud.people }, new AbortController().signal);
    const parent = receipt.tickets["parallel/1"].card;
    const card = fromOrchestrator(ctx, { to: "person:sam", kind: "ask", text: `Question on #${parent}: approve?` }).request;
    const ticket = queuedTicket("parallel/1", "ask");
    const redirect = { ...queuedRequest(card, "redirect"), text: "", to: { id: "pat", name: "pat" } };
    cloud.ticketReplies.push(ticket); cloud.requestReplies.push(redirect);
    const synchronize = method => {
      let count = 0; let ready;
      const both = new Promise(resolve => { ready = resolve; });
      return async signal => {
        const replies = await service[method](signal);
        if (++count === 2) ready();
        await both;
        return replies;
      };
    };
    const shared = { ...service, ticketReplies: synchronize("ticketReplies"), requestReplies: synchronize("requestReplies") };
    const relays = [0, 1].map(() => createCaptureRelay({ service: shared, ...adapter, now }));
    const before = ctx.state.messages.length;
    await Promise.all(relays.map(relay => relay.tick())); relays.forEach(relay => relay.stop());
    assert.equal(ticket.state, "delivered"); assert.equal(redirect.state, "delivered");
    assert.equal(ctx.state.messages.length, before + 2);
    ticket.state = redirect.state = "pending";
    const restarted = createCaptureRelay({ service, ...adapter, now });
    await restarted.tick(); restarted.stop();
    assert.equal(ticket.state, "delivered"); assert.equal(redirect.state, "delivered");
    assert.equal(ctx.state.messages.length, before + 2);
    assert.equal(ctx.state.tasks.find(task => task.id === card).captureThread.filter(row => row.kind === "redirect").length, 1);
  }));
});

test("an old receipt resolves replies after inbox filing, and unknown ticket kinds are answers", async () => {
  await hubFixture(async ctx => mock(async ({ rows, cloud, service, now }) => {
    ctx.state.projectMeta.demo = {};
    ctx.state.peers["orch:demo"] = { kind: "orch", project: "demo", lastSeen: Date.now() };
    const adapter = createCaptureRelayHub(ctx);
    const receipt = await adapter.intake(input("inbox"), new AbortController().signal);
    rows.set("inbox", { receipt });
    let answer;
    await routeIntake({ req: { method: "POST" }, res: {}, P: "/intake/file", q: {}, auth: { identity: { name: "operator" } },
      ctx: { ...ctx, body: async () => ({ project: "demo" }), json: (_res, status, body) => { answer = { status, body }; return true; } } });
    assert.equal(answer.status, 200);
    const card = ctx.state.tasks.find(task => task.source === "capture").id;
    fromOrchestrator(ctx, { to: "recorder", kind: "ask", text: `Question on #${card}: which screen?` });
    const reply = queuedTicket("inbox/1", "legacy"); cloud.ticketReplies.push(reply);
    const relay = createCaptureRelay({ service, ...adapter, now });
    await relay.tick(); relay.stop();
    assert.equal(reply.state, "delivered");
    assert.equal(rows.get("inbox").status.tickets[0].project, "demo");
    assert.equal(rows.get("inbox").status.tickets[0].open_question, null);
    assert.equal(receipt.project, null);
  }));
});

test("hand-off metadata follows the chosen project and drops unsupported drafting statistics", async () => {
  await hubFixture(async ctx => mock(async ({ rows, service, now }) => {
    ctx.state.peers["orch:demo"] = { kind: "orch", project: "demo", lastSeen: Date.now() };
    const bundle = input("retarget", "old-project");
    bundle.session.stats = { ...sessionTemplate.stats, drafting: { ...sessionTemplate.stats?.drafting, unsupported_stat: 99 } };
    rows.set("retarget", { input: bundle, project: "demo" });
    const relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now });
    await relay.tick(); relay.stop();
    assert.equal(rows.get("retarget").receipt.project, "demo");
    assert.equal(ctx.state.tasks[0].project, "demo");
  }));
});

test("refused partial hand-offs publish failed only after durable filing", async () => {
  await hubFixture(async ctx => mock(async ({ rows, calls, service, now, advance }) => {
    rows.set("no-orchestrator", { input: input("no-orchestrator", "demo") });
    const flush = ctx.flush;
    ctx.flush = async () => { throw new Error("disk unavailable"); };
    const relay = createCaptureRelay({ service, ...createCaptureRelayHub(ctx), now, log: () => {} });
    await relay.tick();
    assert.equal(rows.get("no-orchestrator").failed, undefined);
    assert.equal(calls.filter(call => call.url.endsWith("/handoff/result")).length, 0);
    ctx.flush = flush;
    advance(30_000); await relay.tick(); relay.stop();
    assert.equal(rows.get("no-orchestrator").failed, true);
    const result = calls.find(call => call.url.endsWith("/handoff/result"));
    assert.deepEqual(result.body, { state: "failed", receipt: null, error: "No project orchestrator registered" });
    assert.equal(ctx.state.tasks.length, 1);
  }));
});

test("a redirect without a recipient remains pending without spending delivery attempts", async () => {
  await mock(async ({ cloud, service, now, advance }) => {
    const reply = queuedRequest(42, "redirect"); cloud.requestReplies.push(reply);
    let deliveries = 0;
    const relay = createCaptureRelay({ service, now, intake: async () => {}, readStatuses: async () => new Map(),
      deliverRequestReply: async () => { deliveries++; } });
    for (let count = 0; count < 6; count++) { await relay.tick(); advance(30_000); }
    assert.equal(reply.state, "pending"); assert.equal(deliveries, 0);
    reply.to = { id: "sam", name: "Sam" };
    await relay.tick(); relay.stop();
    assert.equal(reply.state, "delivered"); assert.equal(deliveries, 1);
  });
});
