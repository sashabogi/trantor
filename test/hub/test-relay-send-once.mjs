#!/usr/bin/env node
// relay_send is called by a model, which may call it again after an error.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createSender } from "../../lib/send-once.mjs";
import { drillEnv, reapOnExit } from "../drill-env.mjs";
import { ended } from "../lib/waits.mjs";

const failure = (status, body) => Object.assign(new Error(`hub ${status}`), { status, body });
const message = { to: "b:demo", text: "Contract: build" };

test("a repeat after an unclear end keeps its id, a new message gets a new one", async () => {
  const ids = [];
  const answers = [failure(0), failure(503, { saved: false, id: 5 }), { id: 5 }, { id: 6 }, failure(403), { id: 7 }];
  let at = 0;
  const send = createSender({ now: () => at, knowsIds: async () => true, post: async p => {
    ids.push(p.requestId);
    const answer = answers.shift();
    if (answer instanceof Error) throw answer;
    return answer;
  } });
  await assert.rejects(send(message), /You may repeat this call with exactly the same text/);
  assert.deepEqual(await send(message), { id: 5, unsaved: true });
  assert.deepEqual(await send(message), { id: 5 });
  assert.deepEqual(new Set(ids).size, 1);
  await send(message);
  assert.equal(new Set(ids).size, 2, "the same words after a clear answer are a new message");
  await assert.rejects(send(message), /^Error: hub 403$/);
  await send(message);
  assert.equal(new Set(ids).size, 4);
  answers.push(failure(0), { id: 8 });
  await assert.rejects(send(message));
  at += 11 * 60_000;
  await send(message);
  assert.equal(new Set(ids).size, 6, "forgotten after ten minutes");
});

test("a hub that keeps no ids: the caller is told not to repeat", async () => {
  const send = createSender({ knowsIds: async () => false, post: async () => { throw failure(0); } });
  await assert.rejects(send(message), /Do not send it again before you have checked/);
});

test("the tool says that an unsaved message counts as sent", async t => {
  const home = mkdtempSync(join(tmpdir(), "relay-once-"));
  const sends = [];
  const hub = http.createServer((req, res) => {
    let raw = "";
    req.on("data", chunk => { raw += chunk; });
    req.on("end", () => {
      const isSend = req.url === "/send";
      if (isSend) sends.push(JSON.parse(raw));
      res.writeHead(isSend ? 503 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(isSend ? { id: 41, saved: false, error: "not saved yet" } : { ok: true, sendIds: true, messages: [], peers: [], tasks: [] }));
    });
  });
  await new Promise(resolve => hub.listen(0, "127.0.0.1", resolve));
  const mcp = reapOnExit(spawn(process.execPath, [fileURLToPath(new URL("../../mcp.mjs", import.meta.url))], { cwd: home, stdio: ["pipe", "pipe", "ignore"],
    env: { ...drillEnv({ HOME: home }), RELAY_URL: `http://127.0.0.1:${hub.address().port}`, RELAY_SESSION: "a:demo", RELAY_PROJECT: "demo", TRANTOR_SEAT: "demo" } }));
  t.after(async () => {
    mcp.kill("SIGKILL");
    await ended(mcp);
    hub.closeAllConnections();
    await new Promise(resolve => hub.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });
  const waiting = new Map();
  createInterface({ input: mcp.stdout }).on("line", line => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
  let id = 0;
  const rpc = (method, params) => new Promise(resolve => {
    waiting.set(++id, resolve);
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "drill", version: "0" } });
  for (let i = 0; i < 2; i++) {
    const { result } = await rpc("tools/call", { name: "relay_send", arguments: message });
    assert.ok(!result.isError);
    assert.match(result.content[0].text, /sent #41 to b:demo.*This counts as sent: do NOT send it again/);
    assert.equal(result.structuredContent.id, 41);
  }
  assert.equal(sends.length, 2);
  assert.equal(sends[0].requestId, sends[1].requestId);
});
