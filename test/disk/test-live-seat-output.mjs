// #18948: a live seat's .agent-bus-out build output (DerivedData, *.xcresult, target) idle past
// the 2-day window goes when no process has it open; everything else in a live seat stays.
// Temp home, injected cwds/exec/remove: no real process list is read, nothing real is deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, utimesSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanNestedBuildOutput, runClean, BUILD_OUTPUT_IDLE_MAX, DAY } from "../../lib/disk.mjs";

const NOW = 1_800_000_000_000;

function ageTree(root, t) {
  utimesSync(root, new Date(t), new Date(t));
  for (const e of fs.readdirSync(root, { withFileTypes: true })) {
    const p = join(root, e.name);
    if (e.isDirectory()) ageTree(p, t);
    else utimesSync(p, new Date(t), new Date(t));
  }
}

function fixture(t, { lsof } = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "disk-live-seat-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const wt = join(home, ".agent-bus", "worktrees", "demo", "live-seat");
  const old = NOW - BUILD_OUTPUT_IDLE_MAX - DAY;
  const mk = (age, ...rel) => {
    const p = join(wt, ...rel);
    mkdirSync(p, { recursive: true });
    writeFileSync(join(p, "blob.bin"), "b".repeat(64));
    ageTree(p, age);
    return p;
  };
  const made = {
    home, wt,
    idleDerived: mk(old, ".agent-bus-out", "build", "DerivedData"),
    idleXcresult: mk(old, ".agent-bus-out", "tests", "run.xcresult"),
    idleTarget: mk(old, ".agent-bus-out", "pkg", "target"),
    watchedDerived: mk(old, ".agent-bus-out", "watched", "DerivedData"),
    scratchDerived: mk(old, ".scratch", "deep", "DerivedData"),
    freshDerived: mk(NOW, ".agent-bus-out", "now", "DerivedData"),
    plainOld: mk(old, ".agent-bus-out", "notes"),
  };
  made.d = {
    fs, home, referenceText: new Map([["demo", ""]]), now: NOW, worktreesRoot: null,
    remove: (p, o) => fs.rmSync(p, o),
    exec: (file, args) => {
      if (file === "ps") return { status: 0, stdout: "" };
      if (file === "git") return { status: 0, stdout: "" };
      // The snapshot includes open files, not just process working directories.
      if (file === "lsof") return lsof ? lsof(args.at(-1)) : { status: 1, stdout: "" };
      return { status: 1, stdout: "" };
    },
  };
  return made;
}

test("a dead seat keeps the old rules (both scratch dirs scanned)", t => {
  const made = fixture(t);
  const scan = scanNestedBuildOutput({ ...made.d, cwds: () => [] }); // no live process anywhere
  const paths = scan.plan.map(p => p.path);
  assert.ok(paths.includes(made.idleDerived), JSON.stringify(paths));
  assert.ok(paths.includes(made.scratchDerived), "a dead seat's .scratch output still goes");
});

test("a live seat surrenders only idle .agent-bus-out build output", t => {
  const made = fixture(t);
  // The seat is live (a process cwd in the worktree); lsof shows no open file in any output dir.
  const d = { ...made.d, cwds: () => [join(made.wt, "src")] };
  const scan = scanNestedBuildOutput(d);
  const paths = scan.plan.map(p => p.path);
  assert.ok(paths.includes(made.idleDerived), JSON.stringify(paths));
  assert.ok(paths.includes(made.idleXcresult), JSON.stringify(paths));
  assert.ok(paths.includes(made.idleTarget), JSON.stringify(paths));
  assert.ok(paths.includes(made.watchedDerived), "idle output with no open file is planned");
  assert.ok(!paths.some(p => p.startsWith(made.scratchDerived)), ".scratch stays in a live seat");
  assert.ok(!paths.includes(made.freshDerived), "fresh output stays");
  assert.ok(!paths.includes(made.plainOld), "a plain old entry is not build output");
});

test("an open file keeps the output, both in scan and at removal time", async t => {
  const made = fixture(t);
  const openWatched = () => ({ status: 0, stdout: `p4242\nn${made.watchedDerived}/blob.bin\n` });
  const d = { ...made.d, exec: (file, args) => file === "lsof" ? openWatched(args.at(-1)) : made.d.exec(file, args), cwds: () => [join(made.wt, "src")] };
  const scan = scanNestedBuildOutput(d);
  assert.ok(!scan.plan.some(p => p.path === made.watchedDerived));
  assert.match(scan.kept.find(k => k.path === made.watchedDerived)?.reason || "", /holds .* open/);
  // A plan built while free must fail at removal once a process opens a file in the dir.
  const free = scanNestedBuildOutput({ ...made.d, cwds: () => [join(made.wt, "src")] });
  const victim = free.plan.find(p => p.path === made.watchedDerived);
  assert.ok(victim, "the free scan planned the dir");
  const results = await runClean({ plan: [victim] }, d);
  assert.equal(results[0].ok, false);
  assert.ok(fs.existsSync(made.watchedDerived), "the dir survives the blocked removal");
});

test("unreadable lsof keeps a live seat's output — scan and removal refuse to guess", async t => {
  const broken = (path) => ({ status: 2, stderr: "lsof: cannot read /dev" });
  const made = fixture(t, { lsof: broken });
  const d = { ...made.d, cwds: () => [join(made.wt, "src")] };
  const scan = scanNestedBuildOutput(d);
  assert.equal(scan.plan.length, 0, "nothing in a live seat is planned on a blind lsof");
  assert.ok(scan.kept.some(k => /cannot read open files/.test(k.reason)), JSON.stringify(scan.kept));
  const victim = { type: "build-output", path: made.idleDerived, worktree: made.wt, project: "demo", seat: "live-seat", bytes: 64 };
  const results = await runClean({ plan: [victim] }, d);
  assert.equal(results[0].ok, false);
  assert.ok(fs.existsSync(made.idleDerived), "the dir survives");
});

test("clean removes the planned live-seat output and nothing else", async t => {
  const made = fixture(t);
  const d = { ...made.d, cwds: () => [join(made.wt, "src")] };
  const scan = scanNestedBuildOutput(d);
  const results = await runClean({ plan: scan.plan }, d);
  assert.ok(results.length >= 4 && results.every(r => r.ok), JSON.stringify(results));
  assert.ok(!fs.existsSync(made.idleDerived) && !fs.existsSync(made.idleXcresult) && !fs.existsSync(made.idleTarget) && !fs.existsSync(made.watchedDerived));
  assert.ok(fs.existsSync(made.scratchDerived));
  assert.ok(fs.existsSync(made.freshDerived));
  assert.ok(fs.existsSync(made.plainOld));
});
