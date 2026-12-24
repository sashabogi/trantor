import assert from "node:assert/strict";
import { inboxQuestionState } from "../../lib/inbox-question.mjs";

const now = 1_800_000_000_000;
const ask = { id: 1, ts: now - 1000, from: "seat:demo", to: "owner", kind: "ask", project: "demo", text: "Choose?", refs: [10] };
const state = (message = ask, messages = [message]) => inboxQuestionState(message, messages).state;
const reply = { id: 2, from: "owner", to: ask.from, re: 1, kind: "delivery" };
assert.equal(state(), "open");
assert.equal(state({ ...ask, kind: "status" }), "excluded");
// #17933: only an answer or the hub's stored decision ends a question. A newer one, a card or its age does not.
assert.equal(state(ask, [ask, { ...ask, id: 2 }]), "open");
assert.equal(state(ask, [ask, { ...ask, id: 2, kind: "status" }]), "open");
assert.equal(state({ ...ask, ts: now - 90 * 86400000 }), "open");
assert.equal(state(ask, [ask, reply]), "resolved");
for (const kind of ["receipt", "status", "ask"]) assert.equal(state(ask, [ask, { ...reply, kind }]), "open");
assert.equal(state(ask, [ask, { ...reply, to: "other:demo" }]), "open");
assert.equal(state({ ...ask, inboxQuestion: { state: "open" } }), "open");
assert.equal(state({ ...ask, inboxQuestion: { state: "open" } }, [ask, reply]), "resolved", "a reply can arrive before the hub's decision");
assert.deepEqual(inboxQuestionState({ ...ask, inboxQuestion: { state: "stale", reason: "Expired" } }, []), { state: "stale", reason: "Expired" });
console.log("Inbox question lifecycle: 13 passed");
