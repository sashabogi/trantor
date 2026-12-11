#!/usr/bin/env node
// #15475: the doctor under the monitoring doctrine. A duty-reach episode is a state with an age, a
// project nobody here can reach — or one paused on purpose — is named once as dormant, an orphaned
// identity is one quiet line with the command that reclaims it. Fake fleet hub, fake duty ledger,
// scratch home/bus/dev; the CLI under test is spawned (never spawnSync) so this process can answer.
import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import http from "node:http";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { dutyEpisodeRows, dormantLine, liveProjects, orphanLine, pausedProjects, standingAge } from "../../lib/doctor-standing.mjs";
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
    assert.match(orphanLineOut, /^  – 1 orphaned identity \(.*\): example-project-h \(pinned\) — reclaim it inside its checkout, where the pin, board and orchestrator row then follow the id: trantor project example-project-h$/);
    assert.equal(text.split("\n").filter(line => /✗.*orphaned identit/.test(line)).length, 0);
    assert.ok(text.split("\n").some(line => line.startsWith("  – 5 dormant projects (")), text);
    assert.ok(text.split("\n").some(line => /^  ✗ duty seat cannot reach project live-app:.* — failing for 3h$/.test(line)), text);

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
