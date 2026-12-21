// Price tiers for the Claude 5.5/5.6 models (Claude pricing page): Opus 5.6 is $4/$20 with a 0.05x cache read,
// not the Opus 5 tier; Sonnet 5.5/5.6 cache reads are $0.10, not $0.20.
import assert from "node:assert/strict";
import { tierFor, costOfTurn } from "../../hooks/pricing.mjs";

const cases = [
  ["claude-opus-5-6", "opus-5-5"], ["claude-opus-5-5", "opus-5-5"], ["claude-opus-5", "opus"],
  ["claude-sonnet-5-6", "sonnet-5-5"], ["claude-sonnet-5-5", "sonnet-5-5"], ["claude-sonnet-5", "sonnet"],
  ["claude-opus-4-1", "opus-4-1"], ["claude-sonnet-4-6", "sonnet-4"],
];
for (const [model, tier] of cases) assert.equal(tierFor(model), tier, model);
const mtok = { input: 1e6, output: 1e6, cacheRead: 1e6 };
assert.equal(costOfTurn({ model: "claude-opus-5-6", ...mtok }), 4 + 20 + 0.2);
assert.equal(costOfTurn({ model: "claude-sonnet-5-6", ...mtok }), 2 + 10 + 0.1);
console.log(`pricing tiers: ${cases.length + 2} passed, 0 failed`);
