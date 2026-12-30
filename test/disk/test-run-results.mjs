// #18948: trantor run results under ~/.agent-bus/runs — idle past 3 days go, the newest folder
// per project stays, a folder without the .trantor-run.json marker stays, and removal re-checks
// the plan. Temp home, injected cwds: nothing real is deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanRunResults, runClean, RUN_RESULTS_IDLE_MAX, DAY } from "../../lib/disk.mjs";

const NOW = 1_800_000_000_000;

function fixture(t, { cwds = [] } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "disk-run-results-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, ".agent-bus", "runs");
  const mk = (name, { project = "", usedAt = 0, mtime = null, content = 32 } = {}) => {
    const dir = join(root, name);
    mkdirSync(join(dir, "tree"), { recursive: true });
    writeFileSync(join(dir, "tree", "out.bin"), "o".repeat(content));
    if (usedAt) writeFileSync(join(dir, ".trantor-run.json"), JSON.stringify({ trantorRun: 1, project, usedAt }));
    const stamp = new Date(mtime ?? usedAt ?? NOW);
    utimesSync(join(dir, "tree", "out.bin"), stamp, stamp);
    utimesSync(dir, stamp, stamp);
    return dir;
  };
  const d = {
    fs, home, now: NOW, cwds: () => cwds,
    remove: (p, o) => fs.rmSync(p, o),
    exec: (file) => file === "ps" ? { status: 0, stdout: "" } : { status: 1, stdout: "" },
  };
  return { home, root, d, mk };
}

test("run results idle past 3 days go, except the newest per project", t => {
  const { d, mk } = fixture(t);
  const demoOld = mk("demo-a", { project: "demo", usedAt: NOW - 5 * DAY });
  const demoNewest = mk("demo-b", { project: "demo", usedAt: NOW - 4 * DAY });
  const otherOld = mk("demo2-a", { project: "demo2", usedAt: NOW - 10 * DAY });
  const otherOnly = mk("demo2-b", { project: "demo2", usedAt: NOW - 2 * DAY }); // young AND newest
  const scan = scanRunResults(d);
  assert.deepEqual([...scan.plan.map(p => p.path)].sort(), [demoOld, otherOld].sort(), JSON.stringify(scan.plan.map(p => p.path)));
  assert.equal(scan.plan.find(p => p.path === demoOld).owner, "demo");
  assert.ok(scan.kept.some(k => k.path === demoNewest && /newest run results for demo/.test(k.reason)));
  assert.ok(scan.kept.some(k => k.path === otherOnly));
});

test("a folder without the marker stays, and a process inside keeps the folder", t => {
  const { d, mk, root } = fixture(t);
  const unmarked = mk("mystery", { mtime: NOW - 30 * DAY });
  const older = mk("older", { project: "demo", usedAt: NOW - 8 * DAY });
  const live = mk("live-run", { project: "demo", usedAt: NOW - 6 * DAY });
  mk("fresh", { project: "demo", usedAt: NOW - 1 * DAY }); // newest for demo: keeps that title from live
  const scan = scanRunResults({ ...d, cwds: () => [join(live, "tree")] });
  assert.deepEqual(scan.plan.map(p => p.path), [older]);
  assert.ok(scan.kept.some(k => k.path === unmarked && /no \.trantor-run\.json marker/.test(k.reason)));
  assert.ok(scan.kept.some(k => k.path === live && /live process/.test(k.reason)));
  assert.ok(fs.existsSync(root));
});

test("removal re-checks retention: a marker refreshed between scan and clean keeps the folder", async t => {
  const { d, mk } = fixture(t);
  const victim = mk("demo-a", { project: "demo", usedAt: NOW - 5 * DAY });
  const newest = mk("demo-b", { project: "demo", usedAt: NOW - 4 * DAY });
  const scan = scanRunResults(d);
  assert.deepEqual(scan.plan.map(p => p.path), [victim]);
  // A new run refreshed the marker: the same plan item must now refuse itself.
  writeFileSync(join(victim, ".trantor-run.json"), JSON.stringify({ trantorRun: 1, project: "demo", usedAt: NOW }));
  const blocked = await runClean({ plan: scan.plan }, d);
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].ok, false);
  assert.match(blocked[0].error, /not disposable/);
  assert.ok(fs.existsSync(victim));
  // And with the folder gone from disk the item also refuses (no silent success).
  fs.rmSync(victim, { recursive: true, force: true });
  const gone = await runClean({ plan: scan.plan }, d);
  assert.equal(gone[0].ok, false);
  assert.ok(fs.existsSync(newest));
});

test("clean removes stale run results and keeps the newest per project", async t => {
  const { d, mk } = fixture(t);
  const demoOld = mk("demo-a", { project: "demo", usedAt: NOW - 5 * DAY });
  const demoNewest = mk("demo-b", { project: "demo", usedAt: NOW - 4 * DAY });
  const scan = scanRunResults(d);
  const results = await runClean({ plan: scan.plan }, d);
  assert.deepEqual(results.map(r => [r.ok, r.owner]), [[true, "demo"]]);
  assert.ok(!fs.existsSync(demoOld) && fs.existsSync(demoNewest));
});

test("RUN_RESULTS_IDLE_MAX is three days", t => {
  assert.equal(RUN_RESULTS_IDLE_MAX, 3 * DAY);
});
