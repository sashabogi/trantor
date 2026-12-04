import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createCrewAdapter } from "../../lib/dispatcher/harness/crew.mjs";
import { createFakeBoundary, createFakeProvider, createFakeSupervisor } from "./fake-supervisor.mjs";
import { fixtureLaunch } from "./adapter-kit.mjs";

const output = new URL("../../.agent-bus-out/", import.meta.url).pathname;
mkdirSync(output, { recursive: true });

test("durable launch tokens serialize concurrent calls and survive an ACK loss", async t => {
  const work = mkdtempSync(join(output, "harness-journal-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const journal = join(work, "attempts.json");
  const supervisor = createFakeSupervisor();
  const provider = createFakeProvider();
  const launch = fixtureLaunch();
  const first = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary(), clock: () => 1000 });
  const second = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary(), clock: () => 1000 });
  const launched = await Promise.all([first.launch(launch), second.launch(launch)]);
  assert.deepEqual(launched.map(item => item.state), ["running", "running"]);
  assert.equal(supervisor.launches(), 1);
  assert.equal(supervisor.attempts.size, 1);
  const persisted = JSON.parse(readFileSync(journal, "utf8"));
  assert.match(persisted[launch.launchToken].requestHash, /^sha256:/);
  assert.equal(Object.keys(persisted).length, 1);
  await assert.rejects(first.launch({ ...launch, baseSha: "b".repeat(40) }),
    error => error.code === "idempotency_conflict" && error.status === 409);

  const lostSupervisor = createFakeSupervisor({ lostLaunchAck: true });
  const lost = fixtureLaunch({ launchToken: "lost-ack" });
  const beforeCrash = createCrewAdapter({ journalFile: journal, supervisor: lostSupervisor, provider,
    boundary: createFakeBoundary() });
  await assert.rejects(beforeCrash.launch(lost), /acknowledgement lost/);
  const restarted = createCrewAdapter({ journalFile: journal, supervisor: lostSupervisor, provider,
    boundary: createFakeBoundary() });
  assert.equal((await restarted.launch(lost)).state, "running");
  assert.equal(lostSupervisor.launches(), 1);
});

test("workspace launch refuses to run without a write boundary", async t => {
  const work = mkdtempSync(join(output, "harness-no-boundary-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const supervisor = createFakeSupervisor();
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"), supervisor,
    provider: createFakeProvider() });
  const rejected = await adapter.launch(fixtureLaunch());
  assert.equal(rejected.state, "not_started");
  assert.equal(rejected.notStarted.status, "not_started");
  assert.equal(rejected.notStarted.code, "dispatch_unavailable");
  assert.equal(rejected.notStarted.retryable, false);
  assert.equal(supervisor.launches(), 0);
});

test("definite pre-spawn receipts survive restart and authorize one same-token retry", async t => {
  const work = mkdtempSync(join(output, "harness-not-started-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const journal = join(work, "journal.json");
  const faults = { timeoutBeforeSpawn: true };
  const supervisor = createFakeSupervisor(faults);
  const provider = createFakeProvider();
  const launch = fixtureLaunch();
  const first = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary(), clock: () => 1000 });
  const rejected = await first.launch(launch);
  assert.equal(rejected.state, "not_started");
  assert.equal(rejected.notStarted.status, "not_started");
  assert.equal(rejected.notStarted.launchToken, launch.launchToken);
  assert.equal(rejected.notStarted.requestHash, JSON.parse(readFileSync(journal, "utf8"))[launch.launchToken].requestHash);
  assert.equal(rejected.notStarted.launchAttempt, 1);
  assert.equal(rejected.notStarted.providerRequestCount, 0);
  const restarted = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary(), clock: () => 1001 });
  assert.deepEqual((await restarted.observe(launch)).notStarted, rejected.notStarted);
  faults.timeoutBeforeSpawn = false;
  const peer = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary(), clock: () => 1002 });
  const retried = await Promise.all([restarted.launch(launch), peer.launch(launch)]);
  assert.deepEqual(retried.map(record => record.state), ["running", "running"]);
  assert.equal(supervisor.launches(), 1);
  assert.equal(retried[0].notStarted, null);
  assert.equal(retried[0].launchAttempt, 2);
  assert.equal(retried[0].notStartedHistory.length, 1);
});

test("resume carries cumulative usage and rejects cross-generation double spend", async t => {
  const work = mkdtempSync(join(output, "harness-resume-spend-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const supervisor = createFakeSupervisor();
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"), supervisor, provider,
    boundary: createFakeBoundary() });
  const first = fixtureLaunch({ limits: { maxCalls: 1, maxSpendMicros: 100,
    estimateMicros: 60, heartbeatMs: 30_000, leaseSilenceMs: 600_000 } });
  await adapter.launch(first);
  await adapter.forward({ launchToken: first.launchToken, generation: 1, requestId: "first-call",
    estimateMicros: 60, maxLiabilityMicros: 60, payload: null });
  const stopped = await adapter.cancel(first);
  assert.equal(stopped.spentMicros, 60);
  assert.equal(stopped.calls, 1);
  const exited = await adapter.observe(first);
  assert.equal(exited.state, "exited");
  assert.equal(exited.evidence.stopProof.stopped, true);

  const second = fixtureLaunch({ launchToken: "token-resumed", generation: 2,
    limits: { maxCalls: 2, maxSpendMicros: 100, estimateMicros: 100,
      heartbeatMs: 30_000, leaseSilenceMs: 600_000 },
    resume: { previousGeneration: 1, previousLaunchToken: first.launchToken,
      checkpointRef: "sha256:approved-checkpoint", cumulative: { spentMicros: 60, calls: 1 } } });
  const resumed = await adapter.launch(second);
  assert.equal(resumed.state, "running");
  assert.equal(resumed.spentMicros, 60);
  assert.equal(resumed.calls, 1);
  assert.equal(resumed.checkpointRef, "sha256:approved-checkpoint");
  assert.equal((await adapter.launch(second)).state, "running");
  assert.equal(supervisor.launches(), 2);
  await assert.rejects(adapter.forward({ launchToken: second.launchToken, generation: 2,
    requestId: "double-spend", estimateMicros: 50, maxLiabilityMicros: 50, payload: null }),
  error => error.code === "budget_deferred");
  await adapter.forward({ launchToken: second.launchToken, generation: 2, requestId: "remaining-spend",
    estimateMicros: 40, maxLiabilityMicros: 40, payload: null });
  const cumulative = await adapter.observe(second);
  assert.equal(cumulative.spentMicros, 100);
  assert.equal(cumulative.calls, 2);
  await assert.rejects(adapter.forward({ launchToken: second.launchToken, generation: 2,
    requestId: "third-call", estimateMicros: 0, maxLiabilityMicros: 1, payload: null }),
  error => error.code === "budget_deferred");
  assert.equal(provider.requests.size, 2);

  const overLimit = fixtureLaunch({ launchToken: "token-over-limit", generation: 3,
    limits: { maxCalls: 3, maxSpendMicros: 99, estimateMicros: 60,
      heartbeatMs: 30_000, leaseSilenceMs: 600_000 },
    resume: { previousGeneration: 2, previousLaunchToken: second.launchToken,
      checkpointRef: "sha256:approved-checkpoint", cumulative: { spentMicros: 100, calls: 2 } } });
  await assert.rejects(adapter.launch(overLimit), error => error.code === "budget_deferred");
  const understated = fixtureLaunch({ ...overLimit, launchToken: "token-understated",
    limits: { ...overLimit.limits, maxSpendMicros: 200 },
    resume: { ...overLimit.resume, cumulative: { spentMicros: 60, calls: 1 } } });
  await assert.rejects(adapter.launch(understated), error => error.code === "attempt_conflict");
  assert.equal(supervisor.launches(), 2);
});

test("resume requires a settled predecessor and unknown same-token retries never respawn", async t => {
  const work = mkdtempSync(join(output, "harness-resume-unknown-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const journal = join(work, "journal.json");
  const faults = {};
  const supervisor = createFakeSupervisor(faults);
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ journalFile: journal, supervisor, provider,
    boundary: createFakeBoundary() });
  const first = fixtureLaunch();
  await adapter.launch(first);
  const resume = fixtureLaunch({ launchToken: "token-live-resume", generation: 2,
    resume: { previousGeneration: 1, previousLaunchToken: first.launchToken,
      checkpointRef: "sha256:approved-checkpoint", cumulative: { spentMicros: 0, calls: 0 } } });
  await assert.rejects(adapter.launch(resume), error => error.code === "attempt_conflict");
  assert.equal(supervisor.launches(), 1);
  faults.observeCrash = true;
  const unknown = await adapter.observe(first);
  assert.equal(unknown.state, "unknown");
  assert.equal(unknown.evidence.reason, "supervisor_observe_failed");
  await assert.rejects(adapter.launch(resume), error => error.code === "attempt_conflict");
  assert.equal(supervisor.launches(), 1);

  const lostFaults = { lostLaunchAck: true, observeCrash: true };
  const lostSupervisor = createFakeSupervisor(lostFaults);
  const lost = fixtureLaunch({ launchToken: "lost-ack-unknown" });
  const beforeCrash = createCrewAdapter({ journalFile: journal, supervisor: lostSupervisor, provider,
    boundary: createFakeBoundary() });
  await assert.rejects(beforeCrash.launch(lost), /acknowledgement lost/);
  const restarted = createCrewAdapter({ journalFile: journal, supervisor: lostSupervisor, provider,
    boundary: createFakeBoundary() });
  assert.equal((await restarted.observe(lost)).state, "unknown");
  assert.equal((await restarted.launch(lost)).state, "unknown");
  assert.equal(lostSupervisor.launches(), 1);
  assert.equal(JSON.parse(readFileSync(journal, "utf8"))[lost.launchToken].observation.state, "unknown");
  lostFaults.observeCrash = false;
  assert.equal((await restarted.launch(lost)).state, "running");
  assert.equal(lostSupervisor.launches(), 1);
});

test("per-window in-flight bounds reflect remaining liability and unresolved calls", async t => {
  const work = mkdtempSync(join(output, "harness-window-bounds-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const supervisor = createFakeSupervisor();
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"), supervisor, provider,
    boundary: createFakeBoundary() });
  const windows = [
    { accountId: "account-1", windowId: "daily-1", unit: "usdMicros", maxInFlightCharge: 100 },
    { accountId: "account-1", windowId: "weekly-1", unit: "usdMicros", maxInFlightCharge: 80 },
  ];
  const launch = fixtureLaunch({ limits: { maxCalls: 3, maxSpendMicros: 120,
    estimateMicros: 50, heartbeatMs: 30_000, leaseSilenceMs: 600_000, windows } });
  await adapter.launch(launch);
  const identity = { launchToken: launch.launchToken, generation: 1 };
  assert.deepEqual(await adapter.inFlightBounds(identity), windows);
  await assert.rejects(adapter.forward({ ...identity, requestId: "wrong-window",
    accountId: "account-1", windowId: "other", maxLiabilityMicros: 10, payload: null }),
  error => error.code === "schema_invalid");
  await assert.rejects(adapter.forward({ ...identity, requestId: "over-window",
    accountId: "account-1", windowId: "daily-1", maxLiabilityMicros: 101, payload: null }),
  error => error.code === "budget_deferred");
  const response = await adapter.forward({ ...identity, requestId: "bounded",
    accountId: "account-1", windowId: "daily-1", estimateMicros: 40,
    maxLiabilityMicros: 100, payload: null });
  assert.equal(response.chargeMicros, 40);
  assert.deepEqual((await adapter.inFlightBounds(identity)).map(bound => bound.maxInFlightCharge), [80, 80]);
  await adapter.cancel(identity);
  assert.deepEqual((await adapter.inFlightBounds(identity)).map(bound => bound.maxInFlightCharge), [0, 0]);
});

test("an unresolved provider call sets every window bound to zero until reconciliation", async t => {
  const work = mkdtempSync(join(output, "harness-window-unresolved-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const provider = createFakeProvider({ lateReply: true });
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"),
    supervisor: createFakeSupervisor(), provider, boundary: createFakeBoundary() });
  const launch = fixtureLaunch({ limits: { maxCalls: 3, maxSpendMicros: 150,
    estimateMicros: 50, heartbeatMs: 30_000, leaseSilenceMs: 600_000,
    windows: [{ accountId: "account-1", windowId: "daily-1", unit: "usdMicros", maxInFlightCharge: 100 }] } });
  await adapter.launch(launch);
  const identity = { launchToken: launch.launchToken, generation: 1 };
  await assert.rejects(adapter.forward({ ...identity, requestId: "unknown",
    accountId: "account-1", windowId: "daily-1", maxLiabilityMicros: 100, payload: null }), /delayed/);
  assert.equal((await adapter.inFlightBounds(identity))[0].maxInFlightCharge, 0);
  await assert.rejects(adapter.forward({ ...identity, requestId: "second",
    accountId: "account-1", windowId: "daily-1", maxLiabilityMicros: 10, payload: null }),
  error => error.code === "budget_deferred");
});

test("provider proxy enforces call, liability and generation bounds with durable dedupe", async t => {
  const work = mkdtempSync(join(output, "harness-spend-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const supervisor = createFakeSupervisor();
  const provider = createFakeProvider();
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"), supervisor, provider,
    boundary: createFakeBoundary() });
  const launch = fixtureLaunch({ limits: { maxCalls: 1, maxSpendMicros: 100,
    estimateMicros: 50, heartbeatMs: 30_000, leaseSilenceMs: 600_000 } });
  await adapter.launch(launch);
  const request = { launchToken: launch.launchToken, generation: 1, requestId: "request-1",
    estimateMicros: 50, maxLiabilityMicros: 100, payload: { prompt: "bounded" } };
  const [response, concurrent] = await Promise.all([adapter.forward(request), adapter.forward(request)]);
  assert.equal(response.chargeMicros, 50);
  assert.deepEqual(concurrent, response);
  assert.deepEqual(await adapter.forward(request), response);
  assert.equal(provider.requests.size, 1);
  await assert.rejects(adapter.forward({ ...request, requestId: "request-2" }),
    error => error.code === "budget_deferred");
  await adapter.cancel({ launchToken: launch.launchToken, generation: 1 });
  await assert.rejects(adapter.forward(request), error => error.code === "attempt_conflict");
  assert.equal(provider.requests.size, 1);
});

test("unknown provider outcomes retain liability and block a clean handoff", async t => {
  const work = mkdtempSync(join(output, "harness-unknown-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const supervisor = createFakeSupervisor();
  const provider = createFakeProvider({ lateReply: true });
  const adapter = createCrewAdapter({ journalFile: join(work, "journal.json"), supervisor, provider,
    boundary: createFakeBoundary() });
  const launch = fixtureLaunch();
  await adapter.launch(launch);
  await assert.rejects(adapter.forward({ launchToken: launch.launchToken, generation: 1,
    requestId: "late", estimateMicros: 10, maxLiabilityMicros: 100, payload: null }), /delayed/);
  const stopped = await adapter.cancel({ launchToken: launch.launchToken, generation: 1 });
  assert.equal(stopped.state, "reconciling");
  assert.equal(stopped.unresolvedMicros, 100);
  const handoff = await adapter.handoff({ launchToken: launch.launchToken, generation: 1 });
  assert.equal(handoff.readyForReplacement, false);
  assert.equal(handoff.claimsReleased, false);
});
