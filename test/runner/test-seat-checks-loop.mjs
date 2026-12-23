#!/usr/bin/env node
// #17851: the loop around a check, against a small hub in memory. The check itself is a stand-in here.
import "../drill-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { owedDropReason } from "../../lib/owed-queue.mjs";
import { createSeatChecks, owedRows } from "../../lib/seat-checks/loop.mjs";
import { closeStart, markStart } from "../../lib/seat-checks/start.mjs";

const ME = "codex:p", ORCH = "orch:p", CARD = 7;
const order = (id = 5) => ({ id, from: ORCH, to: ME, kind: "contract", text: "contract: #7", ts: id });

function world(outcomes = []) {
  const root = mkdtempSync(join(tmpdir(), "loop-"));
  const dir = join(root, "repo"), busDir = join(root, "bus");
  mkdirSync(dir); mkdirSync(busDir);
  const git = (...a) => execFileSync("git", ["-c", "user.name=d", "-c", "user.email=d@d", ...a], { cwd: dir, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main"); git("commit", "-q", "--allow-empty", "-m", "base");
  git("checkout", "-q", "-b", "seat/codex"); git("commit", "-q", "--allow-empty", "-m", "work");
  const w = { root, dir, busDir, git, on: true, down: false, sent: [], runs: [], counts: [], inbox: [], pending: [], logs: [],
    clock: 1000, keys: new Set() };
  w.task = { id: CARD, status: "testing", gate: "npm test", log: [], history: [] };
  w.move = (status, by = ME) => { w.task.history.push({ from: w.task.status, to: status, by, ts: ++w.clock }); w.task.status = status; };
  // busy: how many calls the hub still turns away for now, and with what.
  const api = async (path, body) => {
    if (w.down) throw new Error("fetch failed");
    if (w.busy?.when(path, body) && w.busy.times-- > 0) return { status: w.busy.status, json: { error: "try later" } };
    const json = answer(path, body);
    return { status: json.error ? json.status || 409 : 200, json };
  };
  const answer = (path, body) => {
    if (path.startsWith("/projects/") && body) { w.counts.push(body.result); return { ok: true }; }
    if (path.startsWith("/projects/")) return { on: w.on };
    if (path === "/task/update") {
      if (w.refuse) return { error: w.refuse };
      if (body.status && body.status !== w.task.status) w.move(body.status, body.by);
      if (body.note) w.task.log.push({ ts: ++w.clock, by: body.by, text: body.note });
      w.task.updated = w.clock;
      if (w.dieAfterUpdate) { w.dieAfterUpdate = false; throw new Error("killed"); }
      return { ok: true, task: structuredClone(w.task) };
    }
    return { task: structuredClone(w.task) };
  };
  w.start = () => createSeatChecks({ session: ME, project: "p", seat: "codex", dir, source: dir, ownBranch: true, busDir, api, lookMs: 0,
    log: text => w.logs.push(text), status: async () => {}, orchestrator: async () => ORCH, wakes: m => m.wake !== false,
    inbox: async () => w.inbox, now: () => ++w.clock,
    // Like the hub: a key it has seen is answered and not sent again. loseAnswer is a dropped connection.
    notify: async ([pair], text, _max, key) => {
      if (w.down) return [{ from: pair.from, status: 0 }];
      if (w.busy?.when("/send") && w.busy.times-- > 0) return [{ from: pair.from, status: w.busy.status, error: "try later" }];
      if (w.barred?.includes(pair.from)) return [{ from: pair.from, status: 403, error: "not for you" }];
      if (!w.keys.has(key)) w.sent.push({ to: pair.from, re: pair.id, text });
      if (key) w.keys.add(key);
      if (w.loseAnswer) { w.loseAnswer = false; return [{ from: pair.from, status: 0 }]; }
      return [];
    },
    queue: { get: () => w.pending, set: next => { w.pending = next; } },
    check: async o => {
      w.runs.push(o);
      const next = outcomes.shift() || { outcome: "green", exit: 0 };
      const r = next.during ? await next.during(o) || next : next;
      return { sha: o.sha, output: "out", counts: "", uncommitted: [], checkFiles: [], ...r };
    } });
  w.checks = w.start();
  // Longer than any pause between two tries.
  w.later = async () => { w.clock += 400_000; await w.checks.tick(); };
  w.turn = async (messages = [order()], more = {}) => {
    const assigners = messages.flatMap(owedRows).map(m => ({ from: m.from, id: m.id }));
    const handled = await w.checks.turnEnded({ card: CARD, messages, assigners,
      asked: "contract: #7", secs: 3, base: "", ...more });
    await w.checks.tick();
    return handled;
  };
  // The seat repairs: takes its wake, commits, moves the card to testing.
  w.repair = async () => {
    const wake = w.pending;
    w.pending = [];
    git("commit", "-q", "--allow-empty", "-m", "fix");
    w.move("testing");
    return w.turn(wake);
  };
  return w;
}
const red = { outcome: "red", exit: 1, counts: "1 failed" };

test("green: one note, one done message that says so, nothing else", async () => {
  const w = world();
  assert.equal(await w.turn(), true);
  assert.deepEqual(w.sent.map(s => [s.to, s.re]), [[ORCH, 5]]);
  assert.match(w.sent[0].text, /^✅ done on codex:p \(exit 0, 3s\) · checks passed at [0-9a-f]{7}, exit 0/);
  assert.equal(w.task.log.length, 1);
  assert.equal(w.task.status, "testing", "G11: the card stays in testing");
  assert.equal(w.checks.owes(), false);
});

test("red then fixed: the seat is woken, the assigner hears only the end, threaded to the contract", async () => {
  const w = world([red, { outcome: "green", exit: 0 }]);
  await w.turn();
  assert.deepEqual(w.sent, []);
  assert.equal(w.task.status, "doing");
  const [wake] = w.pending;
  assert.deepEqual([wake.card, wake.kind, wake.from, wake.to], [CARD, "checks", ME, ME]);
  assert.match(wake.text, /round 1 of 3/);
  const dropped = owedDropReason(wake, { ...w.task, assignee: ORCH }, { session: ME, nowMs: w.clock });
  assert.equal(dropped, "", "a card assigned to its filer keeps the wake");
  await w.repair();
  assert.deepEqual(w.sent.map(s => [s.to, s.re]), [[ORCH, 5]]);
  assert.notEqual(w.runs[0].sha, w.runs[1].sha);
  assert.deepEqual(w.runs.map(r => r.askBase), [true, false], "the base is looked at once");
});

test("#17871: the work is counted from its own start, over repairs, restarts and a turn that is tried again", async () => {
  const w = world([red, { outcome: "green", exit: 0 }, { outcome: "green", exit: 0 }]);
  const head = () => w.git("rev-parse", "HEAD");
  const commit = () => w.git("commit", "-q", "--allow-empty", "-m", "more");
  const start = head();
  assert.match(await w.checks.turnStarts(CARD), /check on card #7 runs by itself/);
  commit();
  w.checks = w.start();
  await w.checks.turnStarts(CARD);
  commit();
  await w.turn();
  await w.checks.turnStarts(CARD);
  await w.repair();
  assert.deepEqual(w.runs.map(r => r.base), [start, start], "the commit of an earlier card is not this work");
  const next = head();
  await w.checks.turnStarts(CARD);
  commit();
  await w.turn([order(9)]);
  assert.equal(w.runs[2].base, next, "a told result ends the work");
});

test("#17871: a base later than the start wins, and work without a known start is counted from the main line", async () => {
  const w = world();
  await w.turn();
  assert.equal(w.runs[0].base, w.git("rev-parse", "main"));
  await w.checks.turnStarts(CARD);
  w.git("commit", "-q", "--allow-empty", "-m", "base of the contract");
  const base = w.git("rev-parse", "HEAD");
  w.git("commit", "-q", "--allow-empty", "-m", "more");
  await w.turn([order(9)], { base });
  assert.equal(w.runs[1].base, base);
});

test("#17871: a result told late does not end the work of a turn that began meanwhile", () => {
  const starts = {};
  markStart(starts, CARD, "a");
  const turns = starts[CARD].turns;
  markStart(starts, CARD, "b");
  closeStart(starts, CARD, turns);
  assert.equal(starts[CARD].sha, "a");
  closeStart(starts, CARD, turns + 1);
  assert.deepEqual(starts, {});
});

test("#17871: the seat is told that a result follows only when one does", async () => {
  const w = world();
  delete w.task.gate;
  assert.equal(await w.checks.turnStarts(CARD), "");
  w.task.gate = "npm test";
  assert.equal(await w.checks.turnStarts(0), "");
  assert.match(await w.checks.turnStarts(CARD), /cannot finish/);
  w.down = true;
  assert.equal(await w.checks.turnStarts(CARD), "", "a silent hub promises nothing");
  const off = world();
  off.on = false;
  assert.equal(await off.checks.turnStarts(CARD), "");
  assert.equal(existsSync(join(off.busDir, "seat-checks")), false);
});

test("three reds: exactly one message with all three results, card in failed, seat left alone", async () => {
  const w = world([{ ...red, baseRed: true }, red, red]);
  await w.turn(); await w.repair(); await w.repair();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /failed 3 times[\s\S]*1\. [\s\S]*2\. [\s\S]*3\. [\s\S]*Before this work the check failed too/);
  assert.equal(w.task.status, "failed");
  assert.deepEqual(w.pending, []);
  await w.turn([order(9)]);
  assert.match(w.sent.at(-1).text, /the card is in failed/);
  w.move("doing", ORCH); w.move("testing");
  await w.turn([order(10)]);
  assert.match(w.sent.at(-1).text, /checks passed/, "a new contract starts at zero");
});

test("G6: rounds survive a restart, and an emptied state file buys nothing", async () => {
  const w = world([red, red, red]);
  await w.turn();
  w.checks = w.start();
  await w.repair();
  assert.match(w.pending[0].text, /round 2 of 3/);
  for (const f of readdirSync(join(w.busDir, "seat-checks"))) rmSync(join(w.busDir, "seat-checks", f), { recursive: true });
  w.checks = w.start();
  await w.repair();
  assert.equal(w.task.status, "failed");
  assert.equal(w.sent.length, 1);
});

test("G6: somebody else moving the card ends the loop and starts the count over", async () => {
  const w = world([red, red]);
  await w.turn();
  w.move("todo", ORCH);
  await w.checks.tick();
  assert.deepEqual(w.pending, [], "the queued failure is not sent to the seat");
  w.move("testing");
  await w.turn([order(8)]);
  assert.match(w.pending[0].text, /round 1 of 3/);
});

test("G3: a run that says nothing about the work uses no round and goes to the assigner once", async () => {
  const w = world([{ outcome: "unclear", reason: "the disk is full" }]);
  await w.turn(); await w.checks.tick();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /say nothing about the work: the disk is full/);
  assert.equal(w.task.status, "testing");
  assert.doesNotMatch(w.task.log[0].text, /round/);
});

test("G3: a silent hub delays the result, it does not lose, repeat or count it", async () => {
  const w = world([{ ...red, during: () => { w.down = true; } }]);
  await w.turn();
  assert.equal(w.checks.owes(), true);
  w.checks = w.start(); w.down = false;
  await w.checks.tick();
  assert.equal(w.runs.length, 1, "the result was kept");
  assert.equal(w.pending.length, 1);
  const g = world([{ outcome: "green", exit: 0 }]);
  g.dieAfterUpdate = true;
  await g.turn(); await g.later();
  assert.equal(g.sent.length, 1);
  assert.equal(g.task.log.length, 1, "the note whose answer got lost is found on the card, not written twice");
});

test("killed right after the card moved: the seat still gets its result", async () => {
  const w = world([red]);
  w.dieAfterUpdate = true;
  await w.turn();
  assert.equal(w.task.status, "doing");
  w.checks = w.start();
  await w.checks.tick();
  assert.equal(w.pending.length, 1);
  assert.deepEqual(w.sent, []);
});

test("a remark that stopped a check gets the answer, not the contract before it", async () => {
  const w = world([{ during: waits }, { outcome: "green", exit: 0 }]);
  w.inbox = [{ id: 6, from: ORCH, to: ME, text: "use the other fixture" }];
  await w.turn();
  await w.turn(w.inbox.splice(0));
  assert.deepEqual(w.sent.map(s => s.re), [6]);
});

test("a lost answer after a send does not repeat the message, also after a restart", async () => {
  for (const outcomes of [[{ outcome: "green", exit: 0 }], [{ outcome: "unclear", reason: "x" }]]) {
    const w = world(outcomes);
    w.loseAnswer = true;
    await w.turn();
    assert.equal(w.checks.owes(), true);
    w.checks = w.start();
    await w.checks.tick();
    assert.equal(w.sent.length, 1);
    assert.equal(w.checks.owes(), false);
    await w.turn([order(9)]);
    assert.equal(w.sent.length, 2, "the next result is a new message");
  }
});

test("G2: a green that waited on disk is not published for an older commit", async () => {
  const w = world([{ outcome: "green", exit: 0, during: () => { w.down = true; } }, red]);
  await w.turn();
  w.git("commit", "-q", "--allow-empty", "-m", "newer");
  w.down = false;
  w.checks = w.start();
  await w.checks.tick();
  assert.equal(w.runs.length, 2);
  assert.deepEqual(w.sent, []);
  assert.match(w.pending[0].text, /round 1 of 3/);
});

test("G10: switching off stops a running check, a saved result and a queued repair", async () => {
  const saved = world([{ ...red, during: () => { saved.down = true; } }]);
  await saved.turn();
  Object.assign(saved, { down: false, on: false });
  saved.checks = saved.start();
  await saved.checks.tick();
  assert.deepEqual([saved.pending, saved.task.status, saved.task.log], [[], "testing", []]);
  assert.match(saved.sent[0].text, /switched off, so the result is not used, the card is in testing/);

  const queued = world([red]);
  await queued.turn();
  queued.on = false;
  await queued.checks.tick();
  assert.deepEqual(queued.pending, []);
  assert.equal(queued.sent.length, 1, "the assigner has not heard of this turn yet");
  assert.match(queued.sent[0].text, /the card is in doing/);

  const running = world([{ during: async o => { running.on = false; return waits(o); } }]);
  await running.turn();
  assert.equal(running.runs.length, 1);
  assert.match(running.sent[0].text, /^✅ done on codex:p \(exit 0, 3s\) · asked/);
});

test("a refused move is told to the assigner, and the seat is not sent to repair", async () => {
  const w = world([red]);
  w.refuse = "card is locked";
  await w.turn();
  assert.deepEqual(w.pending, []);
  assert.equal(w.task.status, "testing");
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /refused to move the card: card is locked/);
  const g = world([{ outcome: "green", exit: 0 }]);
  g.refuse = "card is locked";
  await g.turn();
  assert.match(g.sent[0].text, /checks passed.*The hub refused the note on the card: card is locked/);
});

test("killed between saving the check and letting go of the messages: the turn is not repeated", async () => {
  const w = world();
  w.down = true; w.checks.state.on = true;
  await w.turn();
  w.pending = [order(), { id: 8, from: ORCH, to: ME, text: "something newer", wake: false }];
  w.down = false;
  w.checks = w.start();
  await w.checks.tick();
  assert.deepEqual(w.pending.map(m => m.id), [8]);
  assert.equal(w.sent.length, 1);
});

test("a key in the command is not written to the runner's log", async () => {
  const w = world();
  w.task.gate = "curl -H 'x: sk-" + "a1".repeat(12) + "'";
  await w.turn();
  assert.doesNotMatch(w.logs.join() + w.sent[0].text + w.task.log[0].text, /a1a1a1/);
});

test("a busy hub is asked again until it takes the result: green, red, and the last message", async () => {
  const cases = [
    { outcomes: [{ outcome: "green", exit: 0 }], end: w => /checks passed/.test(w.sent[0]?.text) },
    { outcomes: [red], end: w => w.pending.length === 1 && w.task.status === "doing" },
    { outcomes: [red], used: 2, end: w => /failed 3 times/.test(w.sent[0]?.text) && w.task.status === "failed" },
  ];
  for (const status of [429, 503, 500, 422]) for (const path of ["/task/update", "/send", "/card"]) for (const c of cases) {
    const w = world([...c.outcomes]);
    if (c.used) w.task.log = [{ ts: 1, by: ME, text: "checks failed at abcdef1 (round 2 of 3, contract 5)" }];
    w.busy = { when: p => p.startsWith(path), times: 3, status };
    await w.turn();
    for (let i = 0; i < 4; i++) await w.later();
    const what = `${status} on ${path}: ${JSON.stringify([w.sent, w.pending.length, w.task.status])}`;
    assert.ok(c.end(w), what);
    assert.equal(w.sent.length + w.pending.length, 1, what);
    assert.equal(w.runs.length, 1, what);
    assert.equal(w.checks.owes(), false, what);
  }
});

test("the pauses grow, the main loop knows how long, and after half an hour the assigner is told once", async () => {
  const w = world();
  w.busy = { when: (p, body) => p === "/task/update" && !!body, times: 99, status: 429 };
  await w.turn();
  const pauses = [];
  for (let i = 0; i < 14; i++) { const due = w.checks.dueIn(); pauses.push(due); w.clock += due + 1; await w.checks.tick(); }
  assert.ok(pauses[0] <= 5000 && pauses[1] > 5000 && pauses[2] > pauses[1], String(pauses));
  assert.ok(Math.max(...pauses) <= 300_000);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /has not taken it for half an hour .*Still trying/);
  w.busy = null;
  await w.later();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].text, /checks passed/);
});

test("a waiting result does not hold up another card, and a new contract on its card answers the old one", async () => {
  const w = world();
  w.busy = { when: (p, body) => p === "/task/update" && body?.id === CARD, times: 99, status: 503 };
  await w.turn();
  await w.turn([order(8)], { card: 8 });
  assert.deepEqual(w.sent.map(s => s.re), [8]);
  w.busy = null;
  await w.turn([order(9)]);
  await w.later();
  assert.deepEqual(w.sent.map(s => s.re), [8, 5, 9]);
  assert.match(w.sent[1].text, /a newer turn on this card is checked instead/);
});

test("a reader the hub refuses: the orchestrator hears instead", async () => {
  const w = world();
  w.barred = ["sam:p"];
  await w.turn([{ ...order(), from: "sam:p" }]);
  assert.deepEqual(w.sent.map(s => s.to), [ORCH]);
  assert.match(w.sent[0].text, /refused the full message to sam:p/);
});

test("back after the hub put the card on stale: the repair goes on, and rounds are kept", async () => {
  for (const by of ["reaper", "operator"]) {
    const w = world([red, red]);
    await w.turn();
    w.move("stale", by);
    w.checks = w.start();
    await w.checks.tick();
    assert.equal(w.pending.length, 1);
    assert.equal(w.task.status, "doing");
    assert.deepEqual(w.sent, []);
    await w.checks.tick();
    assert.equal(w.pending.length, 1);
    await w.repair();
    assert.match(w.pending[0].text, /round 2 of 3/);
  }
  const t = world();
  t.down = true; t.checks.state.on = true;
  await t.turn();
  t.down = false;
  t.move("stale", "sweep");
  await t.later();
  assert.match(t.sent[0].text, /checks passed/, "also a check that had not run yet");
});

test("a repair whose card went elsewhere is told to the assigner once", async () => {
  const w = world([red]);
  await w.turn();
  w.move("blocked", "operator");
  await w.checks.tick(); await w.checks.tick();
  w.checks = w.start();
  await w.checks.tick();
  assert.deepEqual(w.pending, []);
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /the checks failed, and the card was moved to blocked/);
});

test("G12: every ending is counted once", async () => {
  const w = world([{ outcome: "green", exit: 0 }, red, { outcome: "green", exit: 0 }, red, red, red, { outcome: "unclear", reason: "x" }]);
  await w.turn();
  await w.turn([order(6)]); await w.repair();
  await w.turn([order(7)]); await w.repair(); await w.repair();
  w.move("testing", ORCH);
  await w.turn([order(8)]);
  assert.deepEqual(w.counts, ["first-green", "red", "fixed", "red", "red", "gave-up", "not-seat"]);
});

test("G2: a newer commit voids the result", async () => {
  const w = world([{ ...red, during: () => { w.git("commit", "-q", "--allow-empty", "-m", "newer"); } }, { outcome: "green", exit: 0 }]);
  await w.turn();
  assert.equal(w.runs.length, 2);
  assert.equal(w.task.log.length, 1, "nothing about the old commit");
  assert.match(w.sent[0].text, new RegExp(w.git("rev-parse", "--short=7", "HEAD")));
});

const waits = async o => ({ outcome: "stopped", reason: await o.stopReason() });
test("a message from the assigner or a person stops the check without using a round", async () => {
  const w = world([{ during: waits }, red]);
  w.inbox = [{ id: 6, from: ORCH, to: ME, text: "use the other fixture" }];
  await w.turn();
  assert.deepEqual([w.sent, w.pending, w.checks.owes(), w.task.log], [[], [], false, []]);
  await w.turn(w.inbox.splice(0));
  assert.equal(w.runs.length, 2, "checked again at the next turn end");
  assert.match(w.pending[0].text, /round 1 of 3/);
});

test("a stopped check comes back after a turn that belongs to no card, and is reported when the seat moves on", async () => {
  const w = world([{ during: waits }, { during: waits }]);
  w.inbox = [{ id: 6, from: "sam@laptop", to: ME, text: "how is it going?" }];
  await w.turn();
  assert.equal(await w.turn([w.inbox[0]], { card: 0 }), false, "the question gets its usual done message");
  assert.equal(w.runs.length, 2);
  w.inbox = [];
  w.on = false;
  await w.turn([order(12)], { card: 8 });
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /checks were stopped by a message/);
});

test("other seats and wake:false do not stop it, moving the card or changing the check does", async () => {
  const w = world([{ during: async o => (assert.equal(await o.stopReason(), ""), { outcome: "green", exit: 0 }) }]);
  w.inbox = [{ id: 6, from: "kimi:p", to: ME, text: "hi" }, { id: 7, from: ORCH, to: ME, wake: false, text: "fyi" }];
  await w.turn();
  assert.match(w.sent[0].text, /checks passed/);
  const m = world([{ during: async o => { m.move("blocked", ORCH); return waits(o); } }]);
  await m.turn();
  assert.match(m.sent[0].text, /checks not run, the card is in blocked/);
  const g = world([{ during: async o => { g.task.gate = "npm run other"; return waits(o); } }]);
  await g.turn();
  assert.deepEqual(g.runs.map(r => r.gate), ["npm test", "npm run other"]);
});

test("G10: off means the runner does what it always did, and no answer keeps the last known value", async () => {
  const w = world();
  w.on = false;
  assert.equal(await w.turn(), false);
  assert.deepEqual([w.runs, w.sent, w.checks.owes()], [[], [], false]);
  assert.equal(existsSync(join(w.busDir, "seat-checks")), false, "not even a file");
  w.down = true;
  assert.equal(await w.turn(), false, "never heard a value, so off");
  w.down = false; w.on = true;
  assert.equal(await w.turn(), true);
  w.down = true;
  assert.equal(await w.turn(), true, "last known value");
});

test("no check on the card says so, a card that is not finished is not checked", async () => {
  const w = world();
  delete w.task.gate;
  await w.turn();
  assert.match(w.sent[0].text, /· no checks named · asked/);
  const d = world();
  d.task.status = "doing";
  await d.turn();
  assert.match(d.sent[0].text, /checks not run, the card is in doing/);
  assert.equal(w.runs.length + d.runs.length, 0);
});

test("a broken check is told, not swallowed", async () => {
  const w = world(Array.from({ length: 3 }, () => ({ during: () => { throw new Error("odd failure"); } })));
  await w.turn();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /could not run: odd failure/);
  writeFileSync(join(w.root, "x"), "");
});
