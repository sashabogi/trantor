import assert from "node:assert/strict";
import { inboxQuestionState } from "../../lib/inbox-question.mjs";

const now = 1_800_000_000_000;
const ask = { id: 1, ts: now - 1000, from: "seat:demo", to: "owner", kind: "ask", project: "demo", text: "Choose?", refs: [10] };
const card = { id: 10, project: "demo", status: "blocked" };
const state = (message = ask, messages = [message], cards = [card], at = now) => inboxQuestionState(message, messages, cards, at).state;
assert.equal(state(), "open");
assert.equal(state(ask, [ask], [{ ...card, status: "done" }]), "resolved");
assert.equal(state(ask, [ask], [{ ...card, history: [{ from: "blocked", to: "doing", ts: now }] }]), "resolved");
assert.equal(state(ask, [ask], [{ ...card, history: [{ from: "doing", to: "blocked", ts: ask.ts }] }]), "open");
assert.equal(state(ask, [ask], [{ ...card, history: [{ from: "doing", to: "blocked", ts: ask.ts + 1, by: ask.from }] }]), "open");
// #17838: the asker carrying on with the card, or the reaper parking and reviving it, answers nothing.
const move = (from, to, by, ts) => ({ from, to, by, ts });
const blockedByAsk = move("doing", "blocked", ask.from, ask.ts);
assert.equal(state(ask, [ask], [{ ...card, status: "doing", history: [blockedByAsk, move("blocked", "doing", ask.from, now)] }]), "open");
assert.equal(state(ask, [ask], [{ ...card, status: "doing", history: [blockedByAsk, move("blocked", "stale", "reaper", now),
  move("stale", "doing", "reaper", now + 1)] }]), "open");
assert.equal(state(ask, [ask], [{ ...card, status: "doing", history: [blockedByAsk, move("blocked", "doing", "sasha@mac", now)] }]), "resolved");
assert.equal(state(ask, [ask], [{ ...card, status: "done", history: [move("doing", "done", ask.from, now)] }]), "resolved");
assert.equal(state(ask, [ask, { ...ask, id: 2, kind: "status" }]), "open");
assert.equal(state(ask, [ask, { ...ask, id: 2, refs: [20] }]), "open");
assert.equal(state(ask, [ask, { ...ask, id: 2 }]), "resolved");
assert.equal(state(ask, [ask, { id: 2, from: "owner", to: ask.from, re: 1, kind: "delivery" }]), "resolved");
assert.equal(state(ask, [ask], [], ask.ts + 86400000 - 1), "open");
assert.equal(state(ask, [ask], [], ask.ts + 86400000), "stale");
assert.equal(state(ask, [ask], [card], ask.ts + 30 * 86400000), "open");
assert.equal(state(ask, [ask], [{ ...card, project: "other" }], ask.ts + 86400000), "stale");
console.log("Inbox question lifecycle: 17 passed");
