// #18948: simulator registry and scan rules — who made a device, which recorded ones the janitor
// may delete or erase, and that an unregistered one is only reported, never deleted. Temp home,
// fake simctl, canned ps: no real device is ever touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanSimulators, runClean, DAY } from "../../lib/disk.mjs";
import { asFunction } from "../../lib/decode.mjs";
import { recordSimulator, markCardSimulators, readSimRegistry } from "../../lib/disk-sims.mjs";

const AGENT_UDID = "11111111-2222-4333-8444-555555555501";
const AGENT2_UDID = "11111111-2222-4333-8444-555555555502";
const DEFAULT_UDID = "11111111-2222-4333-8444-555555555503";
const UNKNOWN_UDID = "11111111-2222-4333-8444-555555555504";
const NOW = 1_800_000_000_000;

function fixture(t, { devices, registry = {}, config = {}, ps = "", seatDir = null, seatRecord = null, devCheckout = null, brokenCwds = false, cardStatus } = {}) {
  const home = mkdtempSync(join(tmpdir(), "disk-sims-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const devicesDir = join(home, "Library", "Developer", "CoreSimulator", "Devices");
  for (const udid of Object.keys(devices)) {
    mkdirSync(join(devicesDir, udid, "data"), { recursive: true });
    writeFileSync(join(devicesDir, udid, "data", "blob.bin"), "x".repeat(1024 * udid.slice(-2).charCodeAt(0) % 7 + 16));
  }
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  if (Object.keys(config).length) writeFileSync(join(home, ".agent-bus", "config.json"), JSON.stringify(config));
  if (Object.keys(registry).length) writeFileSync(join(home, ".agent-bus", "simulators.json"), JSON.stringify(registry, null, 2));
  if (seatDir) mkdirSync(join(home, ".agent-bus", "worktrees", ...seatDir.split("/")), { recursive: true });
  if (devCheckout) mkdirSync(join(home, "development", devCheckout), { recursive: true });
  if (seatRecord) {
    mkdirSync(join(home, ".agent-bus", "seats"), { recursive: true });
    writeFileSync(join(home, ".agent-bus", "seats", `${seatRecord.project}-${seatRecord.seat}.runner.json`), JSON.stringify({ dir: join(home, ".agent-bus", "worktrees", seatRecord.project, seatRecord.seat) }));
  }
  const calls = [];
  const psFn = asFunction(ps);
  const psText = psFn ? psFn(home) : ps;
  const d = {
    fs, home, now: NOW, worktreesRoot: null, remove: (p, o) => { calls.push(["rm", p]); fs.rmSync(p, o); },
    cwds: brokenCwds ? () => { throw new Error("lsof returned no cwd list"); } : () => ["/"],
    cardStatus: cardStatus || (() => "done"),
    exec: (file, args) => {
      calls.push([file, ...args]);
      if (file === "xcrun") return { status: 0, stdout: JSON.stringify({ devices: { ios: Object.entries(devices).map(([udid, dev]) => {
        const row = { udid, name: dev.name, state: dev.state || "Shutdown", isAvailable: dev.isAvailable ?? true };
        if (dev.lastBootedAt) row.lastBootedAt = dev.lastBootedAt;
        return row;
      }) } }) };
      if (file === "ps") return { status: 0, stdout: psText };
      return { status: 1, stdout: "" };
    },
  };
  return { home, devicesDir, d, calls };
}

const idle = days => NOW - days * DAY;

test("a device without a record is reported with its size and never planned", t => {
  const { d } = fixture(t, { devices: { [UNKNOWN_UDID]: { name: "mystery" } } });
  const sims = scanSimulators(d);
  assert.equal(sims.plan.length, 0);
  assert.deepEqual(sims.reported.map(r => r.udid), [UNKNOWN_UDID]);
  assert.ok(sims.reported[0].bytes > 0, "reported with its size");
});

test("an agent-made device idle past the window with its card done is planned for deletion", t => {
  const { d } = fixture(t, {
    devices: { [AGENT_UDID]: { name: "c44-duo" } },
    registry: { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true } },
    seatDir: "codex-live",
  });
  const sims = scanSimulators(d);
  assert.deepEqual(sims.plan.map(p => [p.id, p.erase]), [[AGENT_UDID, false]]);
  assert.equal(sims.plan[0].owner, "codex-live:demo");
});

// A real session id is "seat:project"; a real runner line is
// "node …/crew-runner.mjs <seat> <worktree dir>". Anything less hid the bug where a live
// seat counted as gone because the id and the folder never matched.
const runnerLine = home => `123 1 node /home/agents/.agent-bus/worktrees/trantor/kimi-23/bin/crew-runner.mjs codex-live ${join(home, ".agent-bus", "worktrees", "asher", "codex-live")}`;

test("a live seat keeps the device: RELAY_SESSION id plus a real runner line", t => {
  const liveCard = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "asher", seat: "codex-live:asher", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: false } };
  const live = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry: liveCard, seatDir: "asher/codex-live", ps: runnerLine });
  assert.equal(scanSimulators(live.d).plan.length, 0);
  // A done card plans the device even while the seat is live ("card done OR seat gone"). What
  // must never happen is a live seat with an open card reading as gone.
  const doneCard = { [AGENT_UDID]: { ...liveCard[AGENT_UDID], cardDone: true } };
  const liveDone = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry: doneCard, seatDir: "asher/codex-live", ps: runnerLine });
  assert.deepEqual(scanSimulators(liveDone.d).plan.map(p => p.id), [AGENT_UDID]);
  // No runner line and no live process: the seat is gone, the done card's device is planned —
  // the worktree folder alone proves nothing.
  const gone = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry: doneCard, seatDir: "asher/codex-live", ps: "" });
  assert.deepEqual(scanSimulators(gone.d).plan.map(p => p.id), [AGENT_UDID]);
});

// #18980: a real runner line carries the main checkout (~/development/<project>), not the
// worktree. checkoutFor must resolve inside the scan's home: handed an empty env it reads the
// machine's real home, finds a checkout there that this scan cannot see, and reads a live seat
// as gone — the failure on the Mac with a real ~/development/asher.
const mainCheckoutLine = home => `123 1 node /home/agents/.agent-bus/worktrees/trantor/kimi-23/bin/crew-runner.mjs codex-live ${join(home, "development", "asher")}`;

test("a real runner line carries the main checkout, matched inside the scan's home", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "asher", seat: "codex-live:asher", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: false } };
  // The scan's home holds the main checkout and the runner line carries it: the seat is live.
  const live = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatDir: "asher/codex-live", devCheckout: "asher", ps: mainCheckoutLine });
  assert.equal(scanSimulators(live.d).plan.length, 0);
  // A runner line for the machine's real checkout, absent from the scan's home: the scan never
  // matches against folders it cannot see, so this seat reads as gone.
  const elsewhere = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatDir: "asher/codex-live", devCheckout: "asher", ps: `123 1 node /home/agents/.agent-bus/worktrees/trantor/kimi-23/bin/crew-runner.mjs codex-live /somebody/else/development/asher` });
  assert.deepEqual(scanSimulators(elsewhere.d).plan.map(p => p.id), [AGENT_UDID]);
});

test("use counts the newest of the record, simctl lastBootedAt and the device folder", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true } };
  // simctl lastBootedAt is newer than the record.
  const booted = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo", lastBootedAt: new Date(idle(0.5)).toISOString() } }, registry });
  assert.equal(scanSimulators(booted.d).plan.length, 0);
  // The data folder was touched after the record (xcodebuild ran without a gate boot).
  const touched = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry });
  utimesSync(join(touched.devicesDir, AGENT_UDID, "data", "blob.bin"), new Date(idle(0)), new Date(idle(0)));
  assert.equal(scanSimulators(touched.d).plan.length, 0);
});

test("no use readable anywhere keeps the device", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, cardDone: true } };
  const blind = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry });
  blind.d.fs = new Proxy(fs, { get: (target, key) => key === "statSync" ? (p) => { if (String(p).includes(AGENT_UDID)) throw new Error("no stat"); return fs.statSync(p); } : target[key] });
  const sims = scanSimulators(blind.d);
  assert.equal(sims.plan.length, 0);
  assert.match(sims.kept.map(k => k.reason).join("\n"), /no use/);
});

test("fresh use keeps the device; a booted device is never planned", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(0.5), cardDone: true } };
  const fresh = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry });
  assert.equal(scanSimulators(fresh.d).plan.length, 0);
  const bootedRegistry = { ...registry, [AGENT_UDID]: { ...registry[AGENT_UDID], lastUsedAt: idle(30) } };
  const booted = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo", state: "Booted" } }, registry: bootedRegistry });
  const sims = scanSimulators(booted.d);
  assert.equal(sims.plan.length, 0);
  assert.match(sims.kept[0].reason, /booted/);
});

test("a device a person made or uses is reported, never deleted or erased", t => {
  const used = { [DEFAULT_UDID]: { udid: DEFAULT_UDID, name: "iPhone 15", project: "demo", seat: "kimi-23", createdByAgent: false, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(8) } };
  const sims = scanSimulators(fixture(t, { devices: { [DEFAULT_UDID]: { name: "iPhone 15" } }, registry: used }).d);
  assert.equal(sims.plan.length, 0);
  assert.deepEqual(sims.reported.map(r => [r.udid, r.person]), [[DEFAULT_UDID, true]]);
  const recent = { [DEFAULT_UDID]: { ...used[DEFAULT_UDID], lastUsedAt: idle(5) } };
  const still = scanSimulators(fixture(t, { devices: { [DEFAULT_UDID]: { name: "iPhone 15" } }, registry: recent }).d);
  assert.equal(still.plan.length, 0);
  assert.deepEqual(still.reported.map(r => r.udid), [DEFAULT_UDID]);
  const untouched = { [DEFAULT_UDID]: { ...used[DEFAULT_UDID], usedByAgent: false, lastUsedAt: idle(40) } };
  const never = scanSimulators(fixture(t, { devices: { [DEFAULT_UDID]: { name: "iPhone 15" } }, registry: untouched }).d);
  assert.equal(never.plan.length, 0);
  assert.equal(never.reported.length, 0);
  assert.match(never.kept[0].reason, /never used by an agent/);
});

test("a done card in the registry is re-checked with the hub before deleting", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true } };
  // The hub still answers done: planned.
  const done = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, cardStatus: () => "done" });
  assert.deepEqual(scanSimulators(done.d).plan.map(p => p.id), [AGENT_UDID]);
  // The card was reopened: kept, even though the registry still says done.
  const reopened = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, cardStatus: () => "doing" }).d);
  assert.equal(reopened.plan.length, 0);
  assert.match(reopened.kept.map(k => k.reason).join("\n"), /hub says card 18900 is doing/);
  // No answer from the hub: kept, never a guess.
  const silent = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, cardStatus: () => null }).d);
  assert.equal(silent.plan.length, 0);
  assert.match(silent.kept.map(k => k.reason).join("\n"), /unanswered/);
});

test("the cleaning toggle and the days setting are honored", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true } };
  const off = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, config: { diskCleanSimulators: false } });
  assert.equal(scanSimulators(off.d).plan.length, 0);
  const longer = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, config: { diskSimulatorIdleDays: 10 } });
  assert.equal(scanSimulators(longer.d).plan.length, 0, "5 idle days stay inside a 10-day window");
});

test("removal re-checks the plan and deletes only the agent-made device", async t => {
  const registry = {
    [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: true },
    [DEFAULT_UDID]: { udid: DEFAULT_UDID, name: "iPhone 15", project: "demo", seat: "kimi-23", createdByAgent: false, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(9) },
  };
  const { d, calls } = fixture(t, {
    devices: { [AGENT_UDID]: { name: "c44-duo" }, [DEFAULT_UDID]: { name: "iPhone 15" } }, registry,
  });
  const sims = scanSimulators(d);
  assert.equal(sims.plan.length, 1);
  assert.deepEqual(sims.reported.map(r => r.udid), [DEFAULT_UDID]);
  const results = await runClean({ plan: sims.plan }, d);
  assert.deepEqual(results.map(r => r.ok), [true]);
  assert.ok(calls.some(c => c.join(" ") === `xcrun simctl delete ${AGENT_UDID}`), JSON.stringify(calls));
  assert.ok(!calls.some(c => c.includes("erase")), "a person-owned device is never erased");
});

test("recordSimulator merges sightings and createdByAgent is sticky", t => {
  const home = mkdtempSync(join(tmpdir(), "disk-sims-rec-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  recordSimulator({ fs, home, now: idle(9) }, { udid: AGENT2_UDID, name: "joe-duo", project: "demo", seat: "codex-live", card: 18901, createdByAgent: true });
  recordSimulator({ fs, home, now: idle(2) }, { udid: AGENT2_UDID, name: "joe-duo" });
  const row = readSimRegistry(fs, home)[AGENT2_UDID];
  assert.equal(row.createdByAgent, true, "a later use sighting does not clear the create record");
  assert.equal(row.createdAt, idle(9));
  assert.equal(row.lastUsedAt, idle(2));
  assert.equal(row.card, 18901);
  assert.equal(row.project, "demo");
  recordSimulator({ fs, home, now: idle(1) }, { udid: "not-a-udid", name: "junk" });
  assert.equal(readSimRegistry(fs, home)["not-a-udid"], undefined);
});

test("a new card using a device clears the old card's done mark", t => {
  const home = mkdtempSync(join(tmpdir(), "disk-sims-card-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  recordSimulator({ fs, home, now: idle(9) }, { udid: AGENT_UDID, name: "a", project: "demo", seat: "s1:demo", card: 18900, createdByAgent: true });
  assert.equal(markCardSimulators({ fs, home }, 18900), 1);
  assert.equal(readSimRegistry(fs, home)[AGENT_UDID].cardDone, true);
  // The device is used for another card: the stale done mark must not outlive it.
  recordSimulator({ fs, home, now: idle(1) }, { udid: AGENT_UDID, name: "a", project: "demo", seat: "s1:demo", card: 18902 });
  const row = readSimRegistry(fs, home)[AGENT_UDID];
  assert.equal(row.card, 18902);
  assert.notEqual(row.cardDone, true, "a new card resets cardDone");
  // A bare use sighting without a card leaves the mark alone.
  recordSimulator({ fs, home, now: idle(0) }, { udid: AGENT_UDID, name: "a" });
  assert.equal(readSimRegistry(fs, home)[AGENT_UDID].card, 18902);
});

test("markCardSimulators marks only that card's rows", t => {
  const home = mkdtempSync(join(tmpdir(), "disk-sims-mark-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".agent-bus"), { recursive: true });
  recordSimulator({ fs, home, now: idle(9) }, { udid: AGENT_UDID, name: "a", project: "demo", seat: "s1", card: 18900, createdByAgent: true });
  recordSimulator({ fs, home, now: idle(9) }, { udid: AGENT2_UDID, name: "b", project: "demo", seat: "s2", card: 18901, createdByAgent: true });
  assert.equal(markCardSimulators({ fs, home }, 18900), 1);
  const registry = readSimRegistry(fs, home);
  assert.equal(registry[AGENT_UDID].cardDone, true);
  assert.notEqual(registry[AGENT2_UDID].cardDone, true);
  assert.equal(markCardSimulators({ fs, home }, 18900), 0, "second mark is a no-op");
});

// Round 3.3: seatGone must actually say gone. A removed worktree is judged by the runner check
// alone — no process can sit in a folder that is gone, so an unreadable cwd list must not veto
// the verdict. A runner alive keeps the seat even without a folder; a readable ps with no runner
// and a seats record on disk means the seat is gone.
test("round 3.3: a removed worktree with no live runner is gone even when lsof cannot be read", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live:demo", createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5) } };
  // The seat ran once (its runner record survives), the folder was removed, ps is readable and
  // empty, and the cwd list cannot be read at all.
  const gone = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatRecord: { project: "demo", seat: "codex-live" }, brokenCwds: true });
  assert.deepEqual(scanSimulators(gone.d).plan.map(p => p.id), [AGENT_UDID]);
});

test("round 3.3: a live folder with an unreadable cwd list still fails closed", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live:demo", createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5) } };
  const blind = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatDir: "demo/codex-live", brokenCwds: true });
  const sims = scanSimulators(blind.d);
  assert.equal(sims.plan.length, 0);
  assert.match(sims.kept.map(k => k.reason).join("\n"), /cannot read process cwd list/);
});

test("round 3.3: a folder removed but a runner alive keeps the seat", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "asher", seat: "codex-live:asher", createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5) } };
  // No worktree folder, but the runner line is alive — the device stays.
  const alive = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatRecord: { project: "asher", seat: "codex-live" }, ps: runnerLine });
  assert.equal(scanSimulators(alive.d).plan.length, 0);
});

// Round 3.2: which states count. done always counts; testing, blocked and failed count only when
// the device sat unused for a whole week (our cards stand in testing for weeks); todo and doing
// keep; and no answer keeps.
test("round 3.2: testing, blocked and failed count only after a week of disuse; todo and doing keep", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live:demo", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(8), cardDone: true } };
  // Standing in testing with the device used 3 days ago: keep.
  const recent = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry: { [AGENT_UDID]: { ...registry[AGENT_UDID], lastUsedAt: idle(3) } }, cardStatus: () => "testing" }).d);
  assert.equal(recent.plan.length, 0);
  assert.match(recent.kept.map(k => k.reason).join("\n"), /testing.*7 days|used within 7 days/);
  // A week of disuse under a stalled card: plan (testing, blocked, failed all count).
  for (const state of ["testing", "blocked", "failed"]) {
    const sims = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, cardStatus: () => state }).d);
    assert.deepEqual(sims.plan.map(p => p.id), [AGENT_UDID], state);
  }
  // todo and doing keep, however idle the device is.
  for (const state of ["todo", "doing"]) {
    const sims = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, cardStatus: () => state }).d);
    assert.equal(sims.plan.length, 0, state);
    assert.match(sims.kept.map(k => k.reason).join("\n"), new RegExp(`hub says card 18900 is ${state}`));
  }
});

// Round 3.4: a session that is not a seat — "studio-mac:asher" — has no worktree and no seats
// record. Only the card decides for it; without a card it is reported, never deleted.
test("round 3.4: a non-seat session is decided by its card alone; without a card it is only reported", t => {
  const noCard = { [AGENT_UDID]: { udid: AGENT_UDID, name: "orchestrator duo", project: "asher", seat: "studio-mac:asher", createdByAgent: true, usedByAgent: true, createdAt: idle(40), lastUsedAt: idle(30) } };
  const sims = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "orchestrator duo" } }, registry: noCard }).d);
  assert.equal(sims.plan.length, 0, "an orchestrator device without a card is never deleted");
  assert.deepEqual(sims.reported.map(r => [r.udid, r.reportOnly]), [[AGENT_UDID, true]]);
  // With a card, only the card decides: done plans even though no seat exists…
  const withCard = { [AGENT_UDID]: { ...noCard[AGENT_UDID], card: 18900, cardDone: true } };
  const done = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "orchestrator duo" } }, registry: withCard, cardStatus: () => "done" }).d);
  assert.deepEqual(done.plan.map(p => p.id), [AGENT_UDID]);
  // …and an open card keeps it.
  const open = scanSimulators(fixture(t, { devices: { [AGENT_UDID]: { name: "orchestrator duo" } }, registry: withCard, cardStatus: () => "doing" }).d);
  assert.equal(open.plan.length, 0);
});

// Round 3.5: when the seat is gone, the card doesn't have to answer — the hub is not even asked.
test("round 3.5: a gone seat needs no card answer", t => {
  const registry = { [AGENT_UDID]: { udid: AGENT_UDID, name: "c44-duo", project: "demo", seat: "codex-live:demo", card: 18900, createdByAgent: true, usedByAgent: true, createdAt: idle(20), lastUsedAt: idle(5), cardDone: false } };
  const asked = [];
  const gone = fixture(t, { devices: { [AGENT_UDID]: { name: "c44-duo" } }, registry, seatDir: "demo/codex-live", cardStatus: (project, card) => { asked.push([project, card]); return "doing"; } });
  assert.deepEqual(scanSimulators(gone.d).plan.map(p => p.id), [AGENT_UDID]);
  assert.deepEqual(asked, [], "the hub is not asked when the seat is gone");
});
