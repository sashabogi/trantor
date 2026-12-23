#!/usr/bin/env node
// #17933: what already waited when the hub was updated gets its stored request at boot, once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { convertRequests, oldQuestionState } from "../../hub/requests-convert.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { openRequest, questionView, settleRequest } from "../../hub/requests.mjs";

const now = 1_800_000_000_000;
const ask = { id: 1, ts: now - 1000, from: "seat:demo", to: "owner", kind: "ask", project: "demo", text: "Choose #10?" };
const card = { id: 10, project: "demo", status: "blocked" };
const stateWith = over => ({ messages: [], tasks: [], proposals: [], requests: [], requestSeq: 0, ...over });

test("questions asked under the old rules are judged by them once", () => {
  const old = (message = ask, messages = [message], cards = [card], at = now) => oldQuestionState(message, messages, cards, at).state;
  const move = (from, to, by, ts) => ({ from, to, by, ts });
  const blockedByAsk = move("doing", "blocked", ask.from, ask.ts);
  const on = (status, ...history) => [{ ...card, status, history }];
  assert.equal(old(), "open");
  assert.equal(old(ask, [ask], [{ ...card, status: "done" }]), "withdrawn");
  assert.equal(old(ask, [ask], on("blocked", move("blocked", "doing", undefined, now))), "withdrawn");
  assert.equal(old(ask, [ask], on("blocked", move("doing", "blocked", undefined, ask.ts))), "open");
  assert.equal(old(ask, [ask], on("blocked", move("doing", "blocked", ask.from, ask.ts + 1))), "open");
  assert.equal(old(ask, [ask], on("doing", blockedByAsk, move("blocked", "doing", ask.from, now))), "open");
  assert.equal(old(ask, [ask], on("doing", blockedByAsk, move("blocked", "stale", "reaper", now), move("stale", "doing", "reaper", now + 1))), "open");
  assert.equal(old(ask, [ask], on("doing", blockedByAsk, move("blocked", "doing", "sasha@mac", now))), "withdrawn");
  assert.equal(old(ask, [ask], on("done", move("doing", "done", ask.from, now))), "withdrawn");
  assert.equal(old(ask, [ask, { ...ask, id: 2, text: "Choose #20?" }]), "open");
  assert.equal(old(ask, [ask, { ...ask, id: 2 }]), "withdrawn");
  assert.equal(old(ask, [ask], [], ask.ts + 86400000 - 1), "open");
  assert.equal(old(ask, [ask], [], ask.ts + 86400000), "expired");
  assert.equal(old(ask, [ask], [card], ask.ts + 30 * 86400000), "open");
  assert.equal(old(ask, [ask], [{ ...card, project: "other" }], ask.ts + 86400000), "expired");
});

test("an open question converts once and then no card move ends it", () => {
  const state = stateWith({ messages: [ask], tasks: [{ ...card }] });
  assert.equal(convertRequests(state, now), true);
  assert.equal(convertRequests(state, now), false);
  assert.deepEqual([state.requests.length, state.requests[0].state, state.requests[0].card], [1, "open", 10]);
  Object.assign(state.tasks[0], { status: "done", history: [{ from: "blocked", to: "done", by: "x", ts: now + 1 }] });
  assert.equal(convertRequests(state, now + 90 * 86400000), false);
  assert.deepEqual(questionView(state, ask), { state: "open" });
});

test("an answered question keeps its answer, also when an older hub took it in between", () => {
  const reply = { id: 2, ts: now, from: "phone", to: ask.from, re: 1, kind: "delivery", project: "demo", text: "Yes" };
  const state = stateWith({ messages: [ask, reply], tasks: [card] });
  convertRequests(state, now);
  assert.deepEqual([state.requests[0].state, state.requests[0].by, state.requests[0].outcome.text], ["answered", "phone", "Yes"]);
  const later = stateWith({ messages: [ask], tasks: [card] });
  convertRequests(later, now);
  later.messages.push(reply);
  assert.equal(convertRequests(later, now), true);
  assert.equal(later.requests[0].state, "answered");
});

test("a person request keeps its question after the message left the bus", () => {
  const task = { id: 11, kind: "request", project: "demo", status: "todo", requestCard: 10, to: { id: "sam", name: "Sam" },
    captureThread: [{ id: 7, from: "agent", by: "seat:demo", kind: "question", text: "Which?", at: new Date(now).toISOString() }] };
  const state = stateWith({ tasks: [{ ...card, status: "done" }, task] });
  convertRequests(state, now);
  const { type, ref, to, card: about, input, state: is } = state.requests[0];
  assert.deepEqual({ type, ref, to, about, input, is }, { type: "question", ref: 7, to: "person:sam", about: 10, input: { text: "Which?", request: 11 }, is: "open" });
});

test("tries, proposals, tickets and holds convert from their own records", () => {
  const state = stateWith({
    tasks: [{ id: 1, project: "demo", status: "testing", tryIt: { what: "a", lookFor: "b", id: "new", by: "orch", at: 5 },
      tryAnswer: { id: "old", ok: false, text: "no", by: "phone", at: 4, told: "orch", message: 3 } },
    { id: 2, project: "demo", status: "todo", needsApproval: true, title: "Ticket", by: "sam", ts: 6 }],
    proposals: [{ id: 1, status: "pending", project: "demo", session: "seat:demo", scope: "s", condition: "c", exclusions: "e", key: "", ts: 7 },
      { id: 2, status: "approved", project: "demo", session: "seat:demo" }],
    overseerState: { holds: [["k", { id: 9, project: "demo", session: "seat:demo", other: "b", file: "f", status: "pending", ts: 8 }]] },
  });
  convertRequests(state, now);
  assert.deepEqual(state.requests.map(r => [r.type, r.ref, r.state]), [["try", "old", "answered"], ["try", "new", "open"],
    ["proposal", 1, "open"], ["approval", 2, "open"], ["hold", 9, "open"]]);
  delete state.tasks[0].tryIt;
  state.proposals[0].status = "denied";
  Object.assign(state.tasks[1], { needsApproval: undefined, approvedBy: "phone", approvedAt: 9 });
  state.overseerState.holds = [];
  convertRequests(state, now);
  assert.deepEqual(state.requests.map(r => r.state), ["answered", "withdrawn", "declined", "answered", "expired"]);
});

test("Postgres keeps the requests and their last id", async () => {
  const kv = new Map();
  const query = async (sql, values = []) => {
    if (/INSERT INTO kv/i.test(sql)) kv.set(values[1], values[2]);
    if (/SELECT key, value FROM kv/i.test(sql)) return { rows: [...kv].map(([key, value]) => ({ key, value: JSON.parse(value) })) };
    return { rows: [], rowCount: 1 };
  };
  const client = { query, release() {}, on: () => client, once: () => client };
  const store = new PgStore({ pool: { query, connect: async () => client } });
  const state = stateWith({ peers: {}, events: [], identities: {} });
  openRequest(state, { type: "try", ref: "a", project: "demo", asker: "o", to: "owner", at: 1 });
  await store.saveDelta("local", stateWith({ peers: {}, events: [], identities: {} }), state, { src: "test" });
  const loaded = await store.loadSnapshot("local");
  assert.deepEqual([loaded.requests, loaded.requestSeq], [state.requests, 1]);
});

test("old settled requests make room, open ones and questions the bus still carries stay", () => {
  const state = stateWith({ messages: [{ id: 0 }] });
  const open = (type, ref) => openRequest(state, { type, ref, project: "demo", asker: "a", to: "owner", at: 1 });
  const waiting = open("try", "waiting");
  for (let ref = 0; ref < 1100; ref++) settleRequest(open("question", ref), { state: "answered", by: "b", at: 2 });
  assert.ok(state.requests.length <= 1001);
  assert.ok(state.requests.includes(waiting));
  assert.ok(state.requests.some(r => r.ref === 0) && !state.requests.some(r => r.ref === 1));
});
