#!/usr/bin/env node
// #19113: the machine keeper — states in words (free/busy/full/refused/away), hysteresis so the
// state does not flicker, memory a machine cannot report reads unknown and never full, placement
// with reservations that count under parallel starts, and the /machines/place route on an
// enforce hub. Pure part runs on fixed clocks; the hub part shortens the stale window via env.
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { generate, signRequest } from "../../lib/identity.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import {
  KEEPER_FULL_LOAD_PCT, KEEPER_RESERVATION_MS, KEEPER_HISTORY_KEEP_MS,
  assessMachine, memoryReading, normalizeNeeds, refusalReason,
  feedKeeperRow, keeperHistory, placeWork, reportReservation, resetKeeperForTest,
  restoreKeeperMode, routeMachineKeeper,
} from "../../hub/machine-keeper.mjs";

const GiB = 2 ** 30;
const MIN = 60 * 1000;

// A beat row shaped like machineHealthRows serves, at t=0.
const beat = (machine, over = {}) => ({
  machine, cpuPct: 20, memUsed: 8 * GiB, memTotal: 32 * GiB, cores: 8,
  memPressurePct: 25, swapUsed: 0, swapTotal: 4 * GiB, diskFree: 200 * GiB, diskTotal: 500 * GiB,
  ts: 0, ...over,
});

const free = { drains: new Map(), records: new Map() };

test("a fresh calm machine reads free", () => {
  const a = assessMachine(beat("box"), { nowMs: 10_000, ...free });
  assert.equal(a.state, "free");
});

test("the drill: a full Mac, a free hub host, a low-disk Joe — placement takes hub-host", () => {
  resetKeeperForTest();
  const rows = [
    beat("this-mac", { diskFree: 18 * GiB, diskTotal: 500 * GiB }),                       // 3.6%: under the floor
    beat("hub-host", { cpuPct: 10 }),
    beat("joes-mac", { diskFree: 21 * GiB, diskTotal: 500 * GiB, cpuPct: 15 }),           // 4.2%: low disk
  ];
  const answer = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 10_000, rows });
  assert.equal(answer.placements.length, 1);
  assert.equal(answer.placements[0].machine, "hub-host");
  assert.ok(answer.placements[0].reservation.id);
  const mac = answer.machines.find(m => m.machine === "this-mac");
  assert.equal(mac.state, "full");
  assert.match(mac.reason, /disk/);
  const joe = answer.machines.find(m => m.machine === "joes-mac");
  assert.equal(joe.state, "full");
});

test("with every machine full, placement says none with a reason, nothing lands anywhere", () => {
  resetKeeperForTest();
  const rows = [
    beat("this-mac", { diskFree: 18 * GiB, diskTotal: 500 * GiB }),
    beat("hub-host", { cpuPct: 500 }),
  ];
  const answer = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 10_000, rows });
  assert.equal(answer.none, true);
  assert.equal(answer.placements.length, 0);
  assert.ok(answer.machines.every(m => m.state === "full"));
  assert.ok(answer.machines.every(m => m.reason));
});

test("flicker: busy enters after 2 minutes and leaves only after 5", () => {
  resetKeeperForTest();
  const loaded = ms => beat("box", { cpuPct: 85, ts: ms });
  const calm = ms => beat("box", { cpuPct: 5, ts: ms });
  // 40 seconds of load: still free.
  feedKeeperRow(loaded(40_000), 40_000);
  assert.equal(assessMachine(loaded(40_000), { nowMs: 40_000 }).state, "free");
  // Two minutes of load, sampled every 40s: busy.
  feedKeeperRow(loaded(80_000), 80_000);
  feedKeeperRow(loaded(120_000), 120_000);
  feedKeeperRow(loaded(160_000), 160_000);
  assert.equal(assessMachine(loaded(160_000), { nowMs: 160_000 }).state, "busy");
  // Three minutes of calm: still busy (leaves only after 5).
  feedKeeperRow(calm(340_000), 340_000);
  assert.equal(assessMachine(calm(340_000), { nowMs: 340_000 }).state, "busy");
  // Five minutes of calm: free again.
  feedKeeperRow(calm(640_000), 640_000);
  assert.equal(assessMachine(calm(640_000), { nowMs: 640_000 }).state, "free");
});

test("a busy machine becomes free again after 5 calm minutes, beat by 30-second beat", () => {
  resetKeeperForTest();
  const loaded = ms => beat("box", { cpuPct: 90, ts: ms });
  const calm = ms => beat("box", { cpuPct: 2, ts: ms });
  // Three minutes of load at 30-second beats: busy.
  for (let t = 0; t <= 3 * MIN; t += 30_000) feedKeeperRow(loaded(t), t);
  assert.equal(assessMachine(loaded(3 * MIN), { nowMs: 3 * MIN }).state, "busy");
  // A day at 2% load, still sampled every 30 seconds as the mirror really beats: free after 5
  // calm minutes and a run gets the machine again. (Regression: calm time was zeroed at every
  // beat, so a machine stayed busy until the hub restarted.)
  let state = "busy";
  for (let t = 3 * MIN + 30_000; t <= 24 * 60 * MIN; t += 30_000) {
    feedKeeperRow(calm(t), t);
    state = assessMachine(calm(t), { nowMs: t }).state;
  }
  assert.equal(state, "free");
  const answer = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 24 * 60 * MIN, rows: [calm(24 * 60 * MIN)] });
  assert.equal(answer.none, false);
  assert.equal(answer.placements[0].machine, "box");
});

test("full is instant: no two-minute grace on a disk or memory floor", () => {
  const disk = assessMachine(beat("box", { diskFree: 10 * GiB, diskTotal: 500 * GiB }), { nowMs: 1000, ...free });
  assert.equal(disk.state, "full");
  const mem = assessMachine(beat("box", { memPressurePct: 97 }), { nowMs: 1000, ...free });
  assert.equal(mem.state, "full");
  const swap = assessMachine(beat("box", { swapUsed: 3.9 * GiB, swapTotal: 4 * GiB }), { nowMs: 1000, ...free });
  assert.equal(swap.state, "full");
  const load = assessMachine(beat("box", { cpuPct: KEEPER_FULL_LOAD_PCT + 10 }), { nowMs: 1000, ...free });
  assert.equal(load.state, "full");
});

test("a machine that cannot report memory reads unknown, never full on memory", () => {
  const reading = memoryReading(beat("box", { memPressurePct: null }));
  assert.equal(reading.known, false);
  const a = assessMachine(beat("box", { memPressurePct: null, swapUsed: null, swapTotal: null }), { nowMs: 1000, ...free });
  assert.equal(a.state, "free");
});

test("away: a stale or never-seen machine says so", () => {
  const stale = assessMachine(beat("box", { ts: -10 * MIN }), { nowMs: 0, staleMs: 90_000, ...free });
  assert.equal(stale.state, "away");
  assert.match(stale.reason, /no heartbeat/);
  const never = assessMachine(null, { nowMs: 0, ...free });
  assert.equal(never.state, "away");
});

test("refused: a drain and a needs mismatch both carry the reason", () => {
  resetKeeperForTest();
  const drains = new Map([["box", "operator is compiling there"]]);
  const drained = assessMachine(beat("box"), { nowMs: 1000, drains, records: new Map() });
  assert.equal(drained.state, "refused");
  assert.match(drained.reason, /compiling/);
  assert.equal(refusalReason(beat("box", { cores: 8 }), normalizeNeeds({ cores: 16 })), "8 cores, needs 16");
  assert.equal(refusalReason(beat("box", { platform: "linux" }), normalizeNeeds({ os: "darwin" })), "runs linux, needs darwin");
  assert.equal(refusalReason(beat("box", { platform: "" }), normalizeNeeds({ os: "darwin" })), "");
  assert.equal(refusalReason(beat("box", { memTotal: 32 * GiB }), normalizeNeeds({ memGb: 64 })), "32 GiB memory, needs 64");
  assert.equal(refusalReason(beat("box", { diskFree: 100 * GiB }), normalizeNeeds({ diskGb: 200 })), "100.0 GiB disk free, needs 200");
  assert.equal(refusalReason(beat("box"), normalizeNeeds({ cores: 8 })), "");
});

test("two starts in the same second do not both take the last free slot", () => {
  resetKeeperForTest();
  // One small machine: 2 cores -> exactly one slot.
  const small = [beat("small", { cores: 2 }), beat("big", { cores: 8, cpuPct: 60 })];
  const first = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 1000, rows: small });
  assert.equal(first.placements[0].machine, "small");
  const second = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 1000, rows: small });
  assert.notEqual(second.placements[0]?.machine, "small");
  assert.equal(second.placements[0].machine, "big");   // busy beats nothing
});

test("a busy machine takes a seat but no heavy run; full takes nothing", () => {
  resetKeeperForTest();
  // Load 85 for over 2 minutes makes "box" busy.
  const loaded = ms => beat("box", { cpuPct: 85, ts: ms });
  feedKeeperRow(loaded(0), 0);
  feedKeeperRow(loaded(60_000), 60_000);
  feedKeeperRow(loaded(130_000), 130_000);
  assert.equal(assessMachine(loaded(130_000), { nowMs: 130_000 }).state, "busy");
  const seat = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 130_000, rows: [loaded(130_000)] });
  assert.equal(seat.placements[0].machine, "box");
  assert.match(seat.placements[0].reason, /busy/);
  // The same busy machine takes no heavy run, even with slots left.
  const run = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 130_000, rows: [loaded(130_000)] });
  assert.equal(run.none, true);
  assert.equal(run.machines[0].state, "busy");
});

test("the request names the agent for a seat; the reservation keeps it", () => {
  resetKeeperForTest();
  const store = new Map();
  const answer = placeWork({ project: "demo", kind: "seat", count: 1, agent: "kimi", nowMs: 1000, rows: [beat("box")], reservations: store });
  assert.equal(answer.placements[0].reservation.id.length > 8, true);
  const kept = [...store.values()][0];
  assert.equal(kept.agent, "kimi");
  assert.equal(kept.kind, "seat");
});

test("a reservation expires after 10 minutes and a report ends it early", () => {
  resetKeeperForTest();
  const rows = ms => [beat("box", { ts: ms })];
  const small = ms => [beat("box", { cores: 2, ts: ms })];
  const a = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 0, rows: rows(0) });
  // Slot still taken just before the TTL (one slot on the 2-core box, one reservation holds it)…
  const before = placeWork({ project: "demo", kind: "run", count: 1, nowMs: KEEPER_RESERVATION_MS - 1, rows: small(KEEPER_RESERVATION_MS - 1) });
  assert.equal(before.none, true);
  assert.equal(before.machines[0].taken, 1);
  // …gone after it.
  const after = placeWork({ project: "demo", kind: "run", count: 1, nowMs: KEEPER_RESERVATION_MS + 1, rows: small(KEEPER_RESERVATION_MS + 1) });
  assert.equal(after.none, false);
  // The new reservation holds the slot, a report ends it at once, and only its own project may.
  const rid = after.placements[0].reservation.id;
  const hold = placeWork({ project: "demo", kind: "run", count: 1, nowMs: KEEPER_RESERVATION_MS + 2, rows: small(KEEPER_RESERVATION_MS + 2) });
  assert.equal(hold.none, true);
  const wrong = reportReservation(rid, "other", KEEPER_RESERVATION_MS + 3);
  assert.equal(wrong.ok, false);
  const noProject = reportReservation(rid, "", KEEPER_RESERVATION_MS + 3);
  assert.equal(noProject.ok, false, "a report without a project ends no slot");
  const right = reportReservation(rid, "demo", KEEPER_RESERVATION_MS + 3);
  assert.equal(right.ok, true);
  const again = placeWork({ project: "demo", kind: "run", count: 1, nowMs: KEEPER_RESERVATION_MS + 4, rows: small(KEEPER_RESERVATION_MS + 4) });
  assert.equal(again.none, false);
});

// #19113, faults 12+14 of #19196: a seat on the bus occupies its machine's slot even after its
// reservation reported in (the keeper counts live peers per host, so shared computers share
// seats); asked from a two-account computer, the beat's own host name wins over the client's
// route strings, whose fallback counts the asking account twice.
test("two accounts on one computer count once, from the beats' own host name", () => {
  resetKeeperForTest();
  const rows = [beat("box", { cores: 2, host: "box-computer" }), beat("box-agents", { cores: 2, host: "box-computer" })];
  const first = placeWork({ project: "d", kind: "seat", count: 1, nowMs: 0, rows });
  assert.equal(first.placements[0]?.machine, "box");
  assert.equal(first.none, false);
  const second = placeWork({ project: "d", kind: "seat", count: 1, nowMs: 1000, rows });
  assert.equal(second.placements.length, 0, "one 1-slot computer gives one seat, whatever the account that asks");
  assert.equal(second.none, true);
  assert.match(second.machines.find(m => m.machine === "box-agents").reason, /its one slot|runs there/);
  // The client's route map still applies where a beat says nothing (older CLIs).
  resetKeeperForTest();
  const oldRows = [beat("box", { cores: 2 }), beat("box-agents", { cores: 2 })];
  const old = placeWork({ project: "d", kind: "seat", count: 1, nowMs: 0, rows: oldRows, hosts: { "box-agents": "box" } });
  assert.equal(old.machines.find(m => m.machine === "box-agents").left, 0, "a shared host via the route map still merges");
});

test("a running seat counts as a taken slot, from the peers the hub knows", () => {
  resetKeeperForTest();
  const rows = [beat("one-slot", { cores: 2 }), beat("wide", { cores: 8 })];
  const peers = { "codex:demo": { machine: "one-slot", lastSeen: 1000, kind: "agent", status: "working on a card" } };
  const first = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 2000, rows, knowledge: { peers } });
  assert.equal(first.placements[0].machine, "wide", "the one-slot machine already has a seat running");
  assert.equal(first.none, false);
  const listed = first.machines.find(m => m.machine === "one-slot");
  assert.equal(listed.left, 0);
  assert.match(listed.reason, /codex:demo runs there/);
  // A second seat on the same host fills another slot; an orchestrator or a stale peer counts not.
  const two = placeWork({ project: "demo", kind: "seat", count: 2, nowMs: 3000, rows: [beat("s1", { cores: 4 }), beat("s2", { cores: 4 })],
    knowledge: { peers: {
      "glm:demo": { machine: "s1", lastSeen: 3000, kind: "agent" },
      "glm-2:demo": { machine: "s1", lastSeen: 3000, kind: "agent" },
      "lead:demo": { machine: "s2", lastSeen: 3000, kind: "orch" },
      "old:demo": { machine: "s2", lastSeen: 3000 - 31 * 60 * 1000, kind: "agent" },
    } } });
  assert.deepEqual(two.placements.map(p => p.machine), ["s2", "s2"], "s1's two seats are running; an orchestrator and a stale peer take no slot");
  assert.equal(two.none, false);
});

// #19113, fault 11 of #19196: one ask counts more than one seat — the loop visited each host once,
// so count 5 on two 16-slot machines gave 2 placements and none:true.
test("one ask for several seats fills every machine's slots, spreading one per pass", () => {
  resetKeeperForTest();
  const rows = [beat("a", { cores: 32 }), beat("b", { cores: 32 })];   // 16 slots each
  const answer = placeWork({ project: "demo", kind: "seat", count: 5, nowMs: 1000, rows });
  assert.equal(answer.placements.length, 5);
  assert.equal(answer.none, false);
  assert.deepEqual(answer.placements.map(p => p.machine), ["a", "b", "a", "b", "a"]);
  // One slot on each of two machines, two seats: one per machine.
  resetKeeperForTest();
  const oneEach = placeWork({ project: "demo", kind: "seat", count: 2, nowMs: 2000, rows: [beat("a", { cores: 2 }), beat("b", { cores: 2 })] });
  assert.deepEqual(oneEach.placements.map(p => p.machine), ["a", "b"]);
  assert.equal(oneEach.none, false);
});

test("ten starts for three slots spread, then say none", () => {
  resetKeeperForTest();
  const rows = [beat("a", { cores: 4 }), beat("b", { cores: 2 }), beat("c", { cores: 2 })];
  const got = [];
  for (let i = 0; i < 10; i++) {
    const answer = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 5000, rows });
    got.push(answer.placements[0]?.machine ?? null);
  }
  assert.deepEqual(got.filter(Boolean).sort(), ["a", "a", "b", "c"]);
  assert.equal(got.filter(g => g == null).length, 6);
});

test("history: a point every 5 minutes, kept 48 hours", () => {
  resetKeeperForTest();
  const row = beat("box");
  let t = 0;
  for (let i = 0; i < 30; i++) { feedKeeperRow({ ...row, cpuPct: 20 + i }, t); t += MIN; }
  const history = keeperHistory("box");
  // 30 one-minute feeds -> one point per 5 minutes.
  assert.equal(history.length, 6);
  assert.equal(history[0].loadPct, 20);
  assert.equal(history.at(-1).loadPct, 45);
  // Past 48 hours the points fall off.
  feedKeeperRow({ ...row, cpuPct: 99 }, KEEPER_HISTORY_KEEP_MS + 31 * MIN);
  assert.ok(keeperHistory("box").every(p => p.ts > KEEPER_HISTORY_KEEP_MS));
});

test("the configured machine is a preference: first while placeable, then the next good machine", () => {
  resetKeeperForTest();
  const rows = [beat("fast", { cpuPct: 30 }), beat("calm", { cpuPct: 10 })];
  // Without a preference the calmer machine wins.
  const plain = placeWork({ project: "demo", kind: "seat", count: 1, nowMs: 1000, rows });
  assert.equal(plain.placements[0].machine, "calm");
  // The preference wins even though it is the busier one.
  const preferred = placeWork({ project: "demo", kind: "seat", count: 1, prefer: "fast", nowMs: 2000, rows });
  assert.equal(preferred.placements[0].machine, "fast");
  // A refused preference takes the next good machine.
  const refused = [beat("fast", { diskFree: 18 * GiB, diskTotal: 500 * GiB }), beat("calm")];
  const next = placeWork({ project: "demo", kind: "seat", count: 1, prefer: "fast", nowMs: 3000, rows: refused });
  assert.equal(next.placements[0].machine, "calm");
});

test("two accounts on one computer share its slots", () => {
  resetKeeperForTest();
  const store = new Map();
  // One computer, two accounts, 4 cores each: 2 slots for the computer, not 4.
  const rows = [beat("buildbox", { cores: 4 }), beat("buildbox-b", { cores: 4 })];
  const hosts = { buildbox: "buildbox", "buildbox-b": "buildbox" };
  const first = placeWork({ project: "demo", kind: "seat", count: 1, hosts, nowMs: 1000, rows, reservations: store });
  assert.equal(first.placements.length, 1);
  assert.equal(first.placements[0].machine, "buildbox");
  const second = placeWork({ project: "demo", kind: "seat", count: 1, hosts, nowMs: 1000, rows, reservations: store });
  assert.equal(second.placements.length, 1);
  assert.equal(second.placements[0].machine, "buildbox-b", "the second account of the same computer");
  const third = placeWork({ project: "demo", kind: "seat", count: 1, hosts, nowMs: 1000, rows, reservations: store });
  assert.equal(third.none, true, "the computer is full whatever the account name");
  assert.equal(third.machines.find(m => m.machine === "buildbox-b").left, 0);
});

test("a machine the keeper was told refused is not offered again; a failure report frees the slot at once", () => {
  resetKeeperForTest();
  const rows = ms => [beat("box", { cores: 2, ts: ms }), beat("spare", { ts: ms })];
  const first = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 0, rows: rows(0) });
  const rid = first.placements[0].reservation.id;
  // The job refused box: a failure report gives the one slot back at once.
  const back = reportReservation(rid, "demo", 1000, { failed: true });
  assert.equal(back.ok, true);
  assert.equal(back.failed, true);
  assert.equal(back.machine, "box");
  resetKeeperForTest();
  // Asking with the tried machine excluded takes the next one and still lists the tried one.
  const skip = placeWork({ project: "demo", kind: "run", count: 1, exclude: ["box"], nowMs: 3000, rows: rows(3000) });
  assert.equal(skip.placements[0].machine, "spare");
  assert.equal(skip.machines.find(m => m.machine === "box").excluded, true);
  // And the slot the exclusion freed counts again on the next plain ask.
  const backIn = placeWork({ project: "demo", kind: "run", count: 1, nowMs: 4000, rows: rows(4000) });
  assert.equal(backIn.placements[0].machine, "box");
});

test("a machine without a usable sign-in for the asked agent is refused with the reason; unknown stays allowed", () => {
  resetKeeperForTest();
  const rows = [beat("buildbox-b"), beat("fresh-box")];
  const knowledgeFor = balances => ({ balances, peers: {} });
  // The posted profile says the machine has no kimi sign-in at all.
  const noSetup = placeWork({ project: "demo", kind: "seat", count: 1, agent: "kimi", nowMs: 1000, rows,
    knowledge: knowledgeFor({ "buildbox-b": { ts: 1000, entries: [], profile: { glm: {}, deepseek: {} } } }) });
  const refused = noSetup.machines.find(m => m.machine === "buildbox-b");
  assert.equal(refused.state, "refused");
  assert.match(refused.reason, /kimi is not signed in there/);
  assert.equal(noSetup.placements[0].machine, "fresh-box", "the machine with no knowledge stays allowed");
  // A present but unusable entry (glm answers to zhipu, too) refuses with the label.
  const unusable = placeWork({ project: "demo", kind: "seat", count: 1, agent: "glm", nowMs: 1000, rows: [beat("buildbox-b")],
    knowledge: knowledgeFor({ "buildbox-b": { ts: 1000, entries: [{ provider: "zhipu", label: "GLM", ok: false }], profile: { zhipu: {} } } }) });
  assert.match(unusable.machines[0].reason, /GLM sign-in there is not usable/);
  // A live seat row parked for auth on that machine refuses, too.
  const peers = { "glm:demo": { machine: "fresh-box", llm: "glm (z.ai)", status: "parked (auth)", lastSeen: 1000 } };
  const parked = placeWork({ project: "demo", kind: "seat", count: 1, agent: "glm", nowMs: 1000, rows: [beat("fresh-box")],
    knowledge: { balances: {}, peers } });
  assert.equal(parked.machines[0].state, "refused");
  assert.match(parked.machines[0].reason, /parked there for an unusable sign-in/);
  // No snapshot and no seat row: allowed, never refused on a guess.
  const unknown = placeWork({ project: "demo", kind: "seat", count: 1, agent: "kimi", nowMs: 1000, rows: [beat("fresh-box")], knowledge: {} });
  assert.equal(unknown.machines[0].state, "free");
});

test("sign-in knowledge: a working seat's words never refuse, and a live balance entry beats the profile list", () => {
  resetKeeperForTest();
  // A seat on the machine, working on an auth page, is not parked for sign-in trouble.
  const working = { "codex:demo": { machine: "box-a", llm: "codex", status: "fixing the auth page", lastSeen: 1000 } };
  const busySeat = placeWork({ project: "demo", kind: "seat", count: 1, agent: "codex", nowMs: 1000, rows: [beat("box-a")],
    knowledge: { balances: {}, peers: working } });
  assert.equal(busySeat.machines[0].state, "free", "a busy seat working on auth is not a sign-in refusal");
  // A seat genuinely parked for auth still refuses.
  const parked = { "codex:demo": { machine: "box-a", llm: "codex", status: "parked (auth)", lastSeen: 1000 } };
  const parkedSeat = placeWork({ project: "demo", kind: "seat", count: 1, agent: "codex", nowMs: 1000, rows: [beat("box-a")],
    knowledge: { balances: {}, peers: parked } });
  assert.equal(parkedSeat.machines[0].state, "refused");
  // The configured profile names only kimi, but the balance row says codex is usable there.
  const balance = { "box-b": { ts: 1000, entries: [{ provider: "codex", label: "Codex", ok: true }], profile: { kimi: {} } } };
  const entryWins = placeWork({ project: "demo", kind: "seat", count: 1, agent: "codex", nowMs: 1000, rows: [beat("box-b")],
    knowledge: { balances: balance, peers: {} } });
  assert.equal(entryWins.machines[0].state, "free", "a usable balance entry beats the profile list");
  // And the profile list still refuses an agent with no entry at all.
  const profileOnly = placeWork({ project: "demo", kind: "seat", count: 1, agent: "glm", nowMs: 1000, rows: [beat("box-b")],
    knowledge: { balances: balance, peers: {} } });
  assert.equal(profileOnly.machines[0].state, "refused");
  assert.match(profileOnly.machines[0].reason, /glm is not signed in there/);
});

// ---------------------------------------------------------------------------
// On an enforce hub: the route, its auth, and the drill end to end
// ---------------------------------------------------------------------------

async function sFetch(base, id, method, path, bodyObj) {
  const body = bodyObj === undefined ? undefined : JSON.stringify(bodyObj);
  const hdrs = signRequest({ pubkey: id.pubkey, privkey: id.privkey }, { method, path, body });
  const r = await fetch(base + path, { method, headers: { "content-type": "application/json", ...hdrs }, body });
  let json = {}; try { json = await r.json(); } catch { }
  return { status: r.status, json };
}

test("hub: POST /machines/place answers the drill, counts reservations, and honours scope", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = {
    AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_OVERSEER_TICK_MS: "600000",
    RELAY_HEALTH_STALE_MS: "400",
  };
  const hub = await startTestHub({ ticks: true, dir, env });
  try {
    const base = hub.base;
    const owner = generate();
    const seat = generate();
    const reader = generate();
    await sFetch(base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    const invS = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "write" }], ttlSec: 60, kind: "agent" });
    await sFetch(base, seat, "POST", "/enroll", { token: invS.json.token || "", name: "glm:projA", kind: "agent" });
    const invR = await sFetch(base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "read" }], ttlSec: 60, kind: "human" });
    await sFetch(base, reader, "POST", "/enroll", { token: invR.json.token || "", name: "watcher", kind: "human" });

    const macBeat = { machine: "this-mac", cpuPct: 20, memUsed: 8 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 18 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
    const hubHostBeat = { machine: "hub-host", cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 300 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
    const joeBeat = { machine: "joes-mac", cpuPct: 15, memUsed: 8 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 21 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
    for (const b of [macBeat, hubHostBeat, joeBeat]) {
      const r = await sFetch(base, seat, "POST", "/machines/health", b);
      assert.equal(r.status, 200, JSON.stringify(r.json));
    }

    let r = await sFetch(base, owner, "POST", "/machines/keeper/mode", { mode: "on" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await sFetch(base, reader, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(r.status, 403, "a read-only key cannot place");
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.placements[0].machine, "hub-host", "the full Mac and low-disk Joe are skipped");
    assert.equal(r.json.none, false);
    assert.equal(r.json.machines.find(m => m.machine === "this-mac").state, "full");
    assert.match(r.json.machines.find(m => m.machine === "joes-mac").reason, /disk/);
    assert.ok(Number.isFinite(r.json.reservationMs));

    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "nope", count: 1 });
    assert.equal(r.status, 400);
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 99 });
    assert.equal(r.status, 400);

    // The reservation counts: hub-host now has 1 of 4 slots taken; a second seat lands there too.
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(r.json.placements[0].machine, "hub-host");
    // The job reports in: the reservation ends at once.
    r = await sFetch(base, seat, "POST", "/machines/place/report", { project: "projA", id: r.json.placements[0].reservation.id });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    r = await sFetch(base, seat, "POST", "/machines/place/report", { project: "projA", id: "missing" });
    assert.equal(r.status, 404);
    // A failure report ends the reservation too, flagged: the slot is given back, not held.
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    const failedId = r.json.placements[0].reservation.id;
    r = await sFetch(base, seat, "POST", "/machines/place/report", { project: "projA", id: failedId, failed: true, reason: "signed out" });
    assert.equal(r.status, 200);
    assert.equal(r.json.failed, true);

    // prefer / exclude / hosts pass through: a second account on the full Mac's host, preferred.
    const twinBeat = { machine: "this-mac-b", cpuPct: 15, memUsed: 8 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 18 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
    const spareBeat = { machine: "spare-host", cpuPct: 5, memUsed: 2 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 400 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
    for (const b of [twinBeat, spareBeat]) {
      const br = await sFetch(base, seat, "POST", "/machines/health", b);
      assert.equal(br.status, 200, JSON.stringify(br.json));
    }
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1,
      prefer: "this-mac-b", hosts: { "this-mac-b": "this-mac", "this-mac": "this-mac" } });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.placements[0].machine, "spare-host");
    assert.ok(!r.json.placements.some(p => p.machine.startsWith("this-mac")), "both accounts of the full computer give no slot, whatever the preference");
    // A preference for a placeable machine wins over the busier free one; exclude drops both.
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, prefer: "spare-host" });
    assert.equal(r.json.placements[0].machine, "spare-host", "the configured machine counts when it is free");
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, exclude: ["spare-host", "hub-host"] });
    assert.equal(r.json.placements.length, 0);
    assert.equal(r.json.machines.find(m => m.machine === "spare-host").excluded, true);
    // Unknown fields never break an old client's call.
    r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, prefer: "!!!", exclude: ["also bad!", 7], hosts: { "not a label": "nope" } });
    assert.equal(r.status, 200);
    assert.equal(r.json.placements[0].machine, "spare-host");
    // The view: states in words.
    r = await sFetch(base, reader, "GET", "/machines/keeper");
    assert.equal(r.status, 200);
    const mac = r.json.machines.find(m => m.machine === "this-mac");
    assert.equal(mac.state, "full");
    assert.ok(Array.isArray(mac.history));
    // An old client: the routes it already used are unchanged.
    r = await sFetch(base, reader, "GET", "/machines/health");
    assert.equal(r.status, 200);
    assert.ok((r.json.machines || []).length === 5);
  } finally {
    await hub.stop();
  }
});


// #19113, finding 2 of #19300: a mode (or a drain) that could not be saved must not be answered
// as ok — Postgres down is the live case. The route is tested in-process with the durable save
// injected: chmod fault injection would depend on the user the hub runs as (root writes anyway).
test("hub: an unsaved keeper mode or drain is said so, not answered as ok", async t => {
  const call = async (P, method, payload, stored) => {
    const res = {};
    const handled = await routeMachineKeeper({
      req: { method }, res, P, auth: null,
      ctx: {
        AUTH_MODE: "off",   // every scope passes; the save is the only variable
        body: async () => payload,
        json: (r, status, obj) => { res.status = status; res.body = obj; return true; },
        now: () => 0,
        scopeAllows: () => true,
        state: {},
        markDirty: () => {},
        stored,
      },
    });
    assert.equal(handled, true, `${P} is the keeper's route`);
    return res;
  };
  const saved = async () => {};
  const lost = async () => { throw new Error("the database gave no answer"); };
  t.after(() => restoreKeeperMode("off"));
  let r = await call("/machines/keeper/mode", "POST", { mode: "on" }, saved);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  // The save fails: the answer is not ok, the words say why, and the live mode is rolled back.
  r = await call("/machines/keeper/mode", "POST", { mode: "off" }, lost);
  assert.equal(r.status, 500, "an unsaved mode must not be answered as ok");
  assert.match(r.body.error ?? "", /not saved/i, "it says plainly it was not saved");
  assert.match(r.body.error ?? "", /database/i, "the reason is said");
  r = await call("/machines/keeper", "GET", undefined, saved);
  assert.equal(r.body.mode, "on", "the live mode stays the last saved one");
  // Drains: same shape — rolled back and said so.
  r = await call("/machines/keeper/drain", "POST", { machine: "sick-box", reason: "smoke" }, lost);
  assert.equal(r.status, 500, "an unsaved drain is not ok either");
  assert.match(r.body.error ?? "", /not saved/i);
  r = await call("/machines/keeper", "GET", undefined, saved);
  assert.deepEqual(r.body.drains, {}, "the live drain map stays unchanged");
  // The store back: the next change saves and sticks.
  r = await call("/machines/keeper/mode", "POST", { mode: "on" }, saved);
  assert.equal(r.status, 200, JSON.stringify(r.body));
});


// #19113, fault 13 of #19196: drains lived in module memory and died with the hub process. They
// are hub state now: drain a machine, restart the hub on the same data dir, and the machine is
// still refused.
test("hub: drains survive a hub restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-drains-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = {
    AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PERSIST_RETRY_BASE_MS: "10",
  };
  const owner = generate();
  const start = async () => {
    const hub = await startTestHub({ dir, env });
    await sFetch(hub.base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    return hub;
  };
  let hub = await start();
  try {
    const set = await sFetch(hub.base, owner, "POST", "/machines/keeper/drain", { machine: "attic", reason: "operator uses it" });
    assert.equal(set.status, 200, JSON.stringify(set.json));
    await new Promise(done => setTimeout(done, 400));   // let a persist tick land
    await hub.stop();
    hub = await start();
    const seen = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(seen.json.drains?.attic, "operator uses it", "the drain survived the restart");
    const beat = await sFetch(hub.base, owner, "POST", "/machines/health", { machine: "attic", cpuPct: 5, memUsed: 1, memTotal: 32e9, cores: 8, diskFree: 300e9, diskTotal: 500e9, ts: Date.now(), project: "demo" });
    assert.equal(beat.status, 200, JSON.stringify(beat.json));
    await sFetch(hub.base, owner, "POST", "/machines/keeper/mode", { mode: "on" });
    const placed = await sFetch(hub.base, owner, "POST", "/machines/place", { project: "demo", kind: "seat", count: 1 });
    assert.equal(placed.json.placements.length, 0, "a drained machine takes nothing after the restart");
    assert.equal(placed.json.machines[0].state, "refused");
    assert.match(placed.json.machines[0].reason, /drained: operator uses it/);
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// #19113, decision B of #19274: one keeper mode for the whole hub, owner only. Off (the default)
// answers like an old hub (404); advise says what it would have chosen, holding no slot; on lets
// it choose. Hub state, like the drains: a restart keeps the mode.
test("hub: keeper mode off by default, owner-only, advise holds no slot, on chooses", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-mode-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = {
    AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PERSIST_RETRY_BASE_MS: "10",
    RELAY_HEALTH_STALE_MS: "400",
  };
  const owner = generate();
  const seat = generate();
  const start = async () => {
    const hub = await startTestHub({ ticks: true, dir, env });
    await sFetch(hub.base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    const inv = await sFetch(hub.base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "write" }], ttlSec: 60, kind: "agent" });
    await sFetch(hub.base, seat, "POST", "/enroll", { token: inv.json.token || "", name: "glm:projA", kind: "agent" });
    return hub;
  };
  const beat = { machine: "hub-host", cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB, cores: 8, diskFree: 300 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
  let hub = await start();
  try {
    const base = hub.base;
    await sFetch(base, seat, "POST", "/machines/health", beat);
    // Off is the default: the route answers like an old hub, whatever the keeper would say.
    let r = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(r.status, 404, JSON.stringify(r.json));
    r = await sFetch(base, seat, "GET", "/machines/keeper");
    assert.equal(r.json.mode, "off");
    // The mode is the owner's word: a seat cannot set it, and a bogus value is a 400.
    r = await sFetch(base, seat, "POST", "/machines/keeper/mode", { mode: "on" });
    assert.equal(r.status, 403, JSON.stringify(r.json));
    r = await sFetch(base, owner, "POST", "/machines/keeper/mode", { mode: "sometimes" });
    assert.equal(r.status, 400);
    // Advise: the would-be answer, no slot held — the same ask is answered identically twice.
    r = await sFetch(base, owner, "POST", "/machines/keeper/mode", { mode: "advise" });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.mode, "advise");
    const a1 = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(a1.status, 200, JSON.stringify(a1.json));
    assert.equal(a1.json.advisory, true, "advise says what the keeper would have chosen");
    assert.equal(a1.json.placements[0].machine, "hub-host");
    assert.ok(a1.json.placements[0].reservation?.id, "the advice still names the reservation it would make");
    const view = await sFetch(base, owner, "GET", "/machines/keeper");
    assert.equal(view.json.reservations.length, 0, "advise holds no slot");
    const a2 = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(a2.json.placements[0].machine, "hub-host", "advice does not consume the slot it names");
    // On: the keeper chooses, and the reservation is real.
    await sFetch(base, owner, "POST", "/machines/keeper/mode", { mode: "on" });
    const on = await sFetch(base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(on.json.advisory, undefined);
    assert.equal(on.json.placements[0].machine, "hub-host");
    const after = await sFetch(base, owner, "GET", "/machines/keeper");
    assert.equal(after.json.reservations.length, 1, "on holds the slot");
    // Hub state: the mode survives a restart.
    await new Promise(done => setTimeout(done, 400));
    await hub.stop();
    hub = await start();
    const seen = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(seen.json.mode, "on", "the mode survived the restart");
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// #19274, finding F: a person's own chat takes no seat slot, and an idle seat takes only a small
// share — eight idle seats must not eat a 16-core machine's eight slots.
test("a person's chat takes no slot; an idle seat takes half a slot", () => {
  resetKeeperForTest();
  const chat = placeWork({ project: "d", kind: "seat", count: 1, nowMs: 1000, rows: [beat("box", { cores: 2 })],
    knowledge: { peers: { "operator:demo": { machine: "box", lastSeen: 1000, status: "my own chat" } } } });
  assert.equal(chat.placements[0].machine, "box", "a person's own chat takes no seat slot");
  resetKeeperForTest();
  const idlePeers = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`seat-${i}:demo`, { machine: "wide", lastSeen: 1000, kind: "agent", status: "idle" }]));
  const some = placeWork({ project: "d", kind: "seat", count: 4, nowMs: 1000, rows: [beat("wide", { cores: 16 })], knowledge: { peers: idlePeers } });
  assert.equal(some.placements.length, 4, "eight idle seats take four of an eight-slot machine");
  assert.equal(some.none, false);
  resetKeeperForTest();
  const tooMany = placeWork({ project: "d", kind: "seat", count: 5, nowMs: 1000, rows: [beat("wide", { cores: 16 })], knowledge: { peers: idlePeers } });
  assert.equal(tooMany.placements.length, 4, "the fifth seat waits — idle seats still take a share");
  assert.equal(tooMany.none, true);
  resetKeeperForTest();
  const busyPeers = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`seat-${i}:demo`, { machine: "wide", lastSeen: 1000, kind: "agent", status: "working" }]));
  const none = placeWork({ project: "d", kind: "seat", count: 1, nowMs: 1000, rows: [beat("wide", { cores: 16 })], knowledge: { peers: busyPeers } });
  assert.equal(none.placements.length, 0, "eight working seats fill the machine, as before");
});

// #19274, finding E: macOS grows swap as needed, so swap use alone is normal there and never reads
// full — a Mac is judged on memory pressure; the swap floor stands on other platforms.
test("a Mac heavy on swap is not full on swap alone; memory pressure decides", () => {
  const mac = assessMachine(beat("mac", { platform: "darwin", swapUsed: 1.9 * GiB, swapTotal: 2 * GiB, cpuPct: 10 }), { nowMs: 10_000, ...free });
  assert.equal(mac.state, "free", "macOS swap use alone never reads full");
  const linux = assessMachine(beat("lin", { platform: "linux", swapUsed: 1.9 * GiB, swapTotal: 2 * GiB }), { nowMs: 10_000, ...free });
  assert.equal(linux.state, "full", "elsewhere the swap floor still stands");
  assert.match(linux.reason, /swap/);
  const pressed = assessMachine(beat("mac2", { platform: "darwin", swapUsed: 1.9 * GiB, swapTotal: 2 * GiB, memPressurePct: 96 }), { nowMs: 10_000, ...free });
  assert.equal(pressed.state, "full", "a Mac under memory pressure is full");
  assert.match(pressed.reason, /memory pressure/);
});

// #19274, finding H: the heartbeat really sends host and platform, so the keeper can merge a
// computer's accounts and read platform rules.
test("a beat names the computer it runs on and its platform", async () => {
  const { healthPayload } = await import("../../lib/machine-health.mjs");
  const beatRow = healthPayload({ cpus: () => [1], loadavg: () => [0.1], totalmem: () => 8 * GiB, freemem: () => 4 * GiB }, "box", () => 1000, "box-computer", "Darwin");
  assert.equal(beatRow.host, "box-computer");
  assert.equal(beatRow.platform, "darwin");
  const bare = healthPayload({ cpus: () => [1], loadavg: () => [0.1], totalmem: () => 8 * GiB, freemem: () => 4 * GiB }, "box", () => 1000);
  assert.equal(bare.host, undefined, "absent host is omitted, never guessed");
  assert.equal(bare.platform, undefined);
  // ...and the capacity mirror keeps them (lenient like the other extended fields).
  const capacity = await import("../../lib/capacity-machines.mjs");
  capacity.resetMachinesForTest();
  capacity.recordMachineBeat({ ...beatRow, cpuPct: 5, memUsed: 1, memTotal: 8 * GiB }, 1000);
  const keeper = await import("../../hub/machine-keeper.mjs");
  keeper.resetKeeperForTest();
  const placed = keeper.placeWork({ project: "d", kind: "seat", count: 1, nowMs: 2000, hosts: { "box-agents": "10.0.0.1" } });
  assert.equal(placed.placements[0].machine, "box");
  capacity.resetMachinesForTest();
});

// #19274, findings I and J: reservations survive a hub restart (a slot is never given out twice),
// and a holder outliving the TTL renews its reservation instead of losing the slot underneath it.
test("hub: reservations survive a restart and renew on request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-resv-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = {
    AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1",
    RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_PERSIST_RETRY_BASE_MS: "10",
    RELAY_HEALTH_STALE_MS: "400",
  };
  const owner = generate();
  const seat = generate();
  const start = async () => {
    const hub = await startTestHub({ ticks: true, dir, env });
    await sFetch(hub.base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    const inv = await sFetch(hub.base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "write" }], ttlSec: 60, kind: "agent" });
    await sFetch(hub.base, seat, "POST", "/enroll", { token: inv.json.token || "", name: "glm:projA", kind: "agent" });
    return hub;
  };
  const beat = { machine: "hub-host", cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB, cores: 2, diskFree: 300 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" };
  let hub = await start();
  try {
    await sFetch(hub.base, owner, "POST", "/machines/keeper/mode", { mode: "on" });
    await sFetch(hub.base, seat, "POST", "/machines/health", beat);
    const placed = await sFetch(hub.base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    const id = placed.json.placements[0].reservation.id;
    // I: the reservation is hub state — a restart keeps the slot taken.
    await new Promise(done => setTimeout(done, 400));
    await hub.stop();
    hub = await start();
    const view = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(view.json.reservations.length, 1, "the reservation survived the restart");
    assert.equal(view.json.reservations[0].id, id);
    const again = await sFetch(hub.base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1 });
    assert.equal(again.json.placements.length, 0, "the one slot is still taken after the restart");
    assert.equal(again.json.none, true);
    // J: a renewal extends the TTL and keeps the slot; a plain report ends it as before.
    const before = view.json.reservations[0].expiresMs;
    const renewed = await sFetch(hub.base, seat, "POST", "/machines/place/report", { project: "projA", id, renew: true });
    assert.equal(renewed.status, 200, JSON.stringify(renewed.json));
    assert.equal(renewed.json.renewed, true);
    const after = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(after.json.reservations.length, 1, "a renewal keeps the slot");
    assert.ok(after.json.reservations[0].expiresMs > before, "the TTL moved forward");
    const done = await sFetch(hub.base, seat, "POST", "/machines/place/report", { project: "projA", id });
    assert.equal(done.json.ok, true);
    const empty = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(empty.json.reservations.length, 0, "the plain report ends it");
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// #19274, finding M: one loaded heartbeat after a 130 s gap must not make a machine busy at once —
// the silence says nothing about the in-between, so busy entry needs two fresh minutes again.
test("one loaded beat after a long gap does not make a machine busy at once", () => {
  resetKeeperForTest();
  const state = ms => assessMachine(beat("gap", { cpuPct: 90, ts: ms }), { nowMs: ms }).state;
  let t = 0;
  for (let i = 0; i < 5; i++) { t += 30_000; feedKeeperRow(beat("gap", { cpuPct: 90, ts: t }), t); }
  assert.equal(state(t), "busy", "two minutes of load inside the window still enters busy");
  for (let i = 0; i < 11; i++) { t += 30_000; feedKeeperRow(beat("gap", { cpuPct: 2, ts: t }), t); }
  assert.equal(assessMachine(beat("gap", { cpuPct: 2, ts: t }), { nowMs: t }).state, "free");
  t += 130_000;
  feedKeeperRow(beat("gap", { cpuPct: 90, ts: t }), t);
  assert.equal(state(t), "free", "one beat after a gap is not busy at once");
  t += 60_000; feedKeeperRow(beat("gap", { cpuPct: 90, ts: t }), t);
  assert.equal(state(t), "free", "a fresh minute is not enough either");
  t += 60_000; feedKeeperRow(beat("gap", { cpuPct: 90, ts: t }), t);
  assert.equal(state(t), "busy", "two fresh minutes inside the window enter busy");
});

// #19274, finding A's second half: a lost answer must not leave a slot held. The ask names the
// call; a release by ask gives the would-be slot back at once.
test("hub: a release by ask frees the reservation a lost answer may hold", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-ask-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = { AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1", RELAY_AUTH: "enforce", RELAY_ENROLL: "tofu", RELAY_HEALTH_STALE_MS: "400" };
  const owner = generate(), seat = generate();
  const hub = await startTestHub({ ticks: true, dir, env });
  try {
    await sFetch(hub.base, owner, "POST", "/enroll", { name: "owner", kind: "human", scopes: [{ project: "*", role: "owner" }] });
    const inv = await sFetch(hub.base, owner, "POST", "/invite", { scopes: [{ project: "projA", role: "write" }], ttlSec: 60, kind: "agent" });
    await sFetch(hub.base, seat, "POST", "/enroll", { token: inv.json.token || "", name: "glm:projA", kind: "agent" });
    await sFetch(hub.base, owner, "POST", "/machines/keeper/mode", { mode: "on" });
    await sFetch(hub.base, seat, "POST", "/machines/health", { machine: "hub-host", cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB, cores: 2, diskFree: 300 * GiB, diskTotal: 500 * GiB, ts: 1, project: "projA" });
    const placed = await sFetch(hub.base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, ask: "ask-1" });
    const id = placed.json.placements[0].reservation.id;
    const view = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(view.json.reservations[0].ask, "ask-1", "the reservation carries the ask");
    // The answer never arrived; the caller releases by ask.
    const released = await sFetch(hub.base, seat, "POST", "/machines/place/report", { project: "projA", ask: "ask-1", failed: true, reason: "the answer was lost on the way" });
    assert.equal(released.status, 200, JSON.stringify(released.json));
    assert.equal(released.json.released, true);
    const again = await sFetch(hub.base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, ask: "ask-2" });
    assert.equal(again.json.placements[0].reservation.id !== id, true, "the slot is free at once, not after the TTL");
    await sFetch(hub.base, seat, "POST", "/machines/place/report", { project: "projA", ask: "ask-2", failed: false });
    // A dry ask holds no slot even in on mode.
    const dry = await sFetch(hub.base, seat, "POST", "/machines/place", { project: "projA", kind: "seat", count: 1, dry: true });
    assert.equal(dry.json.advisory, true, "a dry ask is advisory");
    const afterDry = await sFetch(hub.base, owner, "GET", "/machines/keeper");
    assert.equal(afterDry.json.reservations.length, 0, "a dry ask holds no slot");
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

// #19274 A's route half: on a hub with auth off, the keeper trusts the network like every other
// route — no invented 401 that a client would now read as a refusal with a reason.
test("hub: with auth off the keeper asks no identity and every scope passes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "trantor-19113-open-"));
  mkdirSync(join(dir, ".agent-bus"), { recursive: true });
  const env = { AGENT_BUS_DIR: join(dir, ".agent-bus"), RELAY_HOST: "127.0.0.1", RELAY_AUTH: "off", RELAY_HEALTH_STALE_MS: "400" };
  const hub = await startTestHub({ ticks: true, dir, env });
  try {
    await fetch(hub.base + "/machines/health", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ machine: "hub-host", cpuPct: 10, memUsed: 4 * GiB, memTotal: 32 * GiB, cores: 2, diskFree: 300 * GiB, diskTotal: 500 * GiB, ts: 1, project: "demo" }) });
    // Off (the default): the route answers like an old hub, unsigned and unread.
    let r = await fetch(hub.base + "/machines/place", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", kind: "seat", count: 1 }) });
    assert.equal(r.status, 404, "keeper off answers like an old hub even with auth off");
    // On: an unsigned caller places, sets the mode and reads the view.
    r = await fetch(hub.base + "/machines/keeper/mode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mode: "on" }) });
    const modeBody = await r.json();
    assert.equal(r.status, 200, JSON.stringify(modeBody));
    r = await fetch(hub.base + "/machines/place", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", kind: "seat", count: 1 }) });
    const placed = await r.json();
    assert.equal(r.status, 200, JSON.stringify(placed));
    assert.equal(placed.placements[0].machine, "hub-host");
    r = await fetch(hub.base + "/machines/keeper");
    assert.equal(r.status, 200);
    const view = await r.json();
    assert.equal(view.reservations.length, 1, "the unsigned placement held its slot");
  } finally {
    await hub.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
