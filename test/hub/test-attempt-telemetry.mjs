#!/usr/bin/env node
import assert from "node:assert/strict";
import { test } from "node:test";
import { routeInsights } from "../../hub/routes/insights.mjs";

const now = Date.now();
const commit = "a".repeat(40);
const attempt = (extra = {}) => ({
  id: "codex-8:trantor:1000:1", card: 14654, seat: "seat-a:telemetry", project: "telemetry",
  provider: "openai", model: "gpt-5.5", effort: "high", harness: "codex", taskKind: "code",
  difficulty: "hard", machine: "remotehost", start: new Date(now - 1000).toISOString(),
  end: new Date(now).toISOString(), commit, outcome: "completed", infraFailure: false, tokens: 42,
  ...extra,
});
const row = (value = attempt()) => ({
  id: "1".padStart(32, "0"), v: 1, ts: now, persona: "seat-a", agent: "codex", project: "telemetry",
  machine: "remotehost", turn: 1, trigger: "contract", card: 14654, model: "gpt-5.5", duration_ms: 1000,
  tokens: 42, exit: 0, effExit: 0, outcome: "completed", verdict: "done", attempt: value,
});

async function route({ method, path, body, stored = [] }) {
  let response;
  let posted = [];
  await routeInsights({
    req: { method }, res: {}, q: Object.fromEntries(new URL(path, "http://hub").searchParams), P: new URL(path, "http://hub").pathname,
    auth: { identity: { name: "seat-a:telemetry" } },
    ctx: {
      state: { tasks: [] },
      AUTH_MODE: "enforce", body: async () => body, now: () => now, scopeAllows: () => false,
      filterReadable: (_auth, rows, project) => rows.filter(row => project(row) === "telemetry"),
      turnTelemetry: {
        append: async rows => { posted = rows; return { stored: rows.length, duplicates: 0 }; },
        readRows: () => stored,
      },
      json: (_res, code, value) => { response = { code, ...value }; return true; },
    },
  });
  response.posted = posted;
  return response;
}

test("a valid nested attempt ships with its turn and unknown payload keys are stripped", async () => {
  const value = attempt({ prompt: "never retained" });
  const response = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [row(value)] } });
  assert.equal(response.stored, 1);
  assert.equal(response.dropped, 0);
  assert.equal(response.posted[0].attempt.model, "gpt-5.5");
  assert.equal("prompt" in response.posted[0].attempt, false);
});

test("malformed attempts drop the row instead of accepting an unverified outcome", async () => {
  const missingFlag = attempt();
  delete missingFlag.infraFailure;
  const wrongCard = attempt({ card: 1 });
  const response = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [row(missingFlag), row(wrongCard)] } });
  assert.equal(response.stored, 0);
  assert.equal(response.dropped, 2);
});

test("GET /telemetry/attempts flattens only card attempts and preserves the real model", async () => {
  const stored = [row(), { ...row(), id: "2".padStart(32, "0"), attempt: undefined }];
  const response = await route({ method: "GET", path: "/telemetry/attempts?project=telemetry&limit=10", stored });
  assert.equal(response.code, 200);
  assert.equal(response.attempts.length, 1);
  assert.equal(response.attempts[0].model, "gpt-5.5");
  assert.equal(response.attempts[0].commit, commit);
  assert.equal(response.attempts[0].infraFailure, false);
});

// #14672 (B2): v2 rows (§5.2) — v1 fields plus top-level execution links, same dedupe id; the
// default legacy projection is unchanged, `?version=2` exposes executor attempts with explicit
// pending/legacy status, and only a re-adjudicated independent acceptance counts.
const acceptance = (over = {}) => ({
  id: "acc-hub-1", verifier: "mac:telemetry", cardRevision: 3, attemptId: "exec-1",
  artifactHash: "sha256:artifact-1", testedSha: null, drill: "D9", result: "pass",
  evidenceRef: "evidence://drills/hub", atMs: now - 1000, ...over,
});

test("v2 turn rows ship their execution links; forged links drop the row, never downgrade (§5.2)", async () => {
  const linked = { ...row(), v: 2, executionAttemptId: "exec-1", executionGeneration: 1, executionSegmentId: null };
  const ok = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [linked] } });
  assert.equal(ok.stored, 1);
  assert.equal(ok.dropped, 0);
  assert.equal(ok.posted[0].v, 2);
  assert.equal(ok.posted[0].executionAttemptId, "exec-1");
  assert.equal(ok.posted[0].executionGeneration, 1);
  assert.equal(ok.posted[0].id, row().id);   // the same turn-row dedupe id

  const forged = { ...row(), v: 2, executionAttemptId: "exec-9" };   // no generation: unbound
  const rejected = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [forged] } });
  assert.equal(rejected.stored, 0);
  assert.equal(rejected.dropped, 1);

  const stray = { ...row(), executionAttemptId: "exec-1", executionGeneration: 1 };
  const v1 = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [stray] } });
  assert.equal(v1.stored, 1);
  assert.equal("executionAttemptId" in v1.posted[0], false);   // v1 never carries execution links
});

test("attempt rows may carry verification evidence; malformed evidence drops the row", async () => {
  const withAcceptance = row(attempt({ acceptance: acceptance(), producerIdentityIds: ["principal-producer"], cardRevision: 3 }));
  const ok = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [withAcceptance] } });
  assert.equal(ok.stored, 1);
  assert.equal(ok.posted[0].attempt.acceptance.verifier, "mac:telemetry");
  assert.deepEqual(ok.posted[0].attempt.producerIdentityIds, ["principal-producer"]);

  const malformed = row(attempt({ acceptance: { id: "x" } }));
  const rejected = await route({ method: "POST", path: "/telemetry/turns", body: { rows: [malformed] } });
  assert.equal(rejected.stored, 0);
  assert.equal(rejected.dropped, 1);
});

test("GET /telemetry/attempts?version=2 shows explicit pending/legacy status and only verified acceptance", async () => {
  // Report artifacts carry no commit sha: the acceptance binds by content hash instead (D9).
  const managedRow = { ...row(attempt({ producerIdentityIds: ["principal-producer"], cardRevision: 3, commit: "" })),
    v: 2, executionAttemptId: "exec-1", executionGeneration: 1, executionSegmentId: null };
  const acceptedRow = { ...row(attempt({ acceptance: acceptance(), producerIdentityIds: ["principal-producer"], cardRevision: 3, commit: "" })),
    id: "3".padStart(32, "0"), v: 2, executionAttemptId: "exec-1", executionGeneration: 1 };
  const forgedRow = { ...row(attempt({ acceptance: acceptance({ verifier: "seat-a:telemetry", attemptId: "exec-2" }), producerIdentityIds: ["principal-producer"], cardRevision: 3, commit: "" })),
    id: "4".padStart(32, "0"), v: 2, executionAttemptId: "exec-2", executionGeneration: 1 };
  const legacy = row();
  const response = await route({ method: "GET", path: "/telemetry/attempts?version=2&project=telemetry&limit=10",
    stored: [managedRow, acceptedRow, forgedRow, legacy] });
  assert.equal(response.code, 200);
  assert.equal(response.attempts.length, 4);
  const managed = response.attempts.find(a => a.id === "exec-1" && a.verification.acceptance === null);
  assert.equal(managed.provenance, "managed");
  assert.equal(managed.verification.status, "pending");
  assert.equal(managed.producerIdentityIds[0], "principal-producer");
  const accepted = response.attempts.find(a => a.verification.status === "accepted");
  assert.equal(accepted.id, "exec-1");
  assert.equal(accepted.verification.acceptance.verifier, "mac:telemetry");
  const forged = response.attempts.find(a => a.id === "exec-2");
  assert.equal(forged.verification.status, "pending");
  assert.equal(forged.verification.rejected[0].reason, "acceptance_producer_forged");
  const legacyAttempt = response.attempts.find(a => a.provenance === "legacy");
  assert.equal(legacyAttempt.verification.status, "legacy");
  assert.equal(legacyAttempt.id, "codex-8:trantor:1000:1");
});


test("contract and clock profile survive ingest and invalid dimensions drop rows", async () => {
  const ok = await route({ method: "POST", path: "/telemetry/turns",
    body: { rows: [row(attempt({ contract: "lean", clockProfile: "patient" }))] } });
  assert.equal(ok.posted[0].attempt.contract, "lean");
  assert.equal(ok.posted[0].attempt.clockProfile, "patient");
  const invalid = await route({ method: "POST", path: "/telemetry/turns",
    body: { rows: [row(attempt({ contract: {} })), row(attempt({ clockProfile: "x".repeat(121) }))] } });
  assert.equal(invalid.dropped, 2);
});
