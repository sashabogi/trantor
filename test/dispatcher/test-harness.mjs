import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createCrewAdapter } from "../../lib/dispatcher/harness/crew.mjs";
import { createFileStore } from "../../lib/dispatcher/harness/contract.mjs";
import { createFakeBoundary, createFakeProvider, createFakeSupervisor } from "./fake-supervisor.mjs";
import { fixtureLaunch } from "./adapter-kit.mjs";

const output = new URL("../../.agent-bus-out/", import.meta.url).pathname;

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
  await assert.rejects(adapter.launch(fixtureLaunch()), error => error.code === "dispatch_unavailable");
  assert.equal(supervisor.launches(), 0);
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
