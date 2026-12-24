// A person's answer wakes the session that asked, it does not wait two minutes like other mail.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createDuty } from "../../hub/duty.mjs";
import { eventually } from "../lib/waits.mjs";

function fixture(messages, orch = {}) {
  let time = Date.now();
  const state = { dutySession: "duty:project", seq: 100, projectMeta: {}, events: [],
    peers: { "mac:project": { lastSeen: time, deliveredUpTo: 0, ...orch }, "duty:project": { lastSeen: time, deliveredUpTo: 100 } },
    messages: messages.map(m => ({ ts: time, project: "project", ...m })) };
  const duty = createDuty({ state, now: () => time, appendEvent() {}, markDirty() {}, pushToStreams() {}, OVERSEER_TICK_MS: 2 ** 30 });
  const alerts = () => state.messages.filter(m => m.from === "hub:duty").map(m => m.text);
  return { state, duty, alerts, tick(seconds) {
    time += seconds * 1000;
    for (const peer of Object.values(state.peers)) peer.lastSeen = time;
    duty.dutyTick();
    return alerts();
  } };
}
const ask = (to, extra = {}) => ({ id: 1, from: "mac:project", to, kind: "ask", text: "Shall I?", ...extra });
const answer = { id: 2, from: "sam", to: "mac:project", re: 1, text: "Yes" };

for (const to of ["person:42", "owner"]) {
  test(`an answer to a question to ${to} wakes the asker on the next check, once`, () => {
    const f = fixture([ask(to), answer]);
    assert.equal(f.tick(1).length, 1);
    assert.match(f.alerts()[0], /#2 sam -> mac:project/);
    assert.equal(f.tick(30).length, 1);
  });
}

test("the answer itself starts that check", async () => {
  const f = fixture([ask("person:42"), answer]);
  f.duty.wakeForAnswer(f.state.messages[1]);
  await eventually(() => f.alerts().length === 1, "the wake for the answer");
});

test("a session in the middle of a turn, or one that has read the answer, is left alone", () => {
  assert.deepEqual(fixture([ask("person:42"), answer], { phase: "working", phaseSince: Date.now() }).tick(1), []);
  assert.deepEqual(fixture([ask("person:42"), answer], { deliveredUpTo: 2 }).tick(1), []);
});

test("other replies keep the two minutes", () => {
  assert.deepEqual(fixture([ask("seat:project"), answer]).tick(1), []);
  assert.deepEqual(fixture([ask("person:42", { kind: "delivery" }), answer]).tick(1), []);
  assert.deepEqual(fixture([ask("person:42"), { ...answer, to: "other:project" }]).tick(1), []);
});

test("a question that waits for a person raises no alarm", () => {
  assert.deepEqual(fixture([ask("person:42")]).tick(600), []);
});
