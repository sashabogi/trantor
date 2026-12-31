import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { DAY, buildDiskReport, runClean, runDisk, trimSeatOutputs } from "../../lib/disk.mjs";

function fixture(t) {
  const out = resolve(".agent-bus-out");
  fs.mkdirSync(out, { recursive: true });
  const home = fs.mkdtempSync(join(out, "disk-owned-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bus = join(home, ".agent-bus");
  const builds = join(home, "builds");
  const config = join(bus, "config.json");
  const now = Date.now();
  const calls = [], logs = [];
  const activity = { commands: "", dirty: "", trees: "", free: 120, sims: [] };
  const simulator = "6cc1955a-4686-494a-bb75-fc6bb428de23";
  fs.mkdirSync(bus);
  fs.writeFileSync(config, JSON.stringify({ diskProjects: { demo: { buildFolders: [{ path: builds, keepNewest: 2 }], simulatorIds: [simulator] } } }));
  const exec = (file, args) => {
    calls.push([file, ...args]);
    if (file === "ps") return { status: 0, stdout: activity.commands };
    if (file === "git") {
      if (args.includes("status")) return { status: 0, stdout: args.includes(activity.dirty) ? "?? new" : "" };
      return { status: 0, stdout: args.includes("list") ? activity.trees : "" };
    }
    if (file === "xcrun") return { status: 0, stdout: JSON.stringify({ devices: { ios: activity.sims } }) };
    return { status: 1, stdout: "" };
  };
  function folder(path, days = 3) {
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(join(path, "product"), "built");
    const stamp = new Date(now - days * DAY);
    for (const p of [path, join(path, "product")]) fs.utimesSync(p, stamp, stamp);
    return path;
  }
  const d = { home, referenceText: new Map([["demo", ""], ["trantor", ""]]), now, exec, log: line => logs.push(line), cwds: () => [], tempRoot: home,
    fs: { ...fs, statfsSync: () => ({ bsize: 1024 ** 3, blocks: 300, bavail: activity.free }) } };
  return { d, home, bus, builds, config, calls, logs, folder, activity, simulator };
}

test("dry-run names owners, cleans recognized builds and retains unowned caches", async t => {
  const { d, builds, home, logs, folder } = fixture(t);
  const old = folder(join(builds, "target"));
  const fresh = folder(join(builds, ".next"), 0);
  const recent = folder(join(builds, "dist"), 1);
  const target = folder(join(home, ".cache", "trantor-example-target"));
  const other = folder(join(home, ".cache", "example-target"));
  const busy = folder(join(home, ".cache", "trantor-recent-target"), 1);
  fs.symlinkSync(other, join(builds, "link"));
  const dry = await runDisk({ ...d, args: ["--dry-run", "--clean"] });
  assert.deepEqual(dry.report.plan.map(row => [row.path, row.owner]), [[old, "demo"], [target, "trantor"]]);
  assert.ok(fs.existsSync(target) && fs.existsSync(old));
  const results = await runClean(dry.report, d);
  assert.ok(results.every(row => row.ok && row.bytes === 5 && row.owner));
  assert.ok(!fs.existsSync(target) && !fs.existsSync(old));
  for (const path of [fresh, recent, other, busy]) assert.ok(fs.existsSync(path));
  assert.ok(logs.some(line => line.includes('"owner":"demo"') && line.includes('"bytes":5')));
});

test("rechecks retention, running tools, nested git and ownership before removing", async t => {
  const { d, home, folder, activity, builds, config } = fixture(t);
  const old = folder(join(builds, "target"));
  const newer = folder(join(builds, ".next"), 1);
  folder(join(builds, "dist"), 2);
  const plan = buildDiskReport(d);
  fs.rmSync(newer, { recursive: true });
  assert.equal((await runClean(plan, d))[0].ok, false);
  folder(newer, 1);
  activity.commands = `123 cargo --target-dir ${old}`;
  assert.equal(buildDiskReport(d).plan.length, 0);
  assert.equal((await runClean(plan, d))[0].ok, false);
  activity.commands = "";
  fs.mkdirSync(join(old, ".git"));
  fs.utimesSync(old, new Date(0), new Date(0));
  const target = folder(join(home, ".cache", "trantor-ci-target"));
  fs.mkdirSync(join(target, "source", ".git"), { recursive: true });
  assert.equal(buildDiskReport(d).plan.length, 0);
  fs.writeFileSync(config, "{}");
  assert.equal((await runClean(plan, d))[0].ok, false);
  assert.ok(fs.existsSync(old));
});

test("registered whole scratch checkouts stay even after their session finishes", async t => {
  const { d, home, activity, folder, calls } = fixture(t);
  const checkout = join(home, "development", "trantor");
  fs.mkdirSync(join(checkout, ".git"), { recursive: true });
  const root = join(home, "claude-" + process.getuid(), "s");
  const target = folder(join(root, "session-id", "scratchpad", "gate", "trantor"));
  const other = folder(join(root, "session-id", "unrelated"));
  activity.trees = [checkout, target, other].map(p => "worktree " + p + "\0branch refs/heads/test/a\0\0").join("");
  const report = buildDiskReport(d);
  assert.deepEqual(report.plan, []);
  assert.ok(report.kept.some(row => row.path === target && /person review/.test(row.reason)));
  const stale = { plan: [{ type: "scratch-worktree", path: target, checkout, owner: "trantor" }] };
  activity.commands = "101 claude --resume session-id";
  assert.equal((await runClean(stale, d))[0].ok, false);
  activity.commands = "";
  activity.dirty = target;
  assert.equal(buildDiskReport(d).plan.length, 0);
  activity.dirty = "";
  assert.equal((await runClean(stale, d))[0].ok, false);
  assert.ok(!calls.some(args => args.includes("remove")));
  assert.ok(fs.existsSync(target));
  assert.ok(fs.existsSync(other));
});

test("pressure preserves clean worktrees, turn cleanup stays local and respects git", async t => {
  const { d, bus, folder, activity } = fixture(t);
  const worktree = folder(join(bus, "worktrees", "demo", "worker"), 4);
  assert.equal(buildDiskReport(d).plan.length, 0);
  activity.free = 99;
  assert.equal(buildDiskReport(d).plan.length, 0);
  const expired = folder(join(worktree, ".agent-bus-out", "focused", "DerivedData"));
  const recent = folder(join(worktree, "target"), 1);
  // Active seats retain recent outputs; a finished/dead seat can release them immediately.
  const live = { ...d, cwds: () => [worktree] };
  const scoped = { ...live, seat: "worker", project: "demo", worktree };
  activity.dirty = worktree;
  assert.deepEqual(await trimSeatOutputs(scoped), []);
  activity.dirty = "";
  assert.deepEqual((await trimSeatOutputs(scoped)).map(r => r.path), [expired]);
  assert.ok(fs.existsSync(recent) && !fs.existsSync(expired));
  const shared = folder(join(d.home, "shared"));
  fs.symlinkSync(shared, join(worktree, "node_modules"));
  await trimSeatOutputs({ ...scoped, retiring: true });
  assert.ok(!fs.existsSync(recent) && fs.existsSync(shared) && fs.existsSync(join(worktree, "node_modules")));
});

test("only declared broken simulator IDs are removed", async t => {
  const { d, activity, calls, simulator, folder } = fixture(t);
  folder(join(d.home, "Library", "Developer", "CoreSimulator", "Devices", simulator));
  activity.sims = [simulator, "unowned"].map(udid => ({ udid, state: "Shutdown", isAvailable: false }));
  const report = buildDiskReport(d);
  assert.deepEqual(report.plan.map(p => p.id), [simulator]);
  assert.equal((await runClean(report, d))[0].ok, true);
  assert.deepEqual(calls.filter(args => args.includes("delete")), [["xcrun", "simctl", "delete", simulator]]);
});

test("pressure prioritizes eligible outputs and rejects stale or disguised whole-seat plans", async t => {
  const { d, bus, folder, activity, calls } = fixture(t);
  const root = join(bus, "worktrees", "demo");
  const seat = folder(join(root, "target"), 30);
  const build = folder(join(seat, "target"), 30);
  const cargo = folder(join(bus, "cache", "trantor", "cargo-target"), 30);
  fs.writeFileSync(join(cargo, "larger"), "more bytes");
  const stamp = new Date(d.now - 30 * DAY);
  for (const path of [join(cargo, "larger"), cargo, seat]) fs.utimesSync(path, stamp, stamp);
  for (const free of [150, 100, 99, 50, 42, 0]) {
    activity.free = free;
    const { report, results } = await runDisk({ ...d, args: ["--clean", "--dry-run"] });
    assert.deepEqual(results, []);
    assert.deepEqual(new Set(report.plan.map(item => item.path)), new Set([build, cargo]));
    if (free < 100) assert.equal(report.plan[0].path, cargo);
  }
  const plan = ["seat-worktree", "build-junk", "scratch-worktree", "declared-build", "external-scratch"].map(type => ({ type, path: seat }));
  const refused = await runClean({ plan }, d);
  assert.ok(refused.every(item => !item.ok && /never disposable/.test(item.error)));
  const cleaned = await runDisk({ ...d, args: ["--clean"] });
  assert.equal(cleaned.results.length, 2);
  assert.ok(cleaned.results.every(item => item.ok));
  assert.ok(fs.existsSync(join(seat, "product")) && !fs.existsSync(build) && !fs.existsSync(cargo));
  assert.ok(!calls.some(args => args.includes("remove")));
});
