import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { askBroker } from "../../lib/enroll-broker/client.mjs";
import { createBroker } from "../../lib/enroll-broker/server.mjs";
import { shortSocketDir } from "../lib/socket-dir.mjs";
import { eventually } from "../lib/waits.mjs";

// These never get as far as the hub, so there is none.
async function service(t, overrides = {}) {
  const dir = shortSocketDir("enroll-");
  chmodSync(dir, 0o750);
  mkdirSync(join(dir, "state"));
  const settings = { owner: "sam", hubs: { demo: "http://127.0.0.1:9" }, seats: [], socket: join(dir, "enroll.sock"), state: join(dir, "state"), keys: dir, ...overrides };
  const broker = createBroker(settings, { log() {} });
  t.after(async () => { await broker.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, settings, broker };
}

/// Sends raw bytes and resolves with everything that came back once the service hung up.
function raw(socket, chunks, { end = false } = {}) {
  return new Promise(resolve => {
    let text = "";
    const client = connect(socket, () => { for (const chunk of chunks) client.write(chunk); if (end) client.end(); });
    client.setEncoding("utf8").on("data", part => { text += part; }).on("error", () => {}).on("close", () => resolve(text));
  });
}

test("only the owner and the group can reach the socket", async t => {
  const { settings, broker } = await service(t);
  await broker.listen();
  assert.equal(statSync(settings.socket).mode & 0o777, 0o660);
});

test("it does not listen where every account could reach it", async t => {
  const { dir, broker } = await service(t);
  chmodSync(dir, 0o755);
  await assert.rejects(broker.listen(), /other accounts/);
});

test("a socket left behind is replaced, a file or a running service is not", async t => {
  const { settings, broker } = await service(t);
  writeFileSync(settings.socket, "mine");
  await assert.rejects(broker.listen(), /not a socket/);
  rmSync(settings.socket);
  await broker.listen();
  const second = createBroker(settings, { log() {} });
  await assert.rejects(second.listen(), /already/);
  assert.equal((await askBroker(settings.socket, { status: true })).ok, true);
});

test("garbage gets a short refusal and does no harm", async t => {
  const { settings, broker } = await service(t);
  await broker.listen();
  for (const text of ["\n", "hello\n", "null\n", "[]\n", "42\n", "{\n", "{}\n", "\u0000\u0001\n", '{"name":{"a":1}}\n', '{"__proto__":{"status":true}}\n']) {
    assert.equal(JSON.parse(await raw(settings.socket, [text])).code, "bad-request", JSON.stringify(text));
  }
  assert.equal(JSON.parse(await raw(settings.socket, ["{"], { end: true })).code, "bad-request", "cut off");
  assert.equal(await raw(settings.socket, [], { end: true }), "", "nothing at all");
  assert.equal((await askBroker(settings.socket, { status: true })).ok, true);
});

test("a huge request is cut off", async t => {
  const { settings, broker } = await service(t);
  await broker.listen();
  const text = await raw(settings.socket, Array(64).fill("x".repeat(64 * 1024)));
  if (text) assert.equal(JSON.parse(text).code, "too-large");
  assert.equal((await askBroker(settings.socket, { status: true })).ok, true);
});

test("an endless request ends at the deadline, however it trickles in", async t => {
  const { settings, broker } = await service(t, { requestMs: 200 });
  await broker.listen();
  const started = Date.now();
  await new Promise(resolve => {
    const client = connect(settings.socket);
    const drip = setInterval(() => client.write(" "), 20);
    client.on("error", () => {}).on("close", () => { clearInterval(drip); resolve(); }).resume();
  });
  assert.ok(Date.now() - started < 3000);
});

test("one request per connection", async t => {
  const { settings, broker } = await service(t);
  await broker.listen();
  const text = await raw(settings.socket, ['{"status":true}\n{"status":true}\n{"status":true}\n']);
  assert.equal(text.trim().split("\n").length, 1);
});

test("many open connections are turned away and the service recovers", async t => {
  const { settings, broker } = await service(t, { requestMs: 300 });
  await broker.listen();
  const idle = Array.from({ length: 200 }, () => connect(settings.socket).on("error", () => {}).resume());
  await sleep(50);
  assert.ok(await broker.connections() <= 32);
  await eventually(async () => (await askBroker(settings.socket, { status: true }, 500).catch(() => ({}))).ok, "the service to answer again");
  for (const client of idle) client.destroy();
});

test("a service that says nothing does not hold a seat up", async t => {
  const { settings } = await service(t);
  const { createServer } = await import("node:net");
  const silent = createServer(client => { client.on("error", () => {}); });
  await new Promise(resolve => silent.listen(settings.socket, resolve));
  t.after(() => silent.close());
  await assert.rejects(askBroker(settings.socket, { status: true }, 100), /did not answer/);
});
