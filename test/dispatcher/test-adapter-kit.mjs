import { test } from "node:test";
import assert from "node:assert/strict";
import { runAdapterContract } from "./adapter-kit.mjs";
import { createCrewAdapter } from "../../lib/dispatcher/harness/crew.mjs";
import { createMemoryStore } from "../../lib/dispatcher/harness/contract.mjs";
import { createFakeBoundary } from "./fake-supervisor.mjs";


test("shared crew adapter conformance fixtures pass and qualify only their exact report", async () => {
  const report = await runAdapterContract({});
  assert.equal(report.result, "pass", JSON.stringify(report.fixtures.filter(fixture => fixture.result !== "pass")));
  assert.equal(report.fixtures.length, 11);
  assert.ok(report.fixtures.every(fixture => fixture.fixtureHash.startsWith("sha256:")));
  const adapter = createCrewAdapter({ store: createMemoryStore(), supervisor: {}, provider: {},
    boundary: createFakeBoundary(), qualification: report,
    verifyQualification: signed => signed.signature === "signed-pass" });
  assert.equal(adapter.capabilities().qualified, false);
  assert.equal(adapter.capabilities({ ...report, adapterVersion: "crew-v4" }).qualified, false);
  assert.equal(adapter.capabilities({ ...report, signature: undefined }).qualified, false);
  assert.equal(adapter.capabilities({ ...report, signature: "signed-pass" }).qualified, true);
});

test("a failed conformance report cannot advertise supported capabilities", async () => {
  const report = await runAdapterContract({});
  assert.equal(report.result, "pass");
  const failed = { ...report, result: "fail", signature: "signed-fail" };
  const adapter = createCrewAdapter({ store: createMemoryStore(), supervisor: {}, provider: {},
    boundary: createFakeBoundary(), qualification: failed, verifyQualification: () => true });
  assert.deepEqual(adapter.capabilities().effectClasses, []);
  assert.equal(adapter.capabilities().boundedSpend, false);
});
