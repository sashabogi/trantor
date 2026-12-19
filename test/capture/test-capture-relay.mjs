import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createCaptureRelay, statusCadence } from "../../hub/capture-relay.mjs";
import { createCaptureRelayService } from "../../hub/capture-relay-service.mjs";
import { createCaptureRelayHub } from "../../hub/capture-relay-hub.mjs";
import { createStoreRuntime } from "../../hub/store.mjs";
import { createAuthRuntime } from "../../hub/auth.mjs";
import { createEventRuntime } from "../../hub/events.mjs";
import { validateConfigValue } from "../../lib/config-schema.mjs";

const root = new URL("../../", import.meta.url).pathname;
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const key = "relay-test-key-never-log";
const baseTime = Date.parse("2026-12-19T00:00:00Z");
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const input = (id, project = null) => ({ session: { id, title: id, project, recorded_by: { name: "Sam" } },
  bundle_url: `https://capture.example/bundles/${id}.zip`, tickets: [{ id: `${id}/1`, title: `Fix ${id}`, text: "Reproduce this bug", revision: "revision-1" }] });

async function mock(run) {
  const rows = new Map();
  const calls = [];
  let at = baseTime;
  let fail = () => false;
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    calls.push({ method: req.method, url: req.url, body, auth: req.headers.authorization });
    const answer = (code, value) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.headers.authorization !== `Bearer relay:${key}`) return answer(401, {});
    if (fail(req, res)) return;
    const url = new URL(req.url, "http://mock");
    if (url.pathname === "/relay/heartbeat") return answer(200, { ok: true });
    if (url.pathname === "/sessions") return answer(200, { sessions: [...rows].filter(([, row]) =>
      url.searchParams.get("handoff") === "pending" ? !row.receipt : !!row.receipt).map(([id, row]) =>
      row.receipt ? { id, receipt: row.receipt, status: row.status } : { id }) });
    const [, , id, action, claim] = url.pathname.split("/");
    const row = rows.get(decodeURIComponent(id));
    if (!row) return answer(404, {});
    if (action === "handoff" && claim === "claim") {
      if (row.claim && row.claim.relay !== body.relay && at - row.claim.at <= 300_000) return answer(409, {});
      row.claim = { relay: body.relay, at };
      return answer(200, row.input);
    }
    if (action === "handoff") { row.receipt = body; return answer(200, { ok: true }); }
    if (action === "status") { row.status = body; return answer(200, { ok: true }); }
    return answer(404, {});
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const serviceUrl = `http://127.0.0.1:${server.address().port}`;
  const now = () => at;
  const service = createCaptureRelayService({ serviceUrl, key, relayId: "test-hub", now });
  try { await run({ rows, calls, service, serviceUrl, now, advance: ms => { at += ms; }, fail: fn => { fail = fn; } }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}

async function context(dir) {
  const store = await createStoreRuntime({ STORE_KIND: "json", ORG_ID: "relay-test", DATA: join(dir, "bus.json") });
  const auth = createAuthRuntime({ state: store.state, markDirty: store.markDirty, AUTH_MODE: "enforce", LOOPBACK_BIND: true,
    ENROLL_MODE: "invite", seenNonces: new Map(), SUPERSEDE_GRACE_MS: 60_000 });
  const events = createEventRuntime({ state: store.state, markDirty: store.markDirty, AUTH_MODE: "enforce", ONLINE_MS: 300_000,
    canon: auth.canon, notifier: { notify: async () => {} } });
  const ctx = { ...store, ...auth, ...events, ONLINE_MS: 300_000, assertNoSecrets: () => ({ ok: true }), hubSend: () => {} };
  return ctx;
}

test("claimed project and unassigned hand-offs use hub intake, persist, dedupe after restart, and batch status", async () => {
  const dir = mkdtempSync(join(out, "relay-"));
  try {
    await mock(async ({ rows, calls, service, advance, now }) => {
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
      assert.ok(ctx.state.tasks.find(task => task.id === card).log[0].text.includes("https://capture.example/bundles/project.zip"));
      assert.ok(calls.every(call => call.auth === `Bearer relay:${key}`));
      assert.equal(calls.filter(call => call.url.includes("bundles/")).length, 0);
      const count = { tasks: ctx.state.tasks.length, intake: ctx.state.captureIntake.tickets.length, messages: ctx.state.messages.length };
      ctx = await context(dir);
      adapter = createCaptureRelayHub(ctx);
      for (const row of rows.values()) delete row.receipt;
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
      await delay(1100);
      advance(30_000);
      await relay.tick();
      relay.stop();
      assert.ok(rows.get("persist").receipt);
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
    assert.equal(calls.filter(call => call.url === "/relay/heartbeat").length, 4);
    assert.ok(calls.filter(call => call.url.endsWith("/status")).every(call => call.method === "PUT" && "message" in call.body));
    assert.equal(statusCadence(done(), now() + 8 * 86400_000), Infinity);
  });
});

test("a failed session backs off independently and does not block its siblings", async () => {
  await mock(async ({ rows, calls, service, now, advance, fail }) => {
    for (const id of ["bad", "good"]) rows.set(id, { receipt: { project: "demo", tickets: {} } });
    fail((req, res) => {
      if (req.url !== "/sessions/bad/status") return false;
      res.writeHead(503); res.end(key); return true;
    });
    const logs = [];
    const relay = createCaptureRelay({ service, now, log: line => logs.push(line), intake: async () => {},
      readStatuses: async due => new Map(due.map(row => [row.id, { tickets: [{ status: "doing" }] }])) });
    await relay.tick();
    assert.ok(rows.get("good").status);
    advance(30_000); await relay.tick();
    advance(30_000); await relay.tick();
    assert.equal(calls.filter(call => call.url === "/sessions/bad/status").length, 2);
    assert.equal(calls.filter(call => call.url === "/sessions/good/status").length, 2);
    assert.equal(logs.some(line => line.includes(key)), false);
    advance(30_000); fail(() => false); await relay.tick();
    relay.stop();
    assert.ok(rows.get("bad").status);
  });
});

test("no overlapping passes; a hung response body times out and heartbeat continues", async () => {
  await mock(async ({ service, calls, now, advance, fail }) => {
    fail((req, res) => {
      if (!req.url.includes("handoff=pending")) return false;
      res.writeHead(200, { "content-type": "application/json" }); res.write('{"sessions":'); return true;
    });
    const relay = createCaptureRelay({ service, now, timeoutMs: 50, log: () => {}, intake: async () => {}, readStatuses: async () => new Map() });
    const pass = relay.tick();
    assert.deepEqual(await relay.tick(), { skipped: true });
    await pass;
    advance(30_000); fail(() => false);
    await relay.tick();
    relay.stop();
    assert.equal(calls.filter(call => call.url === "/relay/heartbeat").length, 2);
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
  assert.equal(validateConfigValue("capture.serviceUrl", "https://capture.example/api"), "https://capture.example/api");
  assert.equal(validateConfigValue("capture.serviceUrl", ""), "");
  for (const url of ["file:///tmp/capture", "https://key@capture.example", "https://capture.example/?key=x"]) {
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
      const deadline = Date.now() + 10_000;
      while (!rows.get("startup").status && proc.exitCode === null && Date.now() < deadline) await delay(20);
      assert.equal(proc.exitCode, null, stderr);
      assert.equal(rows.get("startup").status?.tickets[0].status, "intake", stderr);
      assert.equal(stderr.includes(key), false);
      const saved = JSON.parse(readFileSync(join(dir, "bus.json"), "utf8"));
      assert.equal(saved.captureIntake.tickets[0].bundle, "https://capture.example/bundles/startup.zip");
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
