import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { orchestratorBrief, upsertBriefBlock } from "../../lib/dispatcher/preflight.mjs";

test("the shared brief routes operator decisions when they arise, including on brief refresh", () => {
  const brief = orchestratorBrief();
  assert.match(brief, /As soon as a question or decision.*operator or project owner.*relay_ask.*person:<id>.*owner.*named manager/);
  assert.match(brief, /also ask in the session, but never leave it there alone/);
  assert.ok(upsertBriefBlock(upsertBriefBlock("", "old brief")).includes(brief));
});
