// #17932: the one record per seat: old files are read once and converted, and a reader never sees half a write.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { heldMail, listSeatStates, openSeatState, readSeatState, seatStatePath } from "../../lib/seat-state.mjs";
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
  check("the first save converts the old files and removes them", ({ bus, put, files }) => {
    put("pending-codex-demo.json", oldPending); put("park-codex-demo.json", oldPark);
    const before = readSeatState(bus, "codex", "demo");
    openSeatState(bus, "codex", "demo", { agent: "codex", session: "codex:demo" }).update();
    assert.deepEqual(files(), ["seat-state-codex-demo.json"]);
    assert.deepEqual({ ...readSeatState(bus, "codex", "demo"), ts: 0 }, { ...before, ts: 0 });
    assert.equal(parkedSeat(bus, "demo", "codex"), true);
  });
  check("an old file written after the record joins its queue and gives the newer position", ({ bus, put, files }) => {
    openSeatState(bus, "codex", "demo").update({ cursor: 30, wake: [{ id: 29 }, { id: 40 }], ask: { id: 12, to: "x:demo" } });
    put("pending-codex-demo.json", { ...oldPending, ask: 0 });
    openSeatState(bus, "codex", "demo").update();
    const state = readSeatState(bus, "codex", "demo");
    assert.deepEqual([state.cursor, state.wake.map(m => m.id), state.ask], [41, [29, 40], null]);
    assert.deepEqual(files(), ["seat-state-codex-demo.json"]);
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
    assert.deepEqual(files(), ["seat-state-codex-demo.json"]);
  });
  check("a damaged record is set aside, never overwritten", ({ bus, files }) => {
    writeFileSync(seatStatePath(bus, "codex", "demo"), "{ half");
    openSeatState(bus, "codex", "demo").update({ cursor: 7 });
    assert.deepEqual(files(), ["seat-state-codex-demo.json", "seat-state-codex-demo.json.unreadable"]);
    assert.equal(readFileSync(join(bus, "seat-state-codex-demo.json.unreadable"), "utf8"), "{ half");
  });
  check("the list names every seat once with its files", ({ bus, put }) => {
    put("pending-kimi-2-demo.json", oldPending); put("park-kimi-2-demo.json", oldPark);
    openSeatState(bus, "codex", "demo").update({ cursor: 1 });
    assert.deepEqual(listSeatStates(bus).map(row => [row.seat, row.files.sort()]).sort(),
      [["codex-demo", ["seat-state-codex-demo.json"]], ["kimi-2-demo", ["park-kimi-2-demo.json", "pending-kimi-2-demo.json"]]]);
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
