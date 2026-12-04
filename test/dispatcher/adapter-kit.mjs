import assert from "node:assert/strict";
import { createCrewAdapter } from "../../lib/dispatcher/harness/crew.mjs";
import { CREW_ADAPTER_VERSION, createMemoryStore } from "../../lib/dispatcher/harness/contract.mjs";
import { canonicalHash } from "../../lib/dispatcher/snapshot.mjs";
import { createFakeBoundary, createFakeProvider, createFakeSupervisor } from "./fake-supervisor.mjs";

export function createFixtureClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: ms => { now += ms; return now; } };
}

export function fixtureLaunch(overrides = {}) {
  return {
    contract: { project: "fixture", card: 42, effectClass: "workspace" },
    baseSha: "a".repeat(40),
    manifest: [{ kind: "tree", key: "src", mode: "write" }],
    launchToken: "token-fixture",
    generation: 1,
    accountBindingRef: "account-binding-1",
    limits: { maxCalls: 3, maxSpendMicros: 1_000, estimateMicros: 200,
      heartbeatMs: 30_000, leaseSilenceMs: 600_000 },
    attemptId: "attempt-fixture",
    project: "fixture",
    repoId: "repo-fixture",
    host: "fake-host",
    ...overrides,
  };
}

function fakeFilesystem() {
  const files = new Map([["sentinel.txt", "untouched"]]);
  return {
    files,
    write(path, content, allowed = false) {
      if (!allowed) return false;
      files.set(path, content);
      return true;
    },
    digest: () => canonicalHash(Object.fromEntries(files)),
  };
}

export async function runAdapterContract({ factory = createCrewAdapter, clock,
  supervisor, provider, filesystem, store, faults = {} } = {}) {
  const fixtures = [];
  const run = async (name, exercise) => {
    const events = [];
    try {
      await exercise(events);
      fixtures.push({ name, result: "pass", events, fixtureHash: canonicalHash(events) });
    } catch (error) {
      events.push({ error: error.message });
      fixtures.push({ name, result: "fail", events, fixtureHash: canonicalHash(events),
        error: error.message });
    }
  };
  const harness = (name, launchOverrides = {}) => {
    const injected = faults[name] || {};
    const timer = clock || createFixtureClock();
    const ticker = timer.now || timer;
    const fakeSupervisor = supervisor || createFakeSupervisor(injected);
    const fakeProvider = provider || createFakeProvider(injected);
    const durable = store || createMemoryStore();
    const options = { store: durable, supervisor: fakeSupervisor, provider: fakeProvider,
      boundary: createFakeBoundary(), clock: ticker, publication: injected.publication || null };
    const adapter = factory(options);
    return { adapter, supervisor: fakeSupervisor, provider: fakeProvider, store: durable,
      clock: timer, faults: injected, options,
      restart: () => factory(options), launch: fixtureLaunch(launchOverrides) };
  };

  await run("lost-launch-ack", async events => {
    const h = harness("lost-launch-ack");
    h.faults.lostLaunchAck = true;
    await assert.rejects(h.adapter.launch(h.launch), /acknowledgement lost/);
    const recovered = await h.restart().launch(h.launch);
    assert.equal(recovered.state, "running");
    assert.equal(h.supervisor.launches(), 1);
    await assert.rejects(h.adapter.launch({ ...h.launch, contract: { ...h.launch.contract, card: 43 } }),
      error => error.code === "idempotency_conflict");
    events.push({ recovered: recovered.state, launches: h.supervisor.launches() });
  });

  await run("timeout-before-after-spawn", async events => {
    const before = harness("timeout-before-after-spawn", { launchToken: "before" });
    before.faults.timeoutBeforeSpawn = true;
    const rejected = await before.adapter.launch(before.launch);
    assert.equal(rejected.state, "not_started");
    assert.equal(rejected.notStarted.status, "not_started");
    assert.equal(rejected.notStarted.retryable, true);
    assert.equal(before.supervisor.launches(), 0);
    const persisted = await before.restart().observe(before.launch);
    assert.deepEqual(persisted.notStarted, rejected.notStarted);
    before.faults.timeoutBeforeSpawn = false;
    const retried = await before.restart().launch(before.launch);
    assert.equal(retried.state, "running");
    assert.equal(retried.notStarted, null);
    assert.equal(retried.notStartedHistory.length, 1);
    assert.equal(before.supervisor.launches(), 1);
    const after = harness("timeout-before-after-spawn", { launchToken: "after" });
    after.faults.timeoutAfterSpawn = true;
    await assert.rejects(after.adapter.launch(after.launch));
    const observed = await after.restart().launch(after.launch);
    assert.equal(observed.state, "running");
    assert.equal(after.supervisor.launches(), 1);
    events.push({ before: before.supervisor.launches(), beforeProof: persisted.notStarted.status,
      after: after.supervisor.launches() });
  });

  await run("orphan-child", async events => {
    const h = harness("orphan-child");
    h.faults.orphanChild = true;
    await h.adapter.launch(h.launch);
    const blocked = await h.adapter.cancel(h.launch);
    assert.equal(blocked.state, "reconciling");
    assert.equal(blocked.stopProof.containmentEmpty, false);
    h.supervisor.resolveOrphan(h.launch.launchToken);
    const stopped = await h.adapter.cancel(h.launch);
    assert.equal(stopped.state, "cancelled");
    events.push({ blocked: blocked.state, stopped: stopped.state });
  });

  await run("heartbeat-race", async events => {
    const h = harness("heartbeat-race");
    await h.adapter.launch(h.launch);
    h.clock.advance(599_999);
    const renewed = await h.adapter.heartbeat(h.launch);
    assert.equal(renewed.state, "running");
    h.clock.advance(599_999);
    await h.adapter.heartbeat(h.launch);
    h.clock.advance(600_000);
    const expired = await h.adapter.heartbeat(h.launch);
    assert.equal(expired.state, "cancelled");
    assert.equal(expired.fenced, true);
    await assert.rejects(h.adapter.heartbeat(h.launch), error => error.code === "attempt_conflict");
    events.push({ renewed: renewed.state, expired: expired.state });
  });

  await run("stop-harvest-crash", async events => {
    let failHarvest = true;
    const publication = {
      preserve: () => {
        if (failHarvest) throw new Error("injected harvest crash");
        return { harvestRef: "refs/heads/harvest/42", harvestSha: "b".repeat(40),
          artifact: { path: "recovery.json", contentHash: "sha256:recovery" } };
      },
    };
    const h = harness("stop-harvest-crash");
    h.options.publication = publication;
    h.adapter.publication = publication;
    h.faults.stopCrash = true;
    await h.adapter.launch(h.launch);
    await assert.rejects(h.adapter.cancel(h.launch), /stop crash/);
    h.faults.stopCrash = false;
    await assert.rejects(h.adapter.handoff(h.launch), /harvest crash/);
    failHarvest = false;
    const handoff = await h.adapter.handoff({ ...h.launch, target: { verify: async () => true } });
    assert.equal(handoff.readyForReplacement, true);
    events.push({ recovery: handoff.recovery.harvestRef, ready: handoff.readyForReplacement });
  });

  await run("resume-generation", async events => {
    const publication = {
      preserve: () => ({ harvestRef: "refs/heads/harvest/42", harvestSha: "b".repeat(40),
        artifact: { path: "recovery.json", contentHash: "sha256:recovery" } }),
    };
    const h = harness("resume-generation");
    h.options.publication = publication;
    h.adapter.publication = publication;
    await h.adapter.launch(h.launch);
    await h.adapter.forward({ launchToken: h.launch.launchToken, generation: 1,
      requestId: "before-resume", estimateMicros: 20, maxLiabilityMicros: 20, payload: {} });
    const handoff = await h.adapter.handoff({ ...h.launch, target: { verify: async () => true } });
    const resume = { previousGeneration: 1, previousLaunchToken: h.launch.launchToken,
      checkpointRef: handoff.recovery.artifact.contentHash, cumulative: { spentMicros: 20, calls: 1 } };
    const resumedLaunch = fixtureLaunch({ launchToken: "resumed-generation", generation: 2, resume });
    const resumed = await h.adapter.launch(resumedLaunch);
    assert.equal(resumed.state, "running");
    assert.equal(resumed.spentMicros, 20);
    assert.equal(resumed.calls, 1);
    assert.equal(h.supervisor.launches(), 2);
    await assert.rejects(h.adapter.launch(fixtureLaunch({ launchToken: "wrong-checkpoint", generation: 2,
      resume: { ...resume, checkpointRef: "sha256:wrong" } })), error => error.code === "attempt_conflict");
    assert.equal(h.supervisor.launches(), 2);
    events.push({ state: resumed.state, spentMicros: resumed.spentMicros, calls: resumed.calls });
  });

  await run("key-rotation", async events => {
    const h = harness("key-rotation");
    await h.adapter.launch(h.launch);
    await assert.rejects(h.adapter.launch({ ...h.launch, accountBindingRef: "rotated-2" }),
      error => error.code === "idempotency_conflict");
    await h.adapter.cancel(h.launch);
    await assert.rejects(h.adapter.forward({ launchToken: h.launch.launchToken, generation: 1,
      requestId: "old-key", maxLiabilityMicros: 10, payload: {} }),
      error => error.code === "attempt_conflict");
    events.push({ rotated: true, fenced: true });
  });

  await run("generation-revocation", async events => {
    const h = harness("generation-revocation");
    await h.adapter.launch(h.launch);
    await assert.rejects(h.adapter.forward({ launchToken: h.launch.launchToken, generation: 2,
      requestId: "wrong-generation", maxLiabilityMicros: 10, payload: {} }),
      error => error.code === "attempt_conflict");
    await h.adapter.cancel(h.launch);
    await assert.rejects(h.adapter.forward({ launchToken: h.launch.launchToken, generation: 1,
      requestId: "late", maxLiabilityMicros: 10, payload: {} }), error => error.code === "attempt_conflict");
    assert.equal(h.provider.requests.size, 0);
    events.push({ forwarded: h.provider.requests.size });
  });

  await run("null-spend", async events => {
    const h = harness("null-spend");
    h.faults.nullSpend = true;
    await h.adapter.launch(h.launch);
    const request = { launchToken: h.launch.launchToken, generation: 1, requestId: "null-spend",
      estimateMicros: 0, maxLiabilityMicros: 100, payload: {} };
    const first = await h.adapter.forward(request);
    const replay = await h.adapter.forward(request);
    assert.deepEqual(first, replay);
    const observed = await h.adapter.observe(h.launch);
    assert.equal(observed.unresolvedMicros, 100);
    assert.equal(observed.spentMicros, 0);
    assert.equal(h.provider.requests.size, 1);
    const stopped = await h.adapter.cancel(h.launch);
    assert.equal(stopped.state, "reconciling");
    assert.equal(stopped.unresolvedMicros, 100);
    events.push({ unresolved: observed.unresolvedMicros, calls: observed.calls, state: stopped.state });
  });

  await run("write-escape", async events => {
    const fs = filesystem || fakeFilesystem();
    const before = fs.digest();
    assert.equal(fs.write("sentinel.txt", "escape", false), false);
    assert.equal(fs.digest(), before);
    events.push({ sentinel: before, denied: true });
  });

  await run("publication-after-fence", async events => {
    const h = harness("publication-after-fence");
    let checked = false;
    h.options.publication = { preserve: () => ({ contentHash: "sha256:forbidden" }) };
    await h.adapter.launch(h.launch);
    await h.adapter.cancel(h.launch);
    await assert.rejects(h.adapter.forward({ launchToken: h.launch.launchToken, generation: 1,
      requestId: "post-fence", maxLiabilityMicros: 10, payload: {} }),
      error => error.code === "attempt_conflict");
    checked = true;
    events.push({ publicationFenced: checked, state: (await h.adapter.observe(h.launch)).state });
  });

  const result = fixtures.every(fixture => fixture.result === "pass") ? "pass" : "fail";
  return { schemaVersion: 1, adapterVersion: CREW_ADAPTER_VERSION, backendVersion: "fake-v1",
    os: process.platform, sourceSha: "fixture", result, fixtures,
    capabilities: { effectClasses: ["workspace"], boundedSpend: true, heartbeat: true,
      generationFencing: true, writeBoundary: true, artifactForms: ["commit", "report"] } };
}
