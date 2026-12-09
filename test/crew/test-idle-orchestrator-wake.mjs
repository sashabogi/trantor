import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:net";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createDuty } from "../../hub/duty.mjs";
import { sendMessage } from "../../hub/send-message.mjs";
import { isContractDelivery } from "../../lib/contract-delivery.mjs";
import { wakeHubApi, wakeOnce, wakePoller } from "../../bin/wake-nudge.mjs";

const assigner = "Workstation-A:trantor";
const seat = "codex-9:trantor";

function fixture() {
  let time = Date.now();
  const peers = { [seat]: { lastSeen: time, deliveredUpTo: 0 }, [assigner]: { lastSeen: time, deliveredUpTo: 0 } };
  const state = { seq: 38900, messages: [], peers, tasks: [], events: [], dutySession: "claude:trantor-duty" };
  const context = {
    state, now: () => time, markDirty() {}, pushToStreams() {},
    stripNulText: text => text, assertNoSecrets: () => ({ ok: true }),
    crossProjectGuard: () => ({ ok: true }),
    touch(session) { state.peers[session] ||= { lastSeen: time, deliveredUpTo: 0 }; },
    appendEvent(type, project, by, extra) {
      state.events.push({ id: state.events.length + 1, ts: time, type, project, by, ...extra });
    },
  };
  const duty = createDuty({ ...context, OVERSEER_TICK_MS: 3600000 });
  const send = (from, to, text, extra = {}) => {
    const result = sendMessage(context, null, { from, to, text, project: "trantor", ...extra });
    assert.equal(result.code, 200);
    return state.messages.find(message => message.id === result.payload.id);
  };
  return { state, duty, send, advance(ms) { time += ms; }, now: () => time };
}

test("overnight wake:false report plus receipt produces exactly one socket wake, again an hour later", async () => {
  mkdirSync(".agent-bus-out", { recursive: true });
  const bus = mkdtempSync(".agent-bus-out/idle-wake-");
  const socketPath = join(bus, "wake.sock");
  const pollStamp = join(bus, "poll");
  const received = [];
  const server = createServer(socket => {
    let data = "";
    socket.on("data", chunk => { data += chunk; });
    socket.on("end", () => {
      received.push(JSON.parse(data.trim().split("\n")[1]).message.content);
      writeFileSync(pollStamp, String(Date.now()));
      socket.end();
    });
  }).listen(socketPath);
  await once(server, "listening");
  const f = fixture();
  const cursor = { id: 0, ts: 0 };
  const attempted = new Set();
  const api = async path => {
    if (path.startsWith("/events")) {
      const since = Number(new URL(path, "http://hub").searchParams.get("since"));
      return { events: f.state.events.filter(event => event.by === "hub:duty" && event.id > since) };
    }
    return { deliveredUpTo: f.state.peers[assigner].deliveredUpTo };
  };
  try {
    for (const card of [14911, 14926]) {
      const contract = f.send(assigner, seat, `Contract #${card}: implement and report`);
      f.state.peers[seat].deliveredUpTo = contract.id;
      const report = f.send(seat, assigner, `#${card} testing: verified at e0ab8dc2. Ready for harvest + built drill.`, { wake: false });
      const receipt = f.send(seat, assigner, "✅ done on codex-9:trantor (exit 0, 873s)", { kind: "receipt", re: contract.id });
      f.duty.dutyTick();
      const options = { api, bus, cursor, attempted, now: f.now(), verifyMs: 500,
        resolver: () => ({ sid: "test-session", token: "test-token", socketPath, pollStamp }) };
      assert.equal((await wakeOnce(options)).nudged.length, 1);
      assert.equal(report.kind, "delivery");
      assert.equal(report.re, contract.id);
      assert.notEqual(report.wake, false);
      assert.equal(receipt.wake, false, "the runner receipt stays quiet after the waking report");
      assert.match(received.at(-1), new RegExp(`#${report.id}\\b`));
      assert.doesNotMatch(received.at(-1), new RegExp(`#${receipt.id}\\b`));
      assert.doesNotMatch(received.at(-1), /Ready for harvest/);
      f.duty.dutyTick();
      assert.equal((await wakeOnce(options)).nudged.length, 0);
      f.state.peers[assigner].deliveredUpTo = receipt.id;
      f.advance(3600000);
    }
    assert.equal(received.length, 2, "dedupe is per message, not per recipient");
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(bus, { recursive: true, force: true });
  }
});

test("a receipt wakes when it is the only answer, but acknowledgements and unrelated receipts do not", () => {
  const f = fixture();
  const contract = f.send(assigner, seat, "Contract #14926: fix the wake");
  const ack = f.send(seat, assigner, "ack, starting now", { wake: false, re: contract.id });
  const receipt = f.send(seat, assigner, "✅ done on codex-9:trantor", { kind: "receipt", re: contract.id });
  assert.equal(isContractDelivery(ack, f.state.messages), false);
  assert.equal(isContractDelivery(receipt, f.state.messages), true);
  const confirmation = f.send(assigner, seat, "thanks, received", { wake: false, re: receipt.id });
  const echo = f.send(seat, assigner, "receipt of acknowledgement", { kind: "receipt", re: confirmation.id });
  assert.equal(isContractDelivery(echo, f.state.messages), false);
  const unrelated = f.send(seat, assigner, "receipt context", { kind: "receipt", re: 123 });
  assert.equal(isContractDelivery(unrelated, f.state.messages), false);
  const next = f.send(assigner, seat, "Contract #14927: next assignment", { re: receipt.id });
  const nextReceipt = f.send(seat, assigner, "done", { kind: "receipt", re: next.id });
  assert.equal(isContractDelivery(nextReceipt, f.state.messages), true);
});

test("card failures, blocked reports and asks wake only the actual assigner", () => {
  for (const status of ["done", "testing", "failed", "blocked"]) {
    const f = fixture();
    f.send(assigner, seat, "Contract #14926: fix it");
    const progress = f.send(seat, assigner, "#14926 doing; tests in progress", { wake: false });
    assert.equal(progress.wake, false);
    const unrelated = f.send(seat, "other:trantor", `#14926 ${status}`, { wake: false });
    assert.equal(unrelated.wake, false);
    const report = f.send(seat, assigner, `#14926 ${status}`, { wake: false });
    assert.equal(isContractDelivery(report, f.state.messages), true);
  }
  const f = fixture();
  const contract = f.send(assigner, seat, "Contract #14926: fix it");
  const ask = f.send(seat, assigner, "Which base is required?", { kind: "ask", re: contract.id, wake: false });
  assert.equal(isContractDelivery(ask, f.state.messages), true);
});

test("a threaded answer without a card number wakes once; later done notices do not wake again", () => {
  const f = fixture();
  const contract = f.send(assigner, seat, "please investigate the missing wake");
  f.state.peers[seat].deliveredUpTo = contract.id;
  const answer = f.send(seat, assigner, "The hub suppressed the completion report; the fix is committed.", { re: contract.id });
  f.duty.dutyTick();
  assert.equal(f.state.events.filter(event => event.by === "hub:duty").length, 1);
  f.state.peers[assigner].deliveredUpTo = answer.id;
  for (let i = 0; i < 2; i++) {
    const receipt = f.send(seat, assigner, "✅ done on codex-9:trantor", { re: contract.id, kind: "receipt" });
    assert.equal(receipt.wake, false);
  }
  f.advance(180000);
  f.duty.dutyTick();
  assert.equal(f.state.events.filter(event => event.by === "hub:duty").length, 1);
});

test("working and delivered recipients keep the existing duty gates", () => {
  const f = fixture();
  const contract = f.send(assigner, seat, "Contract #14926: fix it");
  f.state.peers[seat].deliveredUpTo = contract.id;
  const report = f.send(seat, assigner, "#14926 testing", { wake: false });
  const peer = f.state.peers[assigner];
  Object.assign(peer, { phase: "working", phaseSince: f.now(), lastSeen: f.now() });
  f.duty.dutyTick();
  assert.equal(f.state.events.filter(event => event.by === "hub:duty").length, 0);
  peer.phase = "idle";
  peer.deliveredUpTo = report.id;
  f.duty.dutyTick();
  assert.equal(f.state.events.filter(event => event.by === "hub:duty").length, 0);
});

test("hub timeout identifies the read and a longer budget allows the same read to recover", async () => {
  const request = (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ ok: true, json: async () => ({ events: [] }) }), 40);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  await assert.rejects(wakeHubApi({ hub: "http://hub", request, timeoutMs: 10 })("/events?since=123"), /hub GET \/events\?since=123 failed \(budget 10ms\)/);
  assert.deepEqual(await wakeHubApi({ hub: "http://hub", request, timeoutMs: 100 })("/events?since=123"), { events: [] });
});

test("the default hub budget survives a response slower than the old three-second cutoff", async () => {
  const request = (_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve({ ok: true, json: async () => ({ events: [] }) }), 3100);
    signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
  });
  assert.deepEqual(await wakeHubApi({ hub: "http://hub", request })("/events?since=123"), { events: [] });
});

test("outages back off without overlapping or repeating logs, then recover and report a new episode", async () => {
  let time = 1000, calls = 0, fail = true;
  const logs = [];
  const poll = wakePoller({ now: () => time, log: line => logs.push(line), tick: async () => {
    calls++;
    if (fail) throw new Error("hub GET /events timed out");
  } });
  for (const wait of [5000, 10000, 20000, 40000, 60000, 60000]) {
    await poll();
    const before = calls;
    time += wait - 1;
    await poll();
    assert.equal(calls, before);
    time++;
  }
  assert.equal(calls, 6);
  assert.equal(logs.length, 1);
  fail = false;
  await poll();
  assert.match(logs[1], /recovered.*6 failed polls/);
  fail = true; time += 5000;
  await poll();
  assert.equal(logs.length, 3);
  let finish, started = 0;
  const pending = wakePoller({ tick: () => { started++; return new Promise(resolve => { finish = resolve; }); } });
  const first = pending();
  await pending();
  assert.equal(started, 1);
  finish();
  await first;
});
