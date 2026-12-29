#!/usr/bin/env node
// #15475: the doctor under the monitoring doctrine. A duty-reach episode is a state with an age, a
// project nobody here can reach — or one paused on purpose — is named once as dormant, an orphaned
// identity is one quiet line with the command that reclaims it. Fake fleet hub, fake duty ledger,
// scratch home/bus/dev; the CLI under test is spawned (never spawnSync) so this process can answer.

// #15770: a gone seat's leftover mail is one such line too — torn down, stopped or retired.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dutyEpisodeRows, dormantLine, goneQueues, goneSeatLine, liveProjects, orphanLine, pausedProjects, queueSeat, registeredSeats, runnerAlive, seatEnd, standingAge, worktreeSeats } from "../../lib/doctor-standing.mjs";
import { createDuty } from "../../hub/duty.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const MINUTE = 60 * 1000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
const HOST = "mac";
const NOW = 1_800_000_000_000;

// ── the pure sort: what the doctor should say about the hub's duty-reach failures ──────────────
const episode = (project, { since, reported = since, focusCard = null } = {}) => ({
  project, recipient: `${HOST}:${project}`, kind: "skipped-nudge", ts: reported, since, ageMs: NOW - since, focusCard,
  text: `duty seat cannot reach project ${project}: skipped socket nudge — duty turn ended without a socket nudge for ids #7`,
});

test("standingAge reads minutes, then hours, then days", () => {
  assert.equal(standingAge(5 * MINUTE), "5m");
  assert.equal(standingAge(59 * MINUTE), "59m");
  assert.equal(standingAge(3 * HOUR), "3h");
  assert.equal(standingAge(26 * HOUR), "26h");
  assert.equal(standingAge(21 * DAY), "21d");
  assert.equal(standingAge(-5), "0m");
});

test("a fresh episode on a project this machine can reach is red, and says how long it has stood", () => {
  const rows = dutyEpisodeRows({ now: NOW, live: new Set(["live-app"]), failures: [episode("live-app", { since: NOW - 3 * HOUR, focusCard: 77 })] });
  assert.equal(rows.live.length, 1);
  assert.match(rows.live[0].message, /duty seat cannot reach project live-app: skipped socket nudge — .* — failing for 3h$/);
  assert.equal(rows.live[0].fix, "open focus card #77 in live-app");
  assert.deepEqual(rows.dormant, []);
  assert.equal(rows.expired, 0);
  // A checkout alone is enough to be reachable: dormant needs BOTH absences.
  const checkout = dutyEpisodeRows({ now: NOW, live: new Set(), hasCheckout: p => p === "checked-out", failures: [episode("checked-out", { since: NOW - 2 * HOUR })] });
  assert.match(checkout.live[0]?.message || "", /— failing for 2h$/);
  assert.equal(checkout.live[0].fix, "open the checked-out project board; no active focus card was found");
  assert.deepEqual(checkout.dormant, []);
});

test("a 3-week-old episode on a project that is still here is no longer news", () => {
  // Reported again five minutes ago: the repetition must not make it young.
  const rows = dutyEpisodeRows({ now: NOW, live: new Set(["old-app"]), failures: [episode("old-app", { since: NOW - 21 * DAY, reported: NOW - 5 * MINUTE })] });
  assert.deepEqual(rows.live, []);
  assert.deepEqual(rows.dormant, []);
  assert.equal(rows.expired, 1);
  // A hub that predates the episode record stamps only the last report; the age comes from that.
  const legacy = { project: "legacy-app", recipient: `${HOST}:legacy-app`, kind: "skipped-nudge", ts: NOW - 30 * HOUR, text: "duty seat cannot reach project legacy-app: relay 403" };
  assert.equal(dutyEpisodeRows({ now: NOW, live: new Set(["legacy-app"]), failures: [legacy] }).expired, 1);
});

test("a project with no live session and no checkout is dormant — named once, quietly, whatever its age", () => {
  const rows = dutyEpisodeRows({ now: NOW, live: new Set(["trantor"]), failures: [
    episode("example-project-a", { since: NOW - 21 * DAY }), episode("example-project-b", { since: NOW - 14 * DAY }),
    episode("example-project-c", { since: NOW - 3 * DAY }), episode("example-project-d", { since: NOW - 2 * HOUR }),
  ] });
  assert.deepEqual(rows.live, []);
  assert.equal(rows.expired, 0);
  assert.deepEqual(rows.dormant.map(d => d.project), ["example-project-a", "example-project-b", "example-project-c", "example-project-d"]);
  assert.equal(dormantLine(rows.dormant), "4 dormant projects (duty cannot reach them, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): example-project-a 21d, example-project-b 14d, example-project-c 3d, example-project-d 2h");
  assert.equal(dormantLine(rows.dormant.slice(0, 1)), "1 dormant project (duty cannot reach it, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): example-project-a 21d");
});

test("an unreadable roster is unknown, not empty: with no roster only the age applies", () => {
  const rows = dutyEpisodeRows({ now: NOW, live: null, failures: [episode("example-project-d", { since: NOW - 2 * HOUR }), episode("example-project-a", { since: NOW - 21 * DAY })] });
  assert.deepEqual(rows.dormant, []);
  assert.deepEqual(rows.live.map(r => r.project), ["example-project-d"]);
  assert.equal(rows.expired, 1);
});

test("a project paused on purpose is dormant whatever its sessions, checkouts or age say — never red", () => {
  const young = episode("example-project-e", { since: NOW - 2 * HOUR });
  const old = episode("example-project-f", { since: NOW - 21 * DAY, reported: NOW - MINUTE });
  const paused = dutyEpisodeRows({ now: NOW, live: new Set(["example-project-e", "example-project-f"]), hasCheckout: () => true, paused: ["example-project-e", "example-project-f"], failures: [young, old] });
  assert.deepEqual(paused.live, []);
  assert.equal(paused.expired, 0);
  assert.deepEqual(paused.dormant, [{ project: "example-project-f", ageMs: 21 * DAY, paused: true }, { project: "example-project-e", ageMs: 2 * HOUR, paused: true }]);
  assert.equal(dormantLine(paused.dormant), "2 dormant projects (duty cannot reach them, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): example-project-f 21d (paused on purpose), example-project-e 2h (paused on purpose)");
  // Beside an ordinary dormant project, each says which kind it is.
  const mixed = dutyEpisodeRows({ now: NOW, live: new Set(["example-project-e"]), hasCheckout: p => p === "example-project-e", paused: ["example-project-e"], failures: [young, episode("example-project-a", { since: NOW - 21 * DAY })] });
  assert.deepEqual(mixed.dormant.map(d => [d.project, d.paused]), [["example-project-a", false], ["example-project-e", true]]);
});

test("frozenProjects is read as a list of names and nothing else", () => {
  assert.deepEqual(pausedProjects({ frozenProjects: ["example-project-e", "example-project-a"] }), ["example-project-e", "example-project-a"]);
  assert.deepEqual(pausedProjects({ frozenProjects: ["a", 7, null, ""] }), ["a"]);
  assert.deepEqual(pausedProjects({ frozenProjects: "example-project-e" }), []);
  assert.deepEqual(pausedProjects(null), []);
});

test("liveProjects reads the hub's own roster shape and refuses to guess without one", () => {
  const live = liveProjects({ peers: [
    { session: `${HOST}:live-app`, project: "live-app", online: true },
    { session: `${HOST}:gone-app`, project: "gone-app", online: false },
    { session: "x:noname", project: "", online: true },
  ] });
  assert.deepEqual([...live], ["live-app"]);
  assert.equal(liveProjects(null), null);
  assert.equal(liveProjects({ sessions: [] }), null);
});

test("orphans share one quiet line, and every one carries its reclaim command", () => {
  assert.equal(orphanLine(["old-name"]), "1 orphaned identity (an orchestrator session row with no checkout on this machine carrying the id): old-name — reclaim it inside its checkout, where the pin, board and orchestrator row then follow the id: trantor project old-name");
  assert.equal(orphanLine(["example-project-g", "example-project-h", "example-project-i"], { pinned: ["example-project-h"] }),
    "3 orphaned identities (an orchestrator session row with no checkout on this machine carrying the id): example-project-g, example-project-h (pinned), example-project-i — reclaim each inside its checkout, where the pin, board and orchestrator row then follow the id: trantor project example-project-g; trantor project example-project-h; trantor project example-project-i");
});

// ── #15770: a gone seat's leftover mail — the pure sort ───────────────────────────────────────
const WHY = "(stopped or retired, or no worktree here and no hub row from this machine — the seat no longer exists, so its queue is leftover mail, not a live stall)";
const ledgerRow = (fields) => `${JSON.stringify(fields)}\n`;

test("queueSeat reads the persona and project the runner wrote, and recovers the persona from the file name", () => {
  assert.deepEqual(queueSeat("kimi-9-example-project-a", { persona: "kimi-9", agent: "kimi", project: "example-project-a" }), { persona: "kimi-9", project: "example-project-a" });
  // An older runner and the duty ledger name only the agent and the project.
  assert.deepEqual(queueSeat("kimi-example-project-a", { agent: "kimi", project: "example-project-a" }), { persona: "kimi", project: "example-project-a" });
  assert.deepEqual(queueSeat("kimi-9-example-project-a", { agent: "kimi", project: "example-project-b" }), { persona: "", project: "example-project-b" }, "a project the name does not end with names no persona");
  assert.deepEqual(queueSeat("kimi-9-example-project-a", { persona: 7, project: "example-project-a" }), { persona: "kimi-9", project: "example-project-a" });
  assert.deepEqual(queueSeat("kimi-9-example-project-a", null), { persona: "", project: "" });
});

test("worktreeSeats names every seat that still has a worktree the way the runner names its queue", () => {
  const root = mkdtempSync(join(ROOT, ".agent-bus-out", "seat-homes-"));
  try {
    assert.equal(worktreeSeats(join(root, "nowhere")), null, "no worktrees root: the absence proves nothing");
    const trees = join(root, "worktrees");
    mkdirSync(trees);
    assert.deepEqual(worktreeSeats(trees), new Set(), "a root that is there names the seats it holds, and none other");
    // A hyphen belongs to whichever half it is in: the name is never split, only joined.
    for (const seat of ["example-project-a/glm-8", "example-project-a/codex-12", "example-project-b/kimi-9", "example-project-c/kimi", "example-project-c/glm-2", "example-project-c/codex-2"]) mkdirSync(join(trees, seat), { recursive: true });
    writeFileSync(join(trees, "stray.json"), "");
    writeFileSync(join(trees, "example-project-a", "notes.txt"), "");
    assert.deepEqual(worktreeSeats(trees), new Set([
      "glm-8-example-project-a", "codex-12-example-project-a", "kimi-9-example-project-b", "kimi-example-project-c", "glm-2-example-project-c", "codex-2-example-project-c",
    ]));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("registeredSeats keeps other machines' seats out and refuses to guess when no roster answered", () => {
  const rosters = [
    { peers: [
      { session: "glm-8:example-project-a", project: "example-project-a", online: true, machine: "machine-a" },
      { session: "kimi:example-project-b", project: "example-project-b", online: false },
      { session: "codex-12:example-project-a", project: "example-project-a", online: true, machine: "machine-b" },
      { session: "", project: "example-project-a" }, { project: "example-project-a" }, "junk", null,
    ] },
    null, { error: "boom" },
    { peers: [{ session: "codex-2:example-project-c", project: "example-project-c", online: true, machine: "machine-a" }] },
  ];
  assert.deepEqual(registeredSeats(rosters, { machine: "machine-a" }), new Set(["glm-8-example-project-a", "kimi-example-project-b", "codex-2-example-project-c"]));
  // An unlabelled row could be either machine, so it counts here; with no name for this machine
  // no row can be placed, and every one counts here.
  assert.deepEqual(registeredSeats(rosters, { machine: "machine-b" }), new Set(["kimi-example-project-b", "codex-12-example-project-a"]));
  assert.deepEqual(registeredSeats(rosters), new Set(["glm-8-example-project-a", "kimi-example-project-b", "codex-12-example-project-a", "codex-2-example-project-c"]));
  assert.equal(registeredSeats([null, { error: "boom" }, { peers: "nope" }], { machine: "machine-a" }), null);
  assert.equal(registeredSeats([]), null);
  assert.equal(registeredSeats(null), null);
});

test("seatEnd reads the ledger: a stop after the last start is ended, a start after that is history", () => {
  const stopped = ledgerRow({ ts: NOW - 100 * HOUR, boot: true }) + ledgerRow({ ts: NOW - 95 * HOUR, turn: 3 })
    + ledgerRow({ ts: NOW - 80 * HOUR, agent: "kimi-9", project: "example-project-a", stopped: true });
  assert.deepEqual(seatEnd({ ledger: stopped }), { end: "stopped", at: NOW - 80 * HOUR });
  // `trantor up` again: the later boot row is the start that cancels the stop.
  assert.deepEqual(seatEnd({ ledger: stopped + ledgerRow({ ts: NOW - 70 * HOUR, boot: true }) }), { end: "", at: 0 });
  // A stop with no start on record is still a stop; rows with no usable time say nothing.
  assert.deepEqual(seatEnd({ ledger: ledgerRow({ ts: NOW - HOUR, stopped: true }) }), { end: "stopped", at: NOW - HOUR });
  assert.deepEqual(seatEnd({ ledger: "not json\n\n" + ledgerRow({ boot: true }) + ledgerRow({ stopped: "yes" }) + ledgerRow({ ts: "yesterday", stopped: true }) }), { end: "", at: 0 });
  assert.deepEqual(seatEnd({}), { end: "", at: 0 });
});

test("seatEnd counts a retirement once it completed, and only while no start came after it", () => {
  const retired = { project: "example-project-a", persona: "glm-10", ts: NOW - 50 * HOUR, phase: "retired", reason: "idle for 2h without work" };
  assert.deepEqual(seatEnd({ retired }), { end: "retired", at: NOW - 50 * HOUR });
  assert.deepEqual(seatEnd({ ledger: ledgerRow({ ts: NOW - 60 * HOUR, boot: true }), retired }), { end: "retired", at: NOW - 50 * HOUR });
  // The record is never removed: a later start makes it history.
  assert.deepEqual(seatEnd({ ledger: ledgerRow({ ts: NOW - 60 * HOUR, boot: true }) + ledgerRow({ ts: NOW - HOUR, boot: true }), retired }), { end: "", at: 0 });
  // A retirement that never completed left the seat where it was: it proves nothing.
  assert.deepEqual(seatEnd({ retired: { ...retired, phase: "retiring" } }), { end: "", at: 0 });
  assert.deepEqual(seatEnd({ retired: { ...retired, ts: "soon" } }), { end: "", at: 0 });
  assert.deepEqual(seatEnd({ retired: null }), { end: "", at: 0 });
  // Stopped after it retired: the stop is the later fact, and the seat is ended either way.
  assert.deepEqual(seatEnd({ ledger: ledgerRow({ ts: NOW - 40 * HOUR, stopped: true }), retired }), { end: "stopped", at: NOW - 40 * HOUR });
});

test("runnerAlive finds the seat's own runner by its label or --persona, never by a shared prefix", () => {
  const table = [
    "node /usr/local/lib/node_modules/trantor/bin/crew-runner.mjs kimi-90 /home/runner/development/example-project-a",
    "node /opt/trantor/bin/crew-runner.mjs codex-swap-1a2b3c4d /home/runner/development/example-project-b",
    "node /opt/trantor/bin/crew-runner.mjs glm --persona glm-8 /home/runner/development/example-project-c",
    "node /opt/trantor/bin/turn-watchdog.mjs kimi-9 /home/runner/development/example-project-a",
    "vim crew-runner.mjs",
  ];
  assert.equal(runnerAlive(table, { persona: "kimi-9" }), false, "kimi-90 is another seat");
  assert.equal(runnerAlive(table, { persona: "kimi-90" }), true);
  assert.equal(runnerAlive(table, { persona: "codex", label: "codex-swap-1a2b3c4d" }), true, "a swapped seat runs under its stage label");
  assert.equal(runnerAlive(table, { persona: "codex", label: 7 }), false, "a corrupt label record falls back to the persona");
  assert.equal(runnerAlive(table, { persona: "glm-8" }), true, "--persona names the seat when the label differs");
  assert.equal(runnerAlive(table, { persona: "" }), false);
  assert.equal(runnerAlive(null, { persona: "kimi-90" }), false);
});

test("a queue is gone on the seat's records or on two absences — unknown is never gone", () => {
  const queue = (seat, extra = {}) => ({ seat, held: 1, ...extra });
  const sort = (queues, homed, registered) => goneQueues(queues, { homed, registered }).map(q => q.seat);
  // No worktree here AND no hub row from this machine.
  assert.deepEqual(sort([queue("a"), queue("b"), queue("c")], new Set(["b"]), new Set(["c"])), ["a"]);
  // Either read missing is unknown: a hub that still lists the seat, no roster at all, no root here.
  assert.deepEqual(sort([queue("a"), queue("c")], new Set(), new Set(["a"])), ["c"]);
  assert.deepEqual(sort([queue("a")], new Set(), null), []);
  assert.deepEqual(sort([queue("a")], null, new Set()), []);
  assert.deepEqual(sort([queue("a")], null, null), []);
  // The seat's own records stand alone: stopped or retired with no runner up is gone though its
  // worktree and its hub row both remain, with neither read answered.
  const stopped = queue("kept-a", { end: "stopped", alive: false });
  assert.deepEqual(sort([stopped], new Set(["kept-a"]), new Set(["kept-a"])), ["kept-a"]);
  assert.deepEqual(sort([stopped], null, null), ["kept-a"]);
  assert.deepEqual(sort([queue("kept-b", { end: "retired", alive: false })], null, null), ["kept-b"]);
  // A runner that is up has the last word, and a process table that could not be read is unknown:
  // the record needs a "not running" it can see.
  assert.deepEqual(sort([queue("kept-c", { end: "stopped", alive: true })], new Set(), new Set()), []);
  assert.deepEqual(sort([queue("kept-c", { end: "stopped", alive: null })], new Set(["kept-c"]), new Set(["kept-c"])), []);
  assert.deepEqual(sort([queue("kept-c", { end: "", alive: false })], new Set(["kept-c"]), new Set(["kept-c"])), []);
  // ... and it guards the two absences too: no worktree and no row, but a runner is up.
  assert.deepEqual(sort([queue("bare", { alive: true })], new Set(), new Set()), []);
  assert.deepEqual(sort([queue("bare", { alive: null })], new Set(), new Set()), ["bare"]);
});

test("gone seats share one quiet line: the mail they hold and the command that clears it", () => {
  const BUS = "/home/runner/.agent-bus";
  assert.equal(goneSeatLine([{ seat: "kimi-9-example-project-a", held: 6 }], BUS),
    `1 gone seat holds 6 undelivered message(s) ${WHY}: kimi-9-example-project-a (6) — clear: cd "${BUS}" && rm pending-kimi-9-example-project-a.json`);
  assert.equal(goneSeatLine([{ seat: "kimi-9-example-project-a", held: 6 }, { seat: "kimi-10-example-project-a", held: 4 }, { seat: "kimi-example-project-b", held: 1 }], BUS),
    `3 gone seats hold 11 undelivered message(s) ${WHY}: kimi-9-example-project-a (6), kimi-10-example-project-a (4), kimi-example-project-b (1) — clear: cd "${BUS}" && rm pending-kimi-9-example-project-a.json pending-kimi-10-example-project-a.json pending-kimi-example-project-b.json`);
});

// ── the hub's side: a duty failure is an episode — dated, extended by re-reports, settled by delivery ──
// createDuty runs against a fake state and a fake clock, so every rule below is exact.
function fakeDuty({ failures = {}, messages = [], events = [] } = {}) {
  const state = { peers: {}, projectMeta: {}, messages, events, tasks: [], dutySession: "claude:trantor-duty" };
  for (const [project, failure] of Object.entries(failures)) state.projectMeta[project] = { dutyFailure: failure };
  const clock = { at: NOW };
  const duty = createDuty({
    state, now: () => clock.at, OVERSEER_TICK_MS: 2_000_000_000,
    canon: name => name, copyTask: task => ({ ...task }), markDirty: () => {}, pushToStreams: () => {}, appendTaskLog: () => {},
    appendEvent: (type, project, by, extra) => state.events.push({ ...extra, type, project, by, ts: clock.at, id: state.events.length + 1 }),
  });
  return { duty, state, clock, advance: ms => { clock.at += ms; } };
}
const report = (duty, project, ids) => duty.recordFailure({
  project, recipient: `${HOST}:${project}`, kind: "skipped-nudge",
  detail: `duty turn ended without a SendMessage socket nudge for new undelivered ids ${ids.map(id => `#${id}`).join(", ")}`,
}).failure;
const LEGACY = { ts: NOW - 5 * MINUTE, project: "legacy-app", recipient: `${HOST}:legacy-app`, kind: "skipped-nudge", text: "duty seat cannot reach project legacy-app: skipped socket nudge", focusCard: null };

test("the hub dates an episode from the oldest id duty cannot reach and keeps that start across re-reports", () => {
  const h = fakeDuty({ messages: [{ id: 11, ts: NOW - 3 * HOUR }, { id: 12, ts: NOW - 2 * HOUR }] });
  const first = report(h.duty, "live-app", [11, 12]);
  assert.equal(first.since, NOW - 3 * HOUR);
  assert.equal(first.ts, NOW);
  assert.deepEqual(first.ids, [11, 12]);
  assert.equal(first.through, 12);
  h.advance(30 * MINUTE);
  h.state.messages.push({ id: 13, ts: h.clock.at - MINUTE });
  const again = report(h.duty, "live-app", [13]);
  assert.equal(again.since, NOW - 3 * HOUR, "the start stands still while the report time moves");
  assert.equal(again.ts, NOW + 30 * MINUTE);
  assert.deepEqual(again.ids, [13]);
  assert.equal(again.through, 13);
  // 30 minutes later the episode has stood 3h30m — not "just reported".
  assert.deepEqual(h.duty.dutyFailures().map(row => [row.project, row.ageMs]), [["live-app", 3 * HOUR + 30 * MINUTE]]);
});

test("an episode is settled only when the recipient has read THROUGH its newest id", () => {
  const h = fakeDuty({ messages: [{ id: 11, ts: NOW - HOUR }, { id: 12, ts: NOW - HOUR }] });
  report(h.duty, "live-app", [11, 12]);
  h.state.peers[`${HOST}:live-app`] = { deliveredUpTo: 11 };
  assert.equal(h.duty.dutyFailures().length, 1, "one of two ids read is still an open episode");
  h.state.peers[`${HOST}:live-app`].deliveredUpTo = 12;
  assert.deepEqual(h.duty.dutyFailures(), []);
  assert.equal(h.state.projectMeta["live-app"].dutyFailure, undefined);
  // What is settled stays settled: the next failure opens a NEW episode with a start of its own.
  h.advance(HOUR);
  assert.equal(report(h.duty, "live-app", [13]).since, NOW + HOUR);
});

test("the tick settles episodes too, and a report with no ids can only ever age out", () => {
  const h = fakeDuty({ messages: [{ id: 11, ts: NOW - HOUR }] });
  report(h.duty, "live-app", [11]);
  const refused = h.duty.recordFailure({ project: "refused-app", recipient: `${HOST}:refused-app`, kind: "relay-403", detail: "cross-project link gate refused the report" }).failure;
  assert.deepEqual(refused.ids, []);
  assert.equal(refused.through, 0);
  h.state.peers[`${HOST}:live-app`] = { deliveredUpTo: 11 };
  h.state.peers[`${HOST}:refused-app`] = { deliveredUpTo: 1e9 };
  h.duty.dutyTick();
  assert.deepEqual(h.duty.dutyFailures().map(row => row.project), ["refused-app"]);
});

test("a lane answers only for itself: once the hub no longer has a project, its record is gone", () => {
  // A merge can carry the record under the surviving project; it still belongs to the one that is gone.
  const carried = { ...LEGACY, project: "merged-away", recipient: `${HOST}:merged-away` };
  assert.deepEqual(fakeDuty({ failures: { "survivor-app": carried } }).duty.dutyFailures(), []);
  const own = fakeDuty({ failures: { "legacy-app": LEGACY } });
  assert.deepEqual(own.duty.dutyFailures().map(row => row.project), ["legacy-app"]);
  delete own.state.projectMeta["legacy-app"];
  assert.deepEqual(own.duty.dutyFailures(), []);
});

test("a row from before episodes were dated recovers its start from the first report the event log holds", () => {
  const events = [
    { type: "duty-failure", project: "other-app", recipient: `${HOST}:other-app`, ts: NOW - 99 * DAY, id: 1 },
    { type: "duty-failure", project: "legacy-app", recipient: `${HOST}:legacy-app`, ts: NOW - 21 * DAY, id: 2 },
  ];
  const h = fakeDuty({ failures: { "legacy-app": LEGACY }, events });
  assert.equal(report(h.duty, "legacy-app", []).since, NOW - 21 * DAY);
  // With nothing older on record the last report is the only start there is.
  const bare = fakeDuty({ failures: { "legacy-app": LEGACY } });
  assert.equal(report(bare.duty, "legacy-app", []).since, NOW - 5 * MINUTE);
});

// ── the doctor end to end: fake fleet hub, fake duty ledger, orphaned and reclaimed identities ──
test("trantor doctor reports standing duty episodes and orphaned identities without burying the reds", { timeout: 120_000 }, async () => {
  const scratch = mkdtempSync(join(ROOT, ".agent-bus-out", "doctor-standing-"));
  const hub = http.createServer();
  try {
    const home = join(scratch, "home"), bus = join(home, ".agent-bus"), dev = join(scratch, "dev"), run = join(scratch, "run");
    mkdirSync(bus, { recursive: true }); mkdirSync(dev, { recursive: true }); mkdirSync(run, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: run });
    let failures = () => [], roster = () => [], rosterDown = false;
    hub.on("request", (req, res) => {
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/peers" && rosterDown) { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "boom" })); }
      res.writeHead(200, { "content-type": "application/json" });
      if (path === "/health") return res.end(JSON.stringify({ ok: true, peers: 4 }));
      if (path === "/overseer/status") return res.end(JSON.stringify({ dutySession: "claude:trantor-duty", dutyFailures: failures() }));
      if (path === "/peers") return res.end(JSON.stringify({ peers: roster() }));
      if (path === "/projects") return res.end(JSON.stringify({ projects: [] }));
      res.end(JSON.stringify({ ok: true }));
    });
    const url = await new Promise(resolve => hub.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${hub.address().port}`)));
    const rows = (report, section) => [...report.ok, ...report.issues, ...report.notes].filter(e => e.section === section);
    const DUTY = "duty seat (the fleet watcher)", IDENTITY = "project identity";
    const mentions = (report, name) => JSON.stringify(report).split(name).length - 1;
    const reclaim = (id, directory) => {
      mkdirSync(join(dev, directory, ".trantor"), { recursive: true });
      writeFileSync(join(dev, directory, ".trantor", "project.json"), JSON.stringify({ id }));
    };
    const doctor = (json) => new Promise((resolve, reject) => {
      const kid = spawn(process.execPath, [join(ROOT, "bin", "doctor.mjs"), ...(json ? ["--json"] : [])], {
        cwd: run, env: { HOME: home, AGENT_BUS_DIR: bus, TRANTOR_DEV_ROOT: dev, PATH: "/usr/bin:/bin",
          GIT_CEILING_DIRECTORIES: scratch, TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file" },
      });
      let out = "";
      kid.stdout.on("data", data => { out += data; });
      kid.on("error", reject);
      kid.on("close", () => { try { resolve(json ? JSON.parse(out) : out); } catch (error) { reject(new Error(`${error.message}: ${out.slice(0, 400)}`)); } });
    });
    // The fake duty ledger: a young episode on a live project, one kept reachable only by its
    // checkout, a 3-week-old episode reported again minutes ago, a row from an older hub, four
    // dormant projects, and one that is live, checked out and paused on purpose.
    const since = (ms) => Date.now() - ms;
    const named = (project, ms, extra = {}) => ({ ...episode(project, { since: since(ms), reported: Date.now(), ...extra }), ageMs: ms });
    failures = () => [
      named("live-app", 3 * HOUR, { focusCard: 77 }),
      named("checked-out-app", 2 * HOUR),
      named("old-app", 21 * DAY, { reported: Date.now() - 5 * MINUTE }),
      { project: "legacy-app", recipient: `${HOST}:legacy-app`, kind: "relay-403", ts: since(30 * HOUR), text: "duty seat cannot reach project legacy-app: relay 403" },
      named("example-project-a", 21 * DAY), named("example-project-b", 14 * DAY), named("example-project-c", 3 * DAY),
      named("example-project-e", 3 * HOUR), named("example-project-d", 2 * HOUR),
    ];
    roster = () => [
      { session: "claude:trantor-duty", project: "trantor-duty", online: true, lastSeen: Date.now() },
      { session: `${HOST}:live-app`, project: "live-app", online: true, lastSeen: Date.now() },
      { session: `${HOST}:old-app`, project: "old-app", online: true, lastSeen: Date.now() },
      { session: `${HOST}:legacy-app`, project: "legacy-app", online: false, lastSeen: since(HOUR) },
      { session: `${HOST}:example-project-e`, project: "example-project-e", online: true, lastSeen: Date.now() },
      { session: `${HOST}:example-project-a`, project: "example-project-a", online: false, lastSeen: since(20 * DAY) },
    ];
    for (const project of ["live-app", "checked-out-app", "old-app", "legacy-app", "example-project-e"]) mkdirSync(join(dev, project));
    writeFileSync(join(bus, "config.json"), JSON.stringify({ url, ownerIdentity: "admin", hubs: { "example-project-h": url }, frozenProjects: ["example-project-e"] }));
    writeFileSync(join(bus, "orch-sessions.txt"), "reclaimed-app\t11111111-1111-1111-1111-111111111111\nexample-project-g\t22222222-2222-2222-2222-222222222222\nexample-project-h\t33333333-3333-3333-3333-333333333333\n");
    reclaim("reclaimed-app", "reclaimed-app");

    const first = await doctor(true);
    const red = first.issues.filter(issue => /duty seat cannot reach project/.test(issue.message));
    assert.deepEqual(red.map(issue => issue.message.match(/project (\S+):/)[1]), ["live-app", "checked-out-app"]);
    assert.match(red[0].message, /— failing for 3h$/);
    assert.equal(red[0].fix, "open focus card #77 in live-app");
    assert.match(red[1].message, /— failing for 2h$/);
    // The standing noise: old episodes are gone and dormant projects are never red.
    assert.equal(mentions(first, "old-app") + mentions(first, "legacy-app"), 0);
    assert.equal(first.issues.some(issue => /example-project-[a-f]/.test(issue.message)), false, JSON.stringify(first.issues.filter(issue => /duty seat cannot reach/.test(issue.message))));
    const dormant = first.notes.filter(note => /dormant project/.test(note.message));
    assert.equal(dormant.length, 1);
    assert.equal(dormant[0].section, DUTY);
    // example-project-e is live AND checked out, and still only dormant: frozenProjects is "quiet on purpose".
    assert.match(dormant[0].message, /^5 dormant projects \(duty cannot reach them, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects\): example-project-a 21d, example-project-b 14d, example-project-c 3d, example-project-e 3h \(paused on purpose\), example-project-d 2h$/);
    assert.deepEqual(first.dutyEpisodes, { live: 2, dormant: ["example-project-a", "example-project-b", "example-project-c", "example-project-e", "example-project-d"], expired: 2 });
    assert.equal(first.issueCount, first.issues.length);
    // Orphaned identities: one quiet line with the reclaim command; the reclaimed one is not named.
    const orphans = rows(first, IDENTITY).filter(row => /orphaned identit/.test(row.message));
    assert.equal(orphans.length, 1);
    assert.equal(first.issues.some(issue => /orphaned identit/.test(issue.message)), false);
    assert.match(orphans[0].message, /^2 orphaned identities \(.*\): example-project-g, example-project-h \(pinned\) — reclaim each inside its checkout, where the pin, board and orchestrator row then follow the id: trantor project example-project-g; trantor project example-project-h$/);
    assert.equal(mentions(first, "reclaimed-app"), 0);

    // Reclaiming one orphan: the line names only the other, with its single command.
    reclaim("example-project-g", "example-project-g-renamed");
    const text = await doctor(false);
    const orphanLineOut = text.split("\n").find(line => /orphaned identit/.test(line)) || "";
    assert.match(orphanLineOut, /^  1 orphaned identity \(.*\): example-project-h \(pinned\) — reclaim it inside its checkout, where the pin, board and orchestrator row then follow the id: trantor project example-project-h$/);
    assert.equal(text.split("\n").filter(line => /✗.*orphaned identit/.test(line)).length, 0);
    assert.ok(text.split("\n").some(line => line.startsWith("  5 dormant projects (")), text);
    assert.ok(text.split("\n").some(line => /^  duty seat \(the fleet watcher\): duty seat cannot reach project live-app:.* — failing for 3h$/.test(line)), text);

    // Reclaiming the last one: the line is gone and the section reads clean.
    reclaim("example-project-h", "example-project-h");
    const clean = await doctor(true);
    assert.equal(rows(clean, IDENTITY).filter(row => /orphaned identit/.test(row.message)).length, 0);
    assert.ok(rows(clean, IDENTITY).some(row => row.message === "every orchestrated project still has its checkout"), JSON.stringify(rows(clean, IDENTITY)));

    // A roster the hub will not answer is unknown: nothing is called dormant on a guess, the young
    // episode that dormancy was hiding is red again, and only the declared pause still holds.
    rosterDown = true;
    const blind = await doctor(true);
    const stillDormant = blind.notes.filter(note => /dormant project/.test(note.message));
    assert.deepEqual(stillDormant.map(note => note.message), ["1 dormant project (duty cannot reach it, which is not a failure — no live session and no checkout here, or paused on purpose in frozenProjects): example-project-e 3h (paused on purpose)"]);
    assert.ok(blind.issues.some(issue => /duty seat cannot reach project example-project-d:.* — failing for 2h$/.test(issue.message)), JSON.stringify(blind.issues.filter(issue => /duty seat cannot reach/.test(issue.message))));
    assert.deepEqual(blind.dutyEpisodes, { live: 3, dormant: ["example-project-e"], expired: 5 });
  } finally {
    await new Promise(resolve => hub.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ── #15770 end to end: a gone seat's leftover mail is one quiet line; a live seat's stays red ──
// Scratch home with real pending queues, ledgers, records and a worktrees root; a fake fleet hub
// whose roster the drill shapes per phase; and for one phase stand-in processes the drill itself
// owns, whose command lines carry the runner signature. Names print in directory order.
test("trantor doctor reports a gone seat's leftover mail once, quietly, and keeps a live seat's stuck mail red", { timeout: 180_000 }, async () => {
  const scratch = mkdtempSync(join(ROOT, ".agent-bus-out", "doctor-gone-"));
  const hub = http.createServer();
  const standIns = [];
  try {
    const home = join(scratch, "home"), bus = join(home, ".agent-bus"), dev = join(scratch, "dev"), run = join(scratch, "run");
    mkdirSync(bus, { recursive: true }); mkdirSync(dev, { recursive: true }); mkdirSync(run, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: run });
    const A = "example-project-a", B = "example-project-b";
    const listed = (persona, project, machine = "machine-a") => ({ session: `${persona}:${project}`, project, machine, online: machine === "machine-a", lastSeen: Date.now() });
    // Who the hub knows: the same name as a torn-down seat, live on another machine; and the seats
    // below that it still lists from this machine. Each is taken out per phase.
    const rows = { torn: [listed("torn-10", A, "machine-b")], kept: [listed("listed-kimi", B), listed("stopped-codex", A), listed("restarted-claude", A), listed("held-glm", A)] };
    let rosterDown = false;
    hub.on("request", (req, res) => {
      const path = new URL(req.url, "http://x").pathname;
      if (path === "/peers" && rosterDown) { res.writeHead(500, { "content-type": "application/json" }); return res.end(JSON.stringify({ error: "boom" })); }
      res.writeHead(200, { "content-type": "application/json" });
      if (path === "/health") return res.end(JSON.stringify({ ok: true, peers: 2 }));
      if (path === "/overseer/status") return res.end(JSON.stringify({ dutySession: "", dutyFailures: [] }));
      if (path === "/peers") return res.end(JSON.stringify({ peers: [...rows.torn, ...rows.kept] }));
      if (path === "/projects") return res.end(JSON.stringify({ projects: [] }));
      res.end(JSON.stringify({ ok: true }));
    });
    const url = await new Promise(resolve => hub.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${hub.address().port}`)));
    const FLEET = "the fleet (is it actually running?)";
    const since = (ms) => Date.now() - ms;
    const queue = (persona, project, held, ageMs) => writeFileSync(join(bus, `pending-${persona}-${project}.json`), JSON.stringify({
      persona, agent: persona.split("-")[0], project, ts: since(ageMs),
      wake: Array.from({ length: held }, (_, i) => ({ id: i + 1, ts: since(ageMs + i * MINUTE), text: "held" })), bcast: [],
    }));
    const ledger = (persona, project, rows) => writeFileSync(join(bus, "logs", `${persona}-${project}.jsonl`), rows.map(ledgerRow).join(""));
    mkdirSync(join(bus, "logs"), { recursive: true });
    // Torn down long ago: no worktree, no record, no hub row from this machine.
    queue("torn-9", A, 6, 121 * HOUR); queue("torn-10", A, 4, 53 * HOUR);
    // Stopped 90h ago; `trantor down` kept its dirty worktree and never got its hub row off.
    queue("stopped-codex", A, 3, 90 * HOUR);
    ledger("stopped-codex", A, [{ ts: since(100 * HOUR), persona: "stopped-codex", project: A, boot: true }, { ts: since(90 * HOUR), agent: "stopped-codex", project: A, stopped: true }]);
    // Idle-retired 50h ago: the record stays, and so does the worktree.
    queue("retired-glm", A, 2, 50 * HOUR);
    ledger("retired-glm", A, [{ ts: since(60 * HOUR), persona: "retired-glm", project: A, boot: true }]);
    writeFileSync(join(bus, `retired-retired-glm-${A}.json`), JSON.stringify({ project: A, persona: "retired-glm", ts: since(50 * HOUR), phase: "retired", reason: "idle for 2h without work", resume: "trantor up retired-glm" }));
    // Started again 10h ago: the stop before that is history.
    queue("restarted-claude", A, 1, 20 * HOUR);
    ledger("restarted-claude", A, [
      { ts: since(100 * HOUR), persona: "restarted-claude", project: A, boot: true },
      { ts: since(90 * HOUR), agent: "restarted-claude", project: A, stopped: true },
      { ts: since(10 * HOUR), persona: "restarted-claude", project: A, boot: true },
    ]);
    // A retirement that never completed.
    queue("held-glm", A, 1, 40 * HOUR);
    writeFileSync(join(bus, `retired-held-glm-${A}.json`), JSON.stringify({ project: A, persona: "held-glm", ts: since(40 * HOUR), phase: "retiring" }));
    // Still here: one with its worktree, one the hub still lists without one. Then the other bands.
    queue("homed-kimi", A, 2, 10 * HOUR); queue("listed-kimi", B, 1, 30 * HOUR);
    queue("queued-opencode", A, 1, 5 * MINUTE); queue("old-deepseek", A, 1, 20 * DAY);
    for (const seat of [`${A}/homed-kimi`, `${A}/stopped-codex`, `${A}/retired-glm`]) mkdirSync(join(bus, "worktrees", seat), { recursive: true });
    writeFileSync(join(bus, "machine-id"), "machine-a\n");
    writeFileSync(join(bus, "config.json"), JSON.stringify({ url, ownerIdentity: "admin", hubs: { [A]: url, [B]: url } }));

    const doctor = (json) => new Promise((resolve, reject) => {
      const kid = spawn(process.execPath, [join(ROOT, "bin", "doctor.mjs"), ...(json ? ["--json"] : [])], {
        cwd: run, env: { HOME: home, AGENT_BUS_DIR: bus, TRANTOR_DEV_ROOT: dev, PATH: "/usr/bin:/bin",
          GIT_CEILING_DIRECTORIES: scratch, TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file" },
      });
      let out = "";
      kid.stdout.on("data", data => { out += data; });
      kid.on("error", reject);
      kid.on("close", () => { try { resolve(json ? JSON.parse(out) : out); } catch (error) { reject(new Error(`${error.message}: ${out.slice(0, 400)}`)); } });
    });
    const fleet = (report) => [...report.ok, ...report.issues, ...report.notes].filter(entry => entry.section === FLEET);
    const red = (report) => report.issues.filter(issue => issue.section === FLEET && /undelivered, oldest/.test(issue.message)).map(issue => issue.message.split(":")[0]).sort();
    const gone = (report) => report.notes.filter(note => note.section === FLEET && /gone seat/.test(note.message)).map(note => note.message);
    const HELD = { [`torn-9-${A}`]: 6, [`torn-10-${A}`]: 4, [`stopped-codex-${A}`]: 3, [`retired-glm-${A}`]: 2 };
    const GONE = Object.keys(HELD);
    const RECORDS = [`retired-glm-${A}`, `stopped-codex-${A}`];
    const order = (seats) => {
      const names = readdirSync(bus).filter(name => name.startsWith("pending-") && name.endsWith(".json")).map(name => name.replace(/^pending-|\.json$/g, ""));
      return [...seats].sort((a, b) => names.indexOf(a) - names.indexOf(b));
    };
    const line = (seats) => {
      const one = seats.length === 1;
      const names = order(seats);
      return `${seats.length} gone seat${one ? "" : "s"} hold${one ? "s" : ""} ${names.reduce((sum, seat) => sum + HELD[seat], 0)} undelivered message(s) ${WHY}: ${names.map(seat => `${seat} (${HELD[seat]})`).join(", ")} — clear: cd ${JSON.stringify(bus)} && rm ${names.map(seat => `pending-${seat}.json`).join(" ")}`;
    };
    const clear = (...seats) => { for (const seat of seats) unlinkSync(join(bus, `pending-${seat}.json`)); };

    // Torn-down, stopped and retired seats share one line. A seat with its worktree, one the hub
    // still lists, one started again since its stop and a retirement that never completed stay red.
    let report = await doctor(true);
    assert.deepEqual(gone(report), [line(GONE)]);
    assert.deepEqual(red(report), [`held-glm-${A}`, `homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`]);
    assert.equal(report.issueCount, report.issues.length);
    assert.ok(fleet(report).some(entry => entry.message === `1 abandoned queue(s) older than a week: old-deepseek-${A} (20d) — leftovers from finished work, safe to delete`));
    assert.ok(fleet(report).some(entry => new RegExp(`^queued-opencode-${A}: 1 queued, oldest 0\\.1h — within the retry ladder$`).test(entry.message)), JSON.stringify(fleet(report)));
    assert.equal(fleet(report).some(entry => /no live seat is sitting on undelivered mail/.test(entry.message)), false);
    const text = await doctor(false);
    assert.ok(text.split("\n").some(row => row.startsWith("  4 gone seats hold 15 undelivered message(s) (stopped or retired")), text);
    assert.equal(text.split("\n").filter(row => /✗ (torn-9|torn-10|stopped-codex|retired-glm)-/.test(row)).length, 0, text);
    assert.ok(text.split("\n").some(row => /^  the fleet \(is it actually running\?\): homed-kimi-example-project-a: 2 message\(s\) undelivered, oldest 10\.0h old — mail is not moving$/.test(row)), text);

    // A seat whose runner is up is live whatever its ledger or the two absences say: the stopped
    // seat and the torn-down name both go back to red while a runner answers to them.
    const standUp = async (label) => {
      const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "crew-runner.mjs", label, join(scratch, "nowhere")], { stdio: "ignore" });
      standIns.push(kid);
      await new Promise((resolve, reject) => { kid.on("spawn", resolve); kid.on("error", reject); });
    };
    const standDown = async () => {
      for (const kid of standIns.splice(0)) { kid.kill("SIGKILL"); await new Promise(resolve => kid.on("close", resolve)); }
    };
    await standUp("stopped-codex"); await standUp("torn-9");
    report = await doctor(true);
    assert.deepEqual(gone(report), [line([`retired-glm-${A}`, `torn-10-${A}`])]);
    assert.deepEqual(red(report), [`held-glm-${A}`, `homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`, `stopped-codex-${A}`, `torn-9-${A}`]);
    await standDown();

    // A roster the hub will not answer is unknown: nothing is called gone on the two absences,
    // while the records — read from disk — still stand.
    rosterDown = true;
    report = await doctor(true);
    assert.deepEqual(red(report), [`held-glm-${A}`, `homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`, `torn-10-${A}`, `torn-9-${A}`]);
    assert.deepEqual(gone(report), [line(RECORDS)]);
    rosterDown = false;

    // No worktrees root at all is unknown too. With it gone and the hub no longer listing it, the
    // seat started again after its stop is red on its own: a start cancels the record, nothing else does.
    renameSync(join(bus, "worktrees"), join(bus, "worktrees-away"));
    const restartedAt = rows.kept.findIndex(row => row.session === `restarted-claude:${A}`);
    const [restarted] = rows.kept.splice(restartedAt, 1);
    report = await doctor(true);
    assert.deepEqual(red(report), [`held-glm-${A}`, `homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`, `torn-10-${A}`, `torn-9-${A}`]);
    assert.deepEqual(gone(report), [line(RECORDS)]);
    renameSync(join(bus, "worktrees-away"), join(bus, "worktrees"));
    rows.kept.splice(restartedAt, 0, restarted);

    // Without this machine's own name a roster row cannot be placed: the other machine's seat
    // counts as listed here, so its queue stays red rather than being cleared on a guess.
    unlinkSync(join(bus, "machine-id"));
    report = await doctor(true);
    assert.equal(existsSync(join(bus, "machine-id")), false, "the premise held: nothing put this machine's name back on record");
    assert.deepEqual(red(report), [`held-glm-${A}`, `homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`, `torn-10-${A}`]);
    assert.deepEqual(gone(report), [line([`retired-glm-${A}`, `stopped-codex-${A}`, `torn-9-${A}`])]);
    writeFileSync(join(bus, "machine-id"), "machine-a\n");

    // Only gone seats left in the band: the section reads clean, with the one line beside it.
    clear(`homed-kimi-${A}`, `listed-kimi-${B}`, `restarted-claude-${A}`, `held-glm-${A}`);
    report = await doctor(true);
    assert.deepEqual(red(report), []);
    assert.deepEqual(gone(report), [line(GONE)]);
    assert.ok(fleet(report).some(entry => entry.message === "no live seat is sitting on undelivered mail"), JSON.stringify(fleet(report)));

    // Clearing the queues ends the line.
    clear(...GONE);
    report = await doctor(true);
    assert.deepEqual(gone(report), []);
    assert.ok(fleet(report).some(entry => entry.message === "no live seat is sitting on undelivered mail"), JSON.stringify(fleet(report)));
  } finally {
    for (const kid of standIns.splice(0)) { kid.kill("SIGKILL"); await new Promise(resolve => kid.on("close", resolve)); }
    await new Promise(resolve => hub.close(resolve));
    rmSync(scratch, { recursive: true, force: true });
  }
});
