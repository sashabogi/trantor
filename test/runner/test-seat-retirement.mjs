import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, utimesSync, existsSync } from "node:fs";
import { join } from "node:path";
import { seatRetirementPolicy, seatRetirementReason, seatRetirementDescription, pruneDeadSeatRows, retireIdleSeat } from "../../lib/seat-retirement.mjs";

let count = 0;
function check(name, fn) { fn(); count++; console.log(`ok ${count} - ${name}`); }
const policy = seatRetirementPolicy();
const state = { persona: "fake-16", now: 8000000, lastTurnAt: 800000, park: null, owed: 0, turning: false, cards: [], policy };
const reason = patch => seatRetirementReason({ ...state, ...patch });
check("default two-hour boundary", () => { assert.equal(policy.idleMs, 7200000); assert.ok(reason({})); assert.equal(reason({ now: state.now - 1 }), ""); });
check("owed work and active turn hold", () => { assert.equal(reason({ owed: 1 }), ""); assert.equal(reason({ turning: true }), ""); });
check("open contracts outlive the doing grace and stale output", () => {
  assert.equal(reason({ openContract: true, now: state.now + 86400000, lastBytesAt: 1, cards: [{ status: "doing" }] }), "");
});
for (const status of ["todo", "testing", "blocked", "failed"]) {
  check(`${status} card permits idle retirement`, () => assert.ok(reason({ cards: [{ status }] })));
}
check("unknown board holds", () => assert.equal(reason({ cards: null }), ""));
check("done cards release", () => assert.ok(reason({ cards: [{ status: "done" }] })));
check("keep list survives idle and exhaustion", () => {
  const keep = seatRetirementPolicy({ seatRetirement: { keep: { demo: ["fake-16"] } } }, "demo");
  assert.equal(reason({ policy: keep }), "");
  assert.equal(reason({ policy: keep, park: { reason: "exhausted" } }), "");
});
check("exhaustion and budget parks hold", () => {
  for (const name of ["exhausted", "budget", "budget-stop", "token-budget"]) assert.equal(reason({ park: { reason: name } }), "");
});
check("waiting and ordinary parks are idle", () => {
  for (const park of [{ reason: "waiting for the next message" }, { reason: "auth" }, true]) assert.ok(reason({ park }));
});
check("doing holds for six hours from last activity", () => {
  const cards = [{ status: "doing", updated: state.lastTurnAt + 10 }];
  const now = cards[0].updated + 6 * 3600000;
  assert.equal(reason({ cards, now: now - 1 }), "");
  assert.match(reason({ cards, now }), /six-hour/);
  assert.equal(reason({ cards, now, owed: 1 }), "");
});
check("idle can be disabled or configured", () => {
  assert.equal(reason({ policy: seatRetirementPolicy({ seatRetirement: { idleHours: 0 } }) }), "");
  assert.equal(reason({ policy: seatRetirementPolicy({ seatRetirement: { idleHours: 3 } }) }), "");
});
check("doctor states policy without an alarm", () => assert.match(seatRetirementDescription(policy), /idle 2h.*owed work.*keep: none/));
const scratch = new URL("../../.agent-bus-out/", import.meta.url);
mkdirSync(scratch, { recursive: true });
const bus = mkdtempSync(new URL("retirement-", scratch).pathname);
try {
  const path = join(bus, "crew-windows.txt");
  const rows = "demo\therdr\tfake-16\tpane1\ndemo\therdr\tfake-live\tpane2\ndemo\therdrws\tworkspace\tws\ndemo\torch\torch\tpane3\nother\therdr\tfake-dead\tpane4\n";
  writeFileSync(path, rows);
  check("startup grace retains rows", () => assert.equal(pruneDeadSeatRows({ path, project: "demo", commands: [] }).length, 0));
  utimesSync(path, 0, 0);
  check("dead rows pruned while live and other project rows survive", () => {
    const removed = pruneDeadSeatRows({ path, project: "demo", now: 8000000, commands: ["node /fixture/crew-runner.mjs fake-live /fixture/demo"] });
    assert.deepEqual(removed.map(row => row.persona), ["fake-16"]);
    assert.match(readFileSync(path, "utf8"), /herdrws/);
    assert.match(readFileSync(path, "utf8"), /other/);
    assert.equal(pruneDeadSeatRows({ path, project: "demo", now: Date.now() + 600000, commands: ["node /fixture/crew-runner.mjs fake-live /fixture/demo"] }).length, 0);
  });
  writeFileSync(path, rows);
  mkdirSync(join(bus, "seats"));
  writeFileSync(join(bus, "seats", "demo-fake-16.runner.json"), JSON.stringify({ label: "swap-stage" }));
  utimesSync(path, 0, 0);
  check("swapped runner alias remains live", () => {
    const removed = pruneDeadSeatRows({ path, project: "demo", now: state.now,
      commands: ["node /fixture/crew-runner.mjs swap-stage /fixture/demo", "node /fixture/crew-runner.mjs fake-live /fixture/demo"] });
    assert.equal(removed.length, 0);
  });
  writeFileSync(join(bus, "park-fake-16-demo.json"), "{}");
  const calls = [];
  let failUnregister = true;
  const args = { bus, project: "demo", persona: "fake-16", session: "fake-16:demo", sid: "fake-session", now: state.now, attemptId: 123,
    reason: reason({}), stopContainers: async () => { calls.push("containers"); }, post: async route => {
      calls.push(route);
      return { ok: route !== "/unregister" || !failUnregister };
    } };
  await assert.rejects(retireIdleSeat(args), /unregister failed/);
  check("failed unregister retains tracked seat", () => assert.match(readFileSync(path, "utf8"), /fake-16/));
  failUnregister = false;
  const record = await retireIdleSeat(args);
  check("retirement sends once across retry, unregisters last", () => {
    assert.equal(calls.filter(call => call === "/send").length, 1);
    assert.equal(calls.at(-1), "/unregister");
  });
  check("handoff durable and retired row removed", () => {
    assert.equal(record.phase, "retired");
    assert.equal(JSON.parse(readFileSync(join(bus, "retired-fake-16-demo.json"))).sid, "fake-session");
    assert.doesNotMatch(readFileSync(path, "utf8"), /fake-16/);
    assert.equal(existsSync(join(bus, "park-fake-16-demo.json")), false);
  });
} finally { rmSync(bus, { recursive: true, force: true }); }
console.log(`${count} passed, 0 failed`);
