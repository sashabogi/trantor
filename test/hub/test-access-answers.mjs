import assert from "node:assert/strict";
import test from "node:test";
import { answers, frozen, SIGNERS } from "../lib/access-matrix.mjs";

function moved(before, after) {
  const lines = [];
  for (const [mode, routes] of Object.entries(before)) for (const [route, row] of Object.entries(routes)) {
    for (const [asked, was] of Object.entries(row)) {
      const is = after[mode]?.[route]?.[asked];
      if (is === was) continue;
      const signers = SIGNERS.filter((_, at) => is?.[at] !== was[at]);
      lines.push(`${mode} ${route} (${asked}): was ${was}, is ${is}${signers.length ? `; differs for ${signers.join(", ")}` : ""}`);
    }
  }
  return lines;
}

test("every signer gets the frozen answer on every route", () => {
  const before = frozen(), after = answers();
  assert.deepEqual(moved(before, after), []);
  assert.deepEqual(after, before, "a route or question is missing from one side");
});
