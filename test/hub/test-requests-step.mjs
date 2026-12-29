#!/usr/bin/env node
// #17933: what already waited when the hub was updated gets its stored request at boot, once.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDuty } from "../../hub/duty.mjs";
import { migrateState } from "../../hub/migrations.mjs";
import { requestView } from "../../hub/people.mjs";
import { DISMISSED_TEXT } from "../../lib/inbox-question.mjs";
import { PgStore } from "../../lib/store-pg.mjs";
import { openQuestionRequest, openRequest, questionView, settleRequest, trimMessages } from "../../hub/requests.mjs";

const now = Date.now();
const ask = { id: 1, ts: now - 1000, from: "seat:demo", to: "owner", kind: "ask", project: "demo", text: "Choose #10?" };
const card = { id: 10, project: "demo", status: "blocked" };
const stateWith = over => ({ stateVersion: 5, messages: [], tasks: [], proposals: [], requests: [], requestSeq: 0, ...over });
const convert = state => migrateState(Object.assign(state, { stateVersion: 5 }));

test("questions asked under the old rules are judged by them once", () => {
  // `age` is how long ago the question was asked.
  const old = (message = ask, messages = [message], cards = [card], age = 1000) => {
    const state = stateWith({ messages: messages.map(m => ({ ...m, ts: m.ts - (age - 1000) })), tasks: structuredClone(cards) });
    convert(state);
    return state.requests.find(row => row.ref === message.id).state;
  };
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
  assert.equal(old(ask, [ask], [], 86_400_000 - 600_000), "open");
  assert.equal(old(ask, [ask], [], 86_400_000), "expired");
  assert.equal(old(ask, [ask], [card], 30 * 86_400_000), "open");
  assert.equal(old(ask, [ask], [{ ...card, project: "other" }], 86_400_000), "expired");
});

test("an open question converts once and then no card move ends it", () => {
  const state = stateWith({ messages: [ask], tasks: [{ ...card }] });
  assert.deepEqual(convert(state), [6, 7]);
  assert.deepEqual(migrateState(state), []);
  convert(state);
  assert.deepEqual([state.requests.length, state.requests[0].state, state.requests[0].card], [1, "open", 10]);
  Object.assign(state.tasks[0], { status: "done", history: [{ from: "blocked", to: "done", by: "x", ts: now + 1 }] });
  convert(state);
  assert.deepEqual(questionView(state, ask), { state: "open" });
});

test("an answered question keeps its answer, also when an older hub took it in between", () => {
  const reply = { id: 2, ts: now, from: "phone", to: ask.from, re: 1, kind: "delivery", project: "demo", text: "Yes" };
  const state = stateWith({ messages: [ask, reply], tasks: [card] });
  convert(state);
  assert.deepEqual([state.requests[0].state, state.requests[0].by, state.requests[0].outcome.text], ["answered", "phone", "Yes"]);
  const later = stateWith({ messages: [ask], tasks: [card] });
  convert(later);
  later.messages.push(reply);
  convert(later);
  assert.equal(later.requests[0].state, "answered");
});

test("a question its asker took back, a dismissal and an agent's reply are not answers", () => {
  const reply = { id: 2, ts: now, to: ask.from, re: 1, kind: "delivery", project: "demo", text: "Hold on" };
  const identities = { a: { name: "other:demo", kind: "agent" }, b: { name: "phone", kind: "human" } };
  const ended = rows => {
    const state = stateWith({ messages: [ask, ...rows], tasks: [card], identities });
    convert(state);
    return [state.requests[0].state, state.requests[0].by, state.requests[0].outcome.text];
  };
  assert.deepEqual(ended([{ ...reply, from: ask.from }]), ["withdrawn", ask.from, "Hold on"]);
  assert.deepEqual(ended([{ ...reply, from: "phone", wake: false, text: DISMISSED_TEXT }]), ["dismissed", "phone", DISMISSED_TEXT]);
  assert.deepEqual(ended([{ ...reply, from: "other:demo" }]), ["withdrawn", "", "other:demo replied"]);
  assert.deepEqual(ended([{ ...reply, from: "other:demo" }, { ...reply, id: 3, from: "phone", text: "No" }]), ["answered", "phone", "No"]);
  const known = stateWith({ messages: [ask], tasks: [card], identities });
  convert(known);
  known.messages.push({ ...reply, from: "other:demo" });
  convert(known);
  assert.equal(known.requests[0].state, "open", "an agent's reply under an older hub does not end a stored question");
});

test("a person request keeps its question after the message left the bus", () => {
  const task = { id: 11, kind: "request", project: "demo", status: "todo", requestCard: 10, to: { id: "sam", name: "Sam" },
    captureThread: [{ id: 7, from: "agent", by: "seat:demo", kind: "question", text: "Which?", at: new Date(now).toISOString() }] };
  const state = stateWith({ tasks: [card, task] });
  convert(state);
  const { type, ref, to, card: about, input, state: is } = state.requests[0];
  assert.deepEqual({ type, ref, to, about, input, is }, { type: "question", ref: 7, to: "person:sam", about: 10, input: { text: "Which?", request: 11 }, is: "open" });
  // The old rules count for request cards too: 54368, 54394 and 54377 came back when they did not.
  for (const change of [{ status: "done" }, { history: [{ from: "blocked", to: "doing", by: "orch:demo", ts: now + 1 }] }]) {
    const settled = stateWith({ tasks: [{ ...card, ...change }, structuredClone(task)] });
    convert(settled);
    assert.equal(settled.requests[0].state, "withdrawn");
  }
  const onBus = { ...ask, id: 7, to: "person:sam", text: "❓ ask on #10: Which?" };
  const withMessage = stateWith({ messages: [onBus], tasks: [{ ...card, status: "done" }, structuredClone(task)] });
  convert(withMessage);
  assert.deepEqual(withMessage.requests.map(row => [row.state, row.input.request]), [["withdrawn", 11]]);
});

test("a request card ends with its last question, so Capture stops listing it", () => {
  const question = (id, text) => ({ id, from: "agent", by: "seat:demo", kind: "question", text, at: new Date(now).toISOString() });
  const request = (...thread) => ({ id: 11, kind: "request", project: "demo", status: "todo", requestCard: 10, open_question: 7,
    to: { id: "sam", name: "Sam" }, captureThread: thread });
  const state = stateWith({ seq: 7, tasks: [{ ...card, status: "done" }, request(question(6, "And?"), question(7, "Which?"))] });
  convert(state);
  const view = () => { const { status, open_question } = requestView(state.tasks[1], state.messages); return [status, open_question]; };
  assert.deepEqual(view(), ["done", null]);
  assert.deepEqual([state.seq, state.tasks[1].captureThread.length], [9, 4]);
  convert(state);
  assert.deepEqual([...view(), state.tasks[1].captureThread.length], ["done", null, 4]);
  const waiting = stateWith({ seq: 7, tasks: [card, request(question(7, "Which?"))] });
  convert(waiting);
  assert.deepEqual([waiting.tasks[1].status, waiting.requests[0].state, waiting.seq], ["todo", "open", 7]);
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
  convert(state);
  assert.deepEqual(state.requests.map(r => [r.type, r.ref, r.state]), [["try", "old", "answered"], ["try", "new", "open"],
    ["proposal", 1, "open"], ["approval", 2, "open"], ["hold", 9, "open"]]);
  delete state.tasks[0].tryIt;
  state.proposals[0].status = "denied";
  Object.assign(state.tasks[1], { needsApproval: undefined, approvedBy: "phone", approvedAt: 9 });
  state.overseerState.holds = [];
  convert(state);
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

test("the bus forgets old messages but keeps a question somebody still has to answer", () => {
  const state = stateWith({ messages: Array.from({ length: 5001 }, (_, i) => ({ ...ask, id: i + 1 })) });
  openQuestionRequest(state, state.messages[4]);
  settleRequest(openQuestionRequest(state, state.messages[5]), { state: "answered", by: "phone", at: 1 });
  trimMessages(state);
  assert.deepEqual([state.messages.length, state.messages[0].id, state.messages[1].id], [4002, 5, 1001]);
});

test("the hub's own messages push no open question off the bus", () => {
  const state = stateWith({ seq: 5000, peers: {}, projectMeta: {}, events: [], messages: Array.from({ length: 5000 }, (_, i) => ({ ...ask, id: i + 1 })) });
  openQuestionRequest(state, state.messages[4]);
  const duty = createDuty({ state, now: () => now, appendEvent() {}, markDirty() {}, pushToStreams() {}, OVERSEER_TICK_MS: 2 ** 30 });
  duty.hubSend("seat:demo", "hello", "demo");
  assert.deepEqual([state.messages.length, state.messages[0].id, state.messages.at(-1).id], [4002, 5, 5001]);
});
