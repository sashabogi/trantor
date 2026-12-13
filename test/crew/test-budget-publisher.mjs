import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  createBudgetPublisher,
  IDLE_BUDGET_INTERVAL_MS,
  machineHasWorkingSeat,
  probeBudgetSnapshot,
  WORKING_BUDGET_INTERVAL_MS,
} from "../../lib/budget-publisher.mjs";
import { publishBudgetSnapshot, reconcileBudgetSnapshot } from "../../lib/balance-publish.mjs";

mkdirSync(resolve(".agent-bus-out"), { recursive: true });
const dir = mkdtempSync(join(resolve(".agent-bus-out"), "budget-publisher-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("cadence is ten minutes while a local seat works and thirty when idle", async () => {
  let now = 0;
  let working = true;
  let probes = 0;
  const published = [];
  const tick = createBudgetPublisher({
    now: () => now,
    hasWorkingSeat: async () => working,
    probe: async () => ({ balances: [{ provider: "kimi", ok: true }] }),
    publish: async snapshot => { published.push(snapshot); probes++; },
  });
  assert.equal(await tick(), true);
  now = WORKING_BUDGET_INTERVAL_MS - 1;
  assert.equal(await tick(), false);
  now = WORKING_BUDGET_INTERVAL_MS;
  assert.equal(await tick(), true);
  working = false;
  now += WORKING_BUDGET_INTERVAL_MS;
  assert.equal(await tick(), true);
  now += IDLE_BUDGET_INTERVAL_MS - 1;
  assert.equal(await tick(), false);
  now += 1;
  assert.equal(await tick(), true);
  assert.equal(probes, 4);
  assert.equal(published.length, 4);
});

test("only working seats on the same machine select the active cadence", () => {
  const now = 100_000;
  assert.equal(machineHasWorkingSeat({ machine: "mac", now, peers: [
    { machine: "mac", phase: "working", online: true, lastSeen: now },
    { machine: "linux", phase: "working", online: true, lastSeen: now },
  ] }), true);
  assert.equal(machineHasWorkingSeat({ machine: "mac", now, peers: [
    { machine: "mac", phase: "idle", online: true, lastSeen: now },
    { machine: "linux", phase: "working", online: true, lastSeen: now },
  ] }), false);
  assert.equal(machineHasWorkingSeat({ machine: "mac", now, peers: [
    { machine: "mac", phase: "working", online: false, lastSeen: now - 400_000 },
  ] }), false);
});

test("a second tick never overlaps an in-flight probe", async () => {
  let release;
  let probes = 0;
  const tick = createBudgetPublisher({
    now: () => 0,
    hasWorkingSeat: async () => true,
    probe: () => {
      probes++;
      return new Promise(resolve => { release = resolve; });
    },
    publish: async () => {},
  });
  const first = tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(await tick(), false);
  assert.equal(probes, 1);
  release({ balances: [] });
  assert.equal(await first, true);
});

test("a failed probe republishes the last good value with its original age and reason", () => {
  const good = { provider: "openrouter", label: "OpenRouter", kind: "prepaid", plan: "api", ok: true, remaining: 17.25, currency: "USD", resetTime: null };
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, 1_000);
  assert.equal(first.snapshot.balances[0].observedAt, 1_000);
  const failed = reconcileBudgetSnapshot({ machine: "mac", balances: [
    { ...good, ok: false, remaining: undefined, error: "HTTP 503" },
  ] }, first.cache, 6_000);
  const row = failed.snapshot.balances[0];
  assert.equal(row.remaining, 17.25);
  assert.equal(row.observedAt, 1_000);
  assert.equal(row.ageMs, 5_000);
  assert.equal(row.stale, true);
  assert.equal(row.probeError, "HTTP 503");
  assert.equal(failed.cache.providers.openrouter.remaining, 17.25);
  const empty = reconcileBudgetSnapshot({ machine: "mac", balances: [], probeError: "budget probe timed out" }, first.cache, 8_000);
  assert.equal(empty.snapshot.balances[0].remaining, 17.25);
  assert.equal(empty.snapshot.balances[0].ageMs, 7_000);
  assert.match(empty.snapshot.balances[0].probeError, /timed out/);
});

test("cached provider failures advance each window's age without refreshing its observation", () => {
  const observedAt = 1_000;
  const good = { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [{ name: "Fable", usedPct: 40, observedAt, stale: false }] };
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, 5_000);
  assert.equal(first.snapshot.balances[0].windows[0].ageMs, 4_000);
  const failed = reconcileBudgetSnapshot({ machine: "mac", balances: [{ ...good, ok: false, windows: undefined, error: "429" }] }, first.cache, observedAt + 30 * 60_000 + 1);
  const fable = failed.snapshot.balances[0].windows[0];
  assert.equal(fable.observedAt, observedAt);
  assert.equal(fable.ageMs, 30 * 60_000 + 1);
  assert.equal(fable.stale, true);
});

test("published records retain provider, plan, kind, usage, reset, machine and observation time", async () => {
  const writes = [];
  const snapshot = {
    ts: 5_000,
    machine: "mac",
    profile: { kimi: { plan: "coding-plan" } },
    balances: [
      { provider: "kimi", label: "Kimi Code", plan: "coding", kind: "quota", ok: true, remainingPct: 100, resetTime: 90_000 },
      { provider: "claude", label: "Claude", kind: "windows", ok: true, windows: [{ name: "Fable", usedPct: 40, scoped: true, observedAt: 1_000, ageMs: 0, stale: false }] },
    ],
  };
  const accepted = await publishBudgetSnapshot(snapshot, {
    cachePath: join(dir, "publish-cache.json"),
    now: () => 5_000,
    required: true,
    targets: ["/balances"],
    fallbackSession: "",
    post: async (target, body) => {
      writes.push({ target, body });
      return { ok: true, status: 200 };
    },
  });
  assert.equal(accepted, true);
  assert.equal(writes.length, 1);
  const row = writes[0].body.balances[0];
  assert.equal(row.provider, "kimi");
  assert.equal(row.plan, "coding");
  assert.equal(row.kind, "quota");
  assert.equal(row.remainingPct, 100);
  assert.equal(row.resetTime, 90_000);
  assert.equal(row.observedAt, 5_000);
  const fable = writes[0].body.balances[1].windows[0];
  assert.equal(fable.observedAt, 1_000);
  assert.equal(fable.ageMs, 4_000);
  assert.equal(fable.stale, false);
  assert.equal(fable.scoped, true);
  assert.equal(writes[0].body.machine, "mac");
  assert.equal(writes[0].body.ts, 5_000);
});

test("the child probe is bounded and reports a timeout", async () => {
  const script = join(dir, "slow-probe.mjs");
  writeFileSync(script, "setInterval(() => {}, 1000);\n");
  const started = Date.now();
  await assert.rejects(probeBudgetSnapshot({ script, timeoutMs: 30 }), /timed out after 30ms/);
  assert.ok(Date.now() - started < 2000);
});
