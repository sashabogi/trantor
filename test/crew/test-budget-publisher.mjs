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

// #17509 — the Mac's Kimi login died on 12-18 and its collector kept publishing the last good row
// ("2% left", a 7-day window that reset on 12-19) under a fresh snapshot ts for three days. A kept
// reading expires with its own observation or with its window's reset; past either, the probe's
// failure is what ships, so the footer, capacity and the dispatcher see the login state.
const EXPIRED = "Kimi Code login token expired; open Kimi Code to refresh";
// Times are real epoch ms: resetMs reads a number below 1e12 as epoch SECONDS.
const T0 = 1_800_000_000_000;
const kimiGood = (over = {}) => ({ provider: "kimi", label: "Kimi Code", kind: "quota", plan: "coding", via: "oauth", ok: true, remainingPct: 2, resetTime: T0 + 7 * 86400e3, ...over });
const kimiFailed = (error = EXPIRED) => ({ provider: "kimi", label: "Kimi Code", kind: "quota", plan: "coding", via: "oauth", ok: false, reason: "token_expired", error });

test("a kept reading past the stale horizon is replaced by the probe's failure and leaves the cache", () => {
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiGood()] }, {}, T0);
  const late = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiFailed()] }, first.cache, T0 + 30 * 60_000 + 1);
  const row = late.snapshot.balances[0];
  assert.equal(row.ok, false);
  assert.equal(row.reason, "token_expired");
  assert.equal(row.error, EXPIRED);
  assert.equal(row.probeError, EXPIRED);
  assert.equal(row.remainingPct, undefined, "the percent is never served again");
  assert.equal(row.resetTime, undefined);
  assert.equal(row.stale, true);
  assert.equal(late.cache.providers.kimi, undefined);
  const again = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiFailed()] }, late.cache, T0 + 31 * 60_000);
  assert.equal(again.snapshot.balances[0].remainingPct, undefined, "and nothing brings it back");
});

test("the Mac's row: a quota reading whose window reset is never re-served, however it is dated", () => {
  const good = kimiGood({ resetTime: "2026-12-19T04:43:32.542640Z" });
  const observed = Date.parse("2026-12-18T04:37:37.460Z");
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, observed);
  const failed = { ...good, ok: false, remainingPct: undefined, error: "Kimi Code token refresh rejected (HTTP 400 invalid_grant); log in to Kimi Code again" };
  const later = reconcileBudgetSnapshot({ machine: "mac", balances: [failed] }, first.cache, Date.parse("2026-12-21T05:17:00.181Z"));
  const row = later.snapshot.balances[0];
  assert.equal(row.ok, false, "ok:true over a dead reading is the bug");
  assert.equal(row.remainingPct, undefined, "a window that rolled over makes its percent history");
  assert.equal(row.error, "Kimi Code token refresh rejected (HTTP 400 invalid_grant); log in to Kimi Code again");
  // Even a reading taken a minute before its reset dies the moment the reset passes.
  const recent = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiGood({ resetTime: T0 + 10 * 60_000 })] }, {}, T0 + 9 * 60_000);
  const pastReset = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiFailed("HTTP 503")] }, recent.cache, T0 + 10 * 60_000 + 1);
  assert.equal(pastReset.snapshot.balances[0].ok, false);
  assert.equal(pastReset.snapshot.balances[0].error, "HTTP 503");
});

test("inside the horizon, with its window still open, a kept reading ships dated, with the reason", () => {
  const good = kimiGood({ remainingPct: 96, resetTime: T0 + 5 * 86400e3 });
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, T0);
  const kept = reconcileBudgetSnapshot({ machine: "mac", balances: [kimiFailed()] }, first.cache, T0 + 10 * 60_000);
  const row = kept.snapshot.balances[0];
  assert.equal(row.ok, true);
  assert.equal(row.remainingPct, 96);
  assert.equal(row.resetTime, T0 + 5 * 86400e3);
  assert.equal(row.observedAt, T0);
  assert.equal(row.ageMs, 10 * 60_000);
  assert.equal(row.stale, true);
  assert.equal(row.probeError, EXPIRED);
  assert.equal(row.error, EXPIRED);
  assert.equal(kept.cache.providers.kimi.remainingPct, 96);
  assert.equal(kept.cache.providers.kimi.observedAt, T0, "the cache keeps the reading's own observation, not the failure's time");
});

test("a probe that returned nothing publishes dead readings as failures and keeps only the live ones", () => {
  const good = { provider: "openrouter", label: "OpenRouter", kind: "prepaid", plan: "api", ok: true, remaining: 17.25, currency: "USD" };
  const first = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, T0);
  const empty = reconcileBudgetSnapshot({ machine: "mac", balances: [], probeError: "budget probe timed out" }, first.cache, T0 + 30 * 60_000 + 1);
  const row = empty.snapshot.balances[0];
  assert.equal(row.provider, "openrouter");
  assert.equal(row.label, "OpenRouter");
  assert.equal(row.kind, "prepaid");
  assert.equal(row.plan, "api");
  assert.equal(row.ok, false);
  assert.equal(row.error, "budget probe timed out");
  assert.equal(row.probeError, "budget probe timed out");
  assert.equal(row.remaining, undefined);
  assert.equal(empty.cache.providers.openrouter, undefined);
  const fresh = reconcileBudgetSnapshot({ machine: "mac", balances: [good] }, {}, T0 + 29 * 60_000);
  const still = reconcileBudgetSnapshot({ machine: "mac", balances: [], probeError: "budget probe timed out" }, fresh.cache, T0 + 30 * 60_000 + 1);
  assert.equal(still.snapshot.balances[0].remaining, 17.25);
  assert.equal(still.snapshot.balances[0].stale, true);
  assert.equal(still.snapshot.balances[0].ageMs, 60_001);
  assert.equal(still.cache.providers.openrouter.remaining, 17.25);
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
