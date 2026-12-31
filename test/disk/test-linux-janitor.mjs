import assert from "node:assert/strict";
import { test } from "node:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { linuxProcessPaths } from "../../lib/disk-processes.mjs";
import { scanExternalScratch, runClean, runDisk, DAY, scanStaleWorktrees } from "../../lib/disk.mjs";
import { diskSystemdUnits, installDiskTimer, diskTimerStatus } from "../../lib/disk-schedule.mjs";

const fixtureFs = { ...fs, statfsSync: () => ({ bsize: 1024 ** 3, blocks: 500, bavail: 150 }) };
const out = new URL("../../.agent-bus-out/", import.meta.url);
fs.mkdirSync(out, { recursive: true });

function fixture(t) {
  const home = fs.mkdtempSync(join(fs.realpathSync(out), "linux-janitor-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const root = join(home, "checkout", ".agent-bus-out");
  fs.mkdirSync(root, { recursive: true });
  const now = Date.now();
  const entry = (name, days = 3) => {
    const path = join(root, name, "target");
    fs.mkdirSync(path, { recursive: true });
    fs.writeFileSync(join(path, "output"), "test artifact");
    for (const p of [join(path, "output"), path]) fs.utimesSync(p, new Date(now - days * DAY), new Date(now - days * DAY));
    return path;
  };
  const d = { home, fs: fixtureFs, now, referenceText: new Map([["trantor", ""]]), scratchRoots: [root], cwds: () => [], exec: file => ({ status: file === "ps" ? 0 : 1, stdout: "" }), log: () => {} };
  return { home, root, entry, d };
}

test("Linux process snapshot protects cwd, test homes and command paths without lsof", t => {
  const w = fixture(t);
  const proc = join(w.home, "proc");
  fs.mkdirSync(join(proc, "123"), { recursive: true });
  fs.symlinkSync(w.home, join(proc, "123", "cwd"));
  fs.writeFileSync(join(proc, "123", "cmdline"), "node\0/test/hub.mjs\0");
  fs.writeFileSync(join(proc, "123", "environ"), "HOME=/test/home\0TMPDIR=/test/tmp\0SECRET=not-a-path\0");
  assert.deepEqual(linuxProcessPaths({ proc }), [w.home, "/test/hub.mjs", "/test/home", "/test/tmp"]);
  assert.throws(() => linuxProcessPaths({ proc, io: { ...fs, readlinkSync() { throw Object.assign(new Error("denied"), { code: "EACCES" }); } } }), /denied/);
});

test("external scratch removes only old unused entries and prints each removal", async t => {
  const w = fixture(t);
  const old = w.entry("old"), live = w.entry("live"), fresh = w.entry("fresh", 0);
  const linked = join(w.root, "link");
  fs.symlinkSync(old, linked);
  const logs = [];
  const d = { ...w.d, cwds: () => [join(live, "home")], log: line => logs.push(line) };
  const report = scanExternalScratch(d);
  assert.deepEqual(report.plan.map(p => p.path), [old]);
  assert.deepEqual(new Set(report.kept.map(row => row.path)), new Set([live, fresh]));
  const results = await runClean(report, d);
  assert.equal(results[0].ok, true);
  assert.equal(fs.existsSync(old), false);
  assert.ok(fs.existsSync(live) && fs.existsSync(fresh) && fs.lstatSync(linked).isSymbolicLink());
  assert.ok(logs[0].includes(old));
});

test("dry-run wins over clean and includes external scratch in the report", async t => {
  const w = fixture(t), old = w.entry("old");
  const result = await runDisk({ ...w.d, args: ["--clean", "--dry-run"] });
  assert.ok(result.report.plan.some(p => p.path === old));
  assert.deepEqual(result.results, []);
  assert.ok(fs.existsSync(old));
});

test("cleanup rechecks liveness and age after planning", async t => {
  const w = fixture(t), old = w.entry("old");
  const report = scanExternalScratch(w.d);
  const live = await runClean(report, { ...w.d, cwds: () => [join(old, "home")] });
  assert.equal(live[0].ok, false);
  fs.writeFileSync(join(old, "fresh"), "active again");
  const fresh = await runClean(report, w.d);
  assert.equal(fresh[0].ok, false);
  assert.ok(fs.existsSync(old));
});

test("unknown liveness, symlink roots and incomplete walks retain scratch", t => {
  const w = fixture(t);
  w.entry("old");
  assert.equal(scanExternalScratch({ ...w.d, cwds: () => { throw new Error("cannot read processes"); } }).plan.length, 0);
  const link = join(w.home, ".agent-bus-out");
  fs.symlinkSync(w.root, link);
  assert.equal(scanExternalScratch({ ...w.d, scratchRoots: [link] }).plan.length, 0);
  const denied = { ...fs, readdirSync(path, opts) {
    if (path === join(w.root, "old")) throw new Error("denied");
    return fs.readdirSync(path, opts);
  } };
  assert.equal(scanExternalScratch({ ...w.d, fs: denied }).plan.length, 0);
});

test("cleanup refuses a forged external root", async t => {
  const w = fixture(t), old = w.entry("old");
  const result = await runClean({ plan: [{ type: "external-scratch", root: w.home, path: old }] }, w.d);
  assert.equal(result[0].ok, false);
  assert.ok(fs.existsSync(old));
});

test("live seat worktrees remain protected even when old and clean", t => {
  const w = fixture(t), root = join(w.home, ".agent-bus", "worktrees");
  const seat = join(root, "project", "seat");
  fs.mkdirSync(seat, { recursive: true });
  fs.utimesSync(seat, new Date(w.d.now - 9 * DAY), new Date(w.d.now - 9 * DAY));
  const report = scanStaleWorktrees({ ...w.d, worktreesRoot: root, cwds: () => [seat] });
  assert.equal(report.plan.length, 0);
  assert.match(report.kept[0].reason, /live process/);
});

test("Linux timer installer writes deploy units and enables the hourly job", t => {
  const w = fixture(t), calls = [];
  const dir = installDiskTimer({ scriptPath: "/srv/example/trantor/bin/disk.mjs", home: w.home, exec: (file, args) => { calls.push([file, ...args]); return { status: 0 }; } });
  assert.match(fs.readFileSync(join(dir, "trantor-disk.timer"), "utf8"), /OnCalendar=hourly/);
  assert.match(fs.readFileSync(join(dir, "trantor-disk.service"), "utf8"), /disk.mjs" --hourly/);
  assert.match(fs.readFileSync(join(dir, "trantor-disk.service"), "utf8"), /WorkingDirectory=\/srv\/example\/trantor\n/);
  assert.deepEqual(calls, [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", "trantor-disk.timer"]]);
  assert.throws(() => installDiskTimer({ scriptPath: "/opt/disk.mjs", home: w.home, exec: () => ({ status: 1, stderr: "no user bus" }) }), /no user bus/);
});

test("doctor reports inactive timers and unit paths escape systemd specifiers", () => {
  assert.equal(diskTimerStatus(() => ({ status: 0, stdout: "active\n" })), true);
  assert.equal(diskTimerStatus(() => ({ status: 1, stdout: "inactive\n" })), false);
  assert.match(diskSystemdUnits({ scriptPath: '/opt/a %b/"disk.mjs', nodePath: "/bin/node" }).service, /%%b/);
  assert.throws(() => diskSystemdUnits({ scriptPath: "/opt/bad\npath" }), /invalid systemd path/);
});

test("root hosts install a system timer without a user manager", t => {
  const w = fixture(t), calls = [];
  const unitDir = join(w.home, "system-units");
  const exec = (file, args) => { calls.push([file, ...args]); return { status: 0, stdout: "active\n" }; };
  installDiskTimer({ scriptPath: "/srv/example/trantor/bin/disk.mjs", system: true, unitDir, exec });
  assert.ok(fs.existsSync(join(unitDir, "trantor-disk.timer")));
  assert.equal(diskTimerStatus(exec, { system: true }), true);
  assert.deepEqual(calls, [["systemctl", "daemon-reload"], ["systemctl", "enable", "--now", "trantor-disk.timer"], ["systemctl", "is-active", "trantor-disk.timer"]]);
});
