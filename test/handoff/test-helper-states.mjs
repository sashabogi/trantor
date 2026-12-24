#!/usr/bin/env node
// #17989: the table of a helper host, row by row, against every combination of facts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveFrom, MOVES, STATES } from "../../lib/helper-states.mjs";

const FACTS = ["alive", "successor", "late", "bound", "over"];
const every = Array.from({ length: 2 ** FACTS.length }, (_, bits) => Object.fromEntries(FACTS.map((name, i) => [name, !!(bits & (1 << i))])));
const to = (state, facts) => moveFrom(state, facts)?.to ?? state;

test("what each state allows", () => {
  const table = Object.entries(STATES).map(([state, may]) => [state, ...["mutes", "signals", "reports", "yieldsLease"].map(name => may[name])]);
  assert.deepEqual(table, [
    ["opening", true, false, false, false],
    ["hosting", true, true, true, true],
    ["returned", false, false, false, false],
    ["ended", false, false, false, false],
  ]);
});

for (const facts of every) {
  const { alive, successor, late, bound, over } = facts;
  test(`moves with ${FACTS.filter(name => facts[name]).join(", ") || "nothing"}`, () => {
    assert.equal(to("opening", facts), successor ? "hosting" : !late ? "opening" : alive ? "returned" : "hosting");
    assert.equal(to("returned", facts), !alive ? "ended" : successor ? "hosting" : bound ? "ended" : "returned");
    assert.equal(to("hosting", facts), over ? "ended" : "hosting");
    assert.equal(to("ended", facts), "ended");
  });
}

test("every row starts and ends in a known state, and only hosting may signal", () => {
  for (const { from, to: next } of MOVES) assert.ok(STATES[from] && STATES[next]);
  assert.deepEqual(Object.keys(STATES).filter(state => STATES[state].signals), ["hosting"]);
});
