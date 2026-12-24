// #17932: the one record per seat, with copies an older release can read, and a reader never sees half a write.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { heldMail, listSeatStates, NewerSeatState, openSeatState, readSeatState, seatStatePath } from "../../lib/seat-state.mjs";
import { holdLine, seatWait, startLine } from "../../lib/seat-wait.mjs";
import { releaseStateFrom, saveForRelease, RESUME_MARK } from "../../lib/seat-resume.mjs";
import { parkedSeat } from "../../lib/seat-revival.mjs";
import { seatWhy } from "../../lib/seat-why.mjs";

const out = resolve(".agent-bus-out");
mkdirSync(out, { recursive: true });
const root = mkdtempSync(join(out, "seat-state-"));
let passed = 0;
function check(name, body) {
  const bus = mkdtempSync(join(root, "bus-"));
  const put = (file, value) => writeFileSync(join(bus, file), JSON.stringify(value));
  body({ bus, put, files: () => readdirSync(bus).sort() });
  passed++;
  console.log(`  PASS  ${name}`);
}
const until = Date.now() + 600_000;
const copyOf = (bus, kind) => JSON.parse(readFileSync(join(bus, `${kind}-codex-demo.json`), "utf8"));
const oldPending = { persona: "codex", agent: "codex", project: "demo", ts: 5, cursor: 41,
  wake: [{ id: 40, ts: 4, from: "orch:demo", text: "contract" }], bcast: [{ id: 39, ts: 3, text: "fyi" }],
  seen: [{ id: 38, ts: 2, completedCards: [7] }], ask: 37, askTo: "orch:demo" };
const oldPark = { session: "codex:demo", persona: "codex", agent: "codex", project: "demo", reason: "exhausted", until, ts: 6, held: 1, bounded: false };

try {
  check("no record reads as null and leaves nothing behind", ({ bus, files }) => {
    assert.equal(readSeatState(bus, "codex", "demo"), null);
    assert.deepEqual(files(), []);
  });
  check("a reader understands the old files without touching them", ({ bus, put, files }) => {
    put("pending-codex-demo.json", oldPending); put("park-codex-demo.json", oldPark);
    const state = readSeatState(bus, "codex", "demo");
    assert.equal(state.cursor, 41);
    assert.deepEqual(state.wake, oldPending.wake); assert.deepEqual(state.bcast, oldPending.bcast); assert.deepEqual(state.seen, oldPending.seen);
    assert.deepEqual(state.ask, { id: 37, to: "orch:demo" });
    assert.deepEqual(state.park, { reason: "exhausted", until, ts: 6, held: 1, bounded: false });
    assert.deepEqual(files(), ["park-codex-demo.json", "pending-codex-demo.json"]);
    assert.equal(parkedSeat(bus, "demo", "codex"), true);
  });
  check("the first save turns the old files into copies of the record", ({ bus, put, files }) => {
    put("pending-codex-demo.json", oldPending); put("park-codex-demo.json", oldPark);
    const before = readSeatState(bus, "codex", "demo");
    openSeatState(bus, "codex", "demo", { agent: "codex", session: "codex:demo" }).update();
    assert.deepEqual(files(), ["park-codex-demo.json", "pending-codex-demo.json", "seat-state-codex-demo.json"]);
    assert.deepEqual({ ...copyOf(bus, "pending"), ts: 5 }, { copy: true, ...oldPending });
    assert.deepEqual(copyOf(bus, "park"), { copy: true, ...oldPark });
    assert.deepEqual({ ...readSeatState(bus, "codex", "demo"), ts: 0 }, { ...before, ts: 0 });
    assert.equal(parkedSeat(bus, "demo", "codex"), true);
  });
  check("what an older runner wrote later replaces the queue, the position, the question and the park", ({ bus, put }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 30, wake: [{ id: 29 }, { id: 40 }], ask: { id: 12, to: "x:demo" }, card: 7,
      park: { reason: "exhausted", until, ts: 1 }, attempts: { fails: 2, retryAt: until, noDelivery: false } });
    put("pending-codex-demo.json", { ...oldPending, ask: 0 });
    for (const state of [readSeatState(bus, "codex", "demo"), openSeatState(bus, "codex", "demo").state]) {
      assert.deepEqual([state.cursor, state.wake.map(m => m.id), state.ask, state.park, state.card, state.attempts.fails], [41, [40], null, null, 0, 0]);
    }
    put("park-codex-demo.json", oldPark);
    assert.equal(readSeatState(bus, "codex", "demo").park.reason, "exhausted");
  });
  check("an older runner that finished everything removed its file, so nothing is owed any more", ({ bus }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 30, wake: [{ id: 29 }], ask: { id: 12, to: "x:demo" } });
    assert.equal(openSeatState(bus, "codex", "demo").state.emptied, false);
    rmSync(join(bus, "pending-codex-demo.json"));
    const seat = openSeatState(bus, "codex", "demo");
    assert.deepEqual([seat.state.emptied, seat.state.cursor, seat.state.wake, seat.state.ask], [true, 30, [], null]);
    // Writing over a folder fails: the disk takes everything but the record.
    const blocked = join(bus, `.seat-state-codex-demo.json.${process.pid}.tmp`);
    mkdirSync(blocked);
    assert.throws(() => seat.update());
    rmSync(blocked, { recursive: true });
    assert.equal(openSeatState(bus, "codex", "demo").state.emptied, true, "no copy may hide what the record does not say yet");
    seat.update();
    assert.equal(openSeatState(bus, "codex", "demo").state.emptied, true, "a kill before the first poll keeps it");
    seat.update({ emptied: false });
    assert.equal(openSeatState(bus, "codex", "demo").state.emptied, false);
  });
  check("copies written without the record do not count, also after a kill in between", ({ bus, put }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 30, wake: [{ id: 29 }] });
    put("pending-codex-demo.json", { ...oldPending, copy: true });
    assert.deepEqual(readSeatState(bus, "codex", "demo").wake, [{ id: 29 }]);
    writeFileSync(join(bus, "pending-codex-demo.json"), "{ half");
    assert.deepEqual(readSeatState(bus, "codex", "demo").wake, [{ id: 29 }]);
    rmSync(seatStatePath(bus, "codex", "demo"));
    put("pending-codex-demo.json", { ...oldPending, copy: true });
    assert.deepEqual(readSeatState(bus, "codex", "demo").wake, oldPending.wake);
  });
  check("the copy of a park goes when the park ends", ({ bus, files }) => {
    const seat = openSeatState(bus, "codex", "demo");
    seat.update({ park: { reason: "exhausted", until, ts: 1 } });
    assert.equal(copyOf(bus, "park").until, until);
    assert.equal("copy" in readSeatState(bus, "codex", "demo").park, false);
    seat.update({ park: null });
    assert.ok(!files().includes("park-codex-demo.json"));
  });
  check("an idle seat keeps its position with nothing queued", ({ bus }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 90, wake: [], bcast: [], seen: [], ask: null });
    assert.equal(readSeatState(bus, "codex", "demo").cursor, 90);
    assert.deepEqual(heldMail(readSeatState(bus, "codex", "demo")).held, 0);
  });
  check("a partial save keeps every other field", ({ bus }) => {
    const seat = openSeatState(bus, "codex", "demo");
    seat.update({ cursor: 5, wake: [{ id: 5 }] });
    seat.update({ card: 12, sid: "s-1", attempts: { fails: 2, retryAt: until, noDelivery: true } });
    const state = readSeatState(bus, "codex", "demo");
    assert.deepEqual([state.cursor, state.wake.length, state.card, state.sid, state.attempts],
      [5, 1, 12, "s-1", { fails: 2, retryAt: until, noDelivery: true }]);
  });
  check("an unchanged save writes nothing", ({ bus }) => {
    const seat = openSeatState(bus, "codex", "demo");
    seat.update({ cursor: 5 });
    rmSync(seat.path);
    seat.update({ cursor: 5 });
    assert.equal(existsSync(seat.path), false);
  });
  check("a refused write leaves the last record whole and is tried again", ({ bus, files }) => {
    if (process.getuid?.() === 0) mkdirSync(join(bus, `.seat-state-codex-demo.json.${process.pid}.tmp`));
    else chmodSync(bus, 0o500);
    const seat = openSeatState(bus, "codex", "demo");
    assert.throws(() => seat.update({ cursor: 6 }));
    if (process.getuid?.() === 0) rmSync(join(bus, `.seat-state-codex-demo.json.${process.pid}.tmp`), { recursive: true });
    else chmodSync(bus, 0o700);
    seat.update({ cursor: 6 });
    assert.equal(readSeatState(bus, "codex", "demo").cursor, 6);
    assert.deepEqual(files(), ["pending-codex-demo.json", "seat-state-codex-demo.json"]);
  });
  check("a damaged record is set aside, never overwritten, and its copy takes over", ({ bus, files }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 30, wake: [{ id: 29 }], ask: { id: 12, to: "x:demo" } });
    for (const [bad, kept] of [["{ half", "seat-state-codex-demo.json.unreadable"], ["", "seat-state-codex-demo.json.unreadable-2"]]) {
      writeFileSync(seatStatePath(bus, "codex", "demo"), bad);
      const seat = openSeatState(bus, "codex", "demo");
      assert.equal(seat.damaged, join(bus, kept));
      assert.equal(readFileSync(seat.damaged, "utf8"), bad);
      assert.deepEqual([seat.state.cursor, seat.state.wake, seat.state.ask], [30, [{ id: 29 }], { id: 12, to: "x:demo" }]);
      assert.match(startLine("codex", seat.state, { damaged: seat.damaged }), /could not be read and is kept as .*1 message recovered/);
      seat.update();
      assert.equal(openSeatState(bus, "codex", "demo").damaged, "");
    }
    assert.ok(files().includes("seat-state-codex-demo.json"));
  });
  check("the record of another seat under this name counts as damaged", ({ bus, put }) => {
    put("seat-state-codex-demo.json", { v: 1, persona: "kimi", project: "elsewhere", cursor: 0, wake: [{ id: 1 }] });
    const seat = openSeatState(bus, "codex", "demo");
    assert.deepEqual([!!seat.damaged, seat.state.cursor, seat.state.wake], [true, null, []]);
  });
  check("a record from a newer release is refused and not touched", ({ bus, put, files }) => {
    put("seat-state-codex-demo.json", { v: 2, persona: "codex", project: "demo", queue: [{ id: 1 }] });
    const before = readFileSync(seatStatePath(bus, "codex", "demo"), "utf8");
    assert.throws(() => openSeatState(bus, "codex", "demo"), NewerSeatState);
    assert.equal(readSeatState(bus, "codex", "demo"), null);
    assert.deepEqual([readFileSync(seatStatePath(bus, "codex", "demo"), "utf8"), files()], [before, ["seat-state-codex-demo.json"]]);
  });
  check("the list names every seat once with its files", ({ bus, put }) => {
    put("pending-kimi-2-demo.json", oldPending); put("park-kimi-2-demo.json", oldPark);
    openSeatState(bus, "codex", "demo").update({ cursor: 1 });
    assert.deepEqual(listSeatStates(bus).map(row => [row.seat, row.files.sort()]).sort(),
      [["codex-demo", ["pending-codex-demo.json", "seat-state-codex-demo.json"]], ["kimi-2-demo", ["park-kimi-2-demo.json", "pending-kimi-2-demo.json"]]]);
  });
  check("a release restart continues from the record, a cold start does not", ({ bus }) => {
    const park = { reason: "exhausted", until, ts: 1, bounded: false }, attempts = { fails: 1, retryAt: until, noDelivery: true };
    saveForRelease(openSeatState(bus, "codex", "demo"), { cursor: 8, wake: [{ id: 8 }], bcast: [], seen: [], ask: null, park, card: 12, sid: "s-1",
      attempts, turn: 4, attempted: ["2.0.0"], cardTokens: 900, budgetStop: { card: 12, tokens: 900 } });
    const state = openSeatState(bus, "codex", "demo").state;
    assert.deepEqual(releaseStateFrom(JSON.parse(RESUME_MARK), state), { cursor: 8, parkState: park, sessionCard: 12, sid: "s-1", retryAt: until,
      deliveryFails: 1, noDeliveryRetry: true, turn: 4, attempted: ["2.0.0"], cardTokens: 900, budgetStop: { card: 12, tokens: 900 } });
    assert.equal(releaseStateFrom(null, state), null);
    assert.equal(releaseStateFrom(JSON.parse(RESUME_MARK), { ...state, resume: null }), null);
    assert.deepEqual(releaseStateFrom({ cursor: 3, turn: 2 }, state), { cursor: 3, turn: 2 });
  });
  check("the wait and every line about it come from the record", ({ bus }) => {
    const seat = openSeatState(bus, "codex", "demo", { agent: "codex" });
    seat.update({ cursor: 3 });
    assert.equal(seatWait(seat.state).for, "message");
    assert.equal(startLine("codex", seat.state, { model: "m" }), "codex reporting — ready for a contract (m)");
    seat.update({ wake: [{ id: 3 }], attempts: { fails: 1, retryAt: until, noDelivery: false } });
    assert.deepEqual([seatWait(seat.state).for, seatWait(seat.state).until], ["retry", until]);
    seat.update({ ask: { id: 9, to: "orch:demo" } });
    assert.equal(holdLine(seat.state), "waits for an answer from orch:demo to question #9, holding 1 message");
    assert.match(startLine("codex", seat.state), /1 owed message\(s\) re-queued.*waiting for the assigner/);
    writeFileSync(join(bus, "crew-windows.txt"), "demo\ttmux\tcodex\t%1\n");
    assert.match(seatWhy("demo", "codex", { dir: bus, pidCheck: () => [1] }).why, /waits for an answer from orch:demo to question #9/);
    seat.update({ park: { reason: "exhausted", until, ts: 1, bounded: false } });
    assert.equal(seatWait(seat.state).for, "park");
    assert.match(startLine("codex", seat.state), /parked \(exhausted\) until/);
  });
  console.log(`\n${passed} passed, 0 failed`);
} finally { rmSync(root, { recursive: true, force: true }); }
