import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { captureStatuses, cardRow } from "../../lib/capture/status.mjs";
import { drillEnv } from "../drill-env.mjs";

const root = new URL("../../", import.meta.url).pathname;
async function fixture(run) {
  const dir = mkdtempSync(join(root, ".agent-bus-out/status-"));
  const paths = Array.from({ length: 20 }, (_, i) => {
    const path = join(dir, `session-${i}`);
    mkdirSync(path);
    writeFileSync(join(path, "handoff.json"), JSON.stringify({ project: "demo", tickets: { [`ticket-${i}`]: { card: i + 1 } }, message: { id: 100 + i } }));
    return path;
  });
  const reads = [];
  const timers = [];
  const server = createServer((req, res) => {
    reads.push(req.url);
    run.respond(req, res, timers);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const cli = async (bundles, preload) => {
    const started = performance.now();
    const proc = spawn(process.execPath, [...(preload ? ["--import", preload] : []), join(root, "bin/capture-handoff.mjs"), "--status", ...bundles, "--json"], {
      cwd: root, env: drillEnv({ HOME: dir, RELAY_URL: `http://127.0.0.1:${server.address().port}`, RELAY_SESSION: "test:demo", TRANTOR_NO_KEYCHAIN: "1" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    proc.stdout.on("data", chunk => { out += chunk; });
    proc.stderr.on("data", chunk => { err += chunk; });
    const kill = setTimeout(() => proc.kill("SIGKILL"), 27000);
    try {
      const [code] = await once(proc, "close");
      const elapsed = performance.now() - started;
      console.log(`status ${bundles.length} session(s): ${elapsed.toFixed(1)} ms`);
      assert.ok(out.trim(), err);
      return { code, output: JSON.parse(out), elapsed };
    } finally { clearTimeout(kill); }
  };
  try { await run.check({ dir, paths, reads, cli }); }
  finally {
    timers.forEach(clearTimeout);
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
}

test("20 sessions share one status read and retain independent message marks", async () => {
  await fixture({
    respond(req, res) {
      const url = new URL(req.url, "http://hub");
      const ids = url.searchParams.get("cards").split(",").map(Number);
      const mark = id => ({ id, read: id % 2 === 0 });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ cards: ids.map(id => ({ id, status: "todo" })),
        ...(url.searchParams.has("messages") ? { messages: url.searchParams.get("messages").split(",").map(Number).map(mark) }
          : { message: mark(Number(url.searchParams.get("message"))) }) }));
    },
    async check({ paths, reads, cli }) {
      const batch = await cli(paths);
      assert.equal(batch.code, 0, JSON.stringify(batch.output));
      assert.equal(reads.length, 1);
      assert.equal(batch.output.sessions.length, 20);
      for (let i = 0; i < paths.length; i++) {
        const row = batch.output.sessions[i];
        assert.equal(row.session, paths[i]);
        assert.equal(row.tickets[0].card, i + 1);
        assert.equal(row.tickets[0].seen, i % 2 === 0);
      }
      const single = await cli([paths[0]]);
      assert.equal(single.code, 0);
      assert.equal(single.output.sessions, undefined);
      const { session, ...expected } = batch.output.sessions[0];
      assert.deepEqual(single.output, expected);
    },
  });
});

test("20 second deadline covers successive reads, not just each fetch", async () => {
  await fixture({
    respond(req, res, timers) {
      // Each answer is late on purpose: the deadline across reads is what is under test.
      timers.push(setTimeout(() => {
        res.setHeader("content-type", "application/json");
        if (req.url.startsWith("/capture/status")) { res.statusCode = 404; res.end("{}"); }
        else res.end(JSON.stringify({ tasks: [] }));
      }, 12000));
    },
    async check({ paths, cli }) {
      const result = await cli([paths[0]]);
      assert.equal(result.code, 1);
      assert.match(result.output.errors[0], /timed out after 20 seconds/i);
      assert.ok(result.elapsed >= 19000 && result.elapsed < 22000, String(result.elapsed));
    },
  });
});

test("deadline remains live while the status worker is synchronously blocked", async () => {
  await fixture({
    respond(_req, res) { res.end("{}"); },
    async check({ dir, paths, cli }) {
      const preload = join(dir, "block-worker.mjs");
      writeFileSync(preload, 'import { isMainThread } from "node:worker_threads"; if (!isMainThread) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);');
      const result = await cli([paths[0]], preload);
      assert.equal(result.code, 1);
      assert.match(result.output.errors[0], /timed out after 20 seconds/i);
      assert.ok(result.elapsed < 22000, String(result.elapsed));
    },
  });
});

test("old hubs share one board read and resolve each delivery mark", async () => {
  await fixture({
    respond(_req, res) { res.end("{}"); },
    async check({ paths }) {
      const reads = [];
      const result = await captureStatuses({ bundles: paths, request: async path => {
        reads.push(path);
        if (path.startsWith("/capture/status")) return { status: 404, body: {} };
        if (path.startsWith("/tasks")) return { status: 200, body: { tasks: paths.map((_, i) => ({ id: i + 1, status: "todo" })) } };
        if (path.startsWith("/peers")) return { status: 200, body: { peers: [{ project: "demo", kind: "orch", session: "orch:demo" }] } };
        return { status: 200, body: { deliveredUpTo: 109 } };
      } });
      assert.equal(reads.filter(path => path.startsWith("/tasks")).length, 1);
      assert.deepEqual(result.sessions.map(row => row.tickets[0].seen), paths.map((_, i) => i < 10));
    },
  });
});

test("intake tickets filed into the same project share the batch card read", async () => {
  await fixture({
    respond(_req, res) { res.end("{}"); },
    async check({ paths }) {
      writeFileSync(join(paths[0], "handoff.json"), JSON.stringify({ project: null, tickets: { "ticket-0": { intake: 1, state: "done" } } }));
      const reads = [];
      const result = await captureStatuses({ bundles: paths, request: async path => {
        reads.push(path);
        if (path.startsWith("/intake")) return { status: 200, body: { tickets: [{ id: "ticket-0", intake_id: 1, state: "filed", project: "demo", card: 1 }] } };
        return { status: 200, body: { cards: paths.map((_, i) => ({ id: i + 1, status: "doing" })), messages: paths.slice(1).map((_, i) => ({ id: 101 + i, read: false })) } };
      } });
      assert.equal(reads.length, 2);
      assert.equal(result.sessions[0].tickets[0].card, 1);
      assert.ok(result.sessions.every(row => row.tickets[0].status === "doing"));
    },
  });
});

test("single and batch status separate hub marks while preserving the original preview", async () => {
  const hollow = { kind: "hollow", text: "no verified-at sha in the note" };
  const blast = { kind: "blast", text: "unavailable" };
  const plain = "Ready — checked twice";
  const flagged = `HOLLOW: ${hollow.text} — ${plain}`;
  const cases = [
    [flagged, [hollow]],
    [plain + "\nblast: unavailable", [blast]],
    [flagged + "\nblast: unavailable", [hollow, blast]],
    [plain, []],
  ];
  await fixture({
    respond(req, res) {
      res.setHeader("content-type", "application/json");
      const cards = cases.map(([text], i) => cardRow({ id: i + 1, status: "testing", log: [{ text }] }));
      res.end(JSON.stringify({ cards, messages: cards.map(({ id }) => ({ id: 100 + id, read: false })), message: null }));
    },
    async check({ paths, cli }) {
      const batch = await cli(paths.slice(0, cases.length));
      for (const [i, [text, marks]] of cases.entries()) {
        const ticket = batch.output.sessions[i].tickets[0];
        assert.equal(ticket.note, text.split("\n")[0]);
        assert.equal(ticket.note_plain, plain);
        assert.deepEqual(ticket.marks, marks);
      }
      const single = await cli([paths[2]]);
      assert.deepEqual(single.output.tickets, batch.output.sessions[2].tickets);
    },
  });
});
