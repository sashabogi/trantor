import assert from "node:assert/strict";
import test from "node:test";
import { definiteEnrollmentRefusal } from "../../lib/enroll.mjs";

test("only definite enrollment refusals stop a runner", () => {
  for (const reason of ["name-held", "no-owner-key", "service-project", "service-name", "service-kind", "service-duty", "service-orchestrator", "enroll-400", "enroll-401", "enroll-403", "enroll-409"]) {
    assert.equal(definiteEnrollmentRefusal(reason), true, reason);
  }
});

test("temporary and unclassified failures leave a runner available", () => {
  for (const reason of ["hub-unreachable", "hub-500", "hub-503", "invite-502", "enroll-503", "enroll-408", "enroll-429", "service-unreachable", "service-hub-unreachable", "service-hub-503", "service-rate", "error:timeout", "service-failed", "no-identity", "", undefined]) {
    assert.equal(definiteEnrollmentRefusal(reason), false, reason);
  }
});
