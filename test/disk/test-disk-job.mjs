// #18948: the scheduled disk job — status probe, the heartbeat fallback for machines without a
// login session, and the janitor's own `trantor disk job` command. Temp homes and canned execs
// only; nothing here touches a real scheduler.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { diskJobStatus } from "../../lib/disk-schedule.mjs";
import { maybeDiskJanitor } from "../../lib/machine-heartbeat.mjs";

const label = "com.trantor.disk";

function homeWith(parts) {
  const home = mkdtempSync(join(tmpdir(), "disk-job-"));
  for (const rel of parts) mkdirSync(join(home, ...rel.split("/")), { recursive: true });
  return home;
}

test("macOS: no plist is missing; a loaded gui service counts even between hourly runs", () => {
  const empty = homeWith([]);
  assert.deepEqual(diskJobStatus({ platform: "darwin", home: empty, uid: 501, exec: () => ({ status: 1, stdout: "" }) }), {
    installed: false, running: false, detail: "no LaunchAgent plist in ~/Library/LaunchAgents",
  });
  rmSync(empty, { recursive: true, force: true });
  const loaded = homeWith([`Library/LaunchAgents/${label}.plist`]);
  // An hourly LaunchAgent is "not running" between its runs; loaded is what matters: exit 0.
  const probe = diskJobStatus({ platform: "darwin", home: loaded, uid: 501, exec: () => ({ status: 0, stdout: `com.trantor.disk\nstate = not running` }) });
  assert.deepEqual(probe, { installed: true, running: true, detail: "hourly LaunchAgent is loaded" });
  const stale = diskJobStatus({ platform: "darwin", home: loaded, uid: 501, exec: () => ({ status: 3, stdout: "Could not find service" }) });
  assert.equal(stale.installed, true);
  assert.equal(stale.running, false);
  assert.match(stale.detail, /not loaded/);
  rmSync(loaded, { recursive: true, force: true });
});

test("linux: user units present and the timer active mean installed and running", () => {
  const units = homeWith([".config/systemd/user"]);
  writeFileSync(join(units, ".config/systemd/user/trantor-disk.timer"), "[Unit]\n");
  writeFileSync(join(units, ".config/systemd/user/trantor-disk.service"), "[Unit]\n");
  const active = diskJobStatus({ platform: "linux", home: units, uid: 1000, exec: (file, args) => {
    assert.deepEqual(args, ["--user", "is-active", "trantor-disk.timer"]);
    return { status: 0, stdout: "active\n" };
  } });
  assert.deepEqual(active, { installed: true, running: true, detail: "systemd user timer" });
  const stopped = diskJobStatus({ platform: "linux", home: units, uid: 1000, exec: () => ({ status: 3, stdout: "inactive\n" }) });
  assert.equal(stopped.installed, true);
  assert.equal(stopped.running, false);
  const noUnits = homeWith([]);
  assert.equal(diskJobStatus({ platform: "linux", home: noUnits, uid: 1000, exec: () => ({ status: 0, stdout: "active" }) }).installed, false);
  rmSync(units, { recursive: true, force: true });
  rmSync(noUnits, { recursive: true, force: true });
});

test("an unsupported platform reports missing instead of throwing", () => {
  assert.deepEqual(diskJobStatus({ platform: "freebsd", home: "/tmp/none", exec: () => ({ status: 1 }) }), {
    installed: false, running: false, detail: "no supported scheduler on freebsd",
  });
});

test("the heartbeat runs the janitor only when the job is absent and an hour has passed", t => {
  const home = mkdtempSync(join(tmpdir(), "disk-janitor-")), bus = join(home, ".agent-bus");
  mkdirSync(bus, { recursive: true });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  let spawned = 0;
  const spawnChild = (_file, args) => { spawned++; assert.equal(args.at(-1), "--daily"); return { unref() {}, once() {} }; };
  const status = value => () => value;
  // Job healthy: never a janitor run, no receipt.
  assert.equal(maybeDiskJanitor({ bus, platform: "darwin", home, spawnChild, status: status({ installed: true, running: true }) }), "installed");
  assert.equal(spawned, 0);
  assert.equal(existsSync(join(bus, "disk-heartbeat-run.at")), false);
  // Job missing: runs once and writes the receipt.
  assert.equal(maybeDiskJanitor({ bus, platform: "darwin", home, spawnChild, status: status({ installed: false, running: false }) }), "ran");
  assert.equal(spawned, 1);
  const at = Number(readFileSync(join(bus, "disk-heartbeat-run.at"), "utf8"));
  assert.ok(at > 0);
  // A fresh receipt defers the next run; an hour later it runs again.
  assert.equal(maybeDiskJanitor({ bus, platform: "darwin", home, spawnChild, now: () => at + 30 * 60 * 1000, status: status({ installed: false, running: false }) }), "recent");
  assert.equal(spawned, 1);
  assert.equal(maybeDiskJanitor({ bus, platform: "darwin", home, spawnChild, now: () => at + 61 * 60 * 1000, status: status({ installed: false, running: false }) }), "ran");
  assert.equal(spawned, 2);
  // Installed-but-not-loaded (no login session) is also the heartbeat's job.
  assert.equal(maybeDiskJanitor({ bus, platform: "darwin", home, spawnChild, now: () => at + 2 * 61 * 60 * 1000, status: status({ installed: true, running: false }) }), "ran");
  assert.equal(spawned, 3);
});

test("runHeartbeat invokes the janitor after a successful beat", async t => {
  const { runHeartbeat } = await import("../../lib/machine-heartbeat.mjs");
  const bus = mkdtempSync(join(tmpdir(), "disk-hb-"));
  mkdirSync(bus, { recursive: true });
  t.after(() => rmSync(bus, { recursive: true, force: true }));
  let janitorCalls = 0;
  const stop = runHeartbeat("demo", {
    send: async () => true,
    schedule: () => 0,
    bus,
    report: () => {},
    janitor: () => { janitorCalls++; },
  });
  await new Promise(resolve => setTimeout(resolve, 50));
  clearInterval(stop);
  assert.ok(janitorCalls >= 1, `janitor called ${janitorCalls} times`);
});

test("trantor disk job prints JSON a machine can check", () => {
  const home = mkdtempSync(join(tmpdir(), "disk-job-cmd-"));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: join(home, ".agent-bus") };
  const result = spawnSync(process.execPath, [join(import.meta.dirname, "../../bin/disk.mjs"), "job", "--json"], { env, encoding: "utf8", timeout: 15000 });
  assert.equal(result.status, 0, result.stderr);
  const status = JSON.parse(result.stdout);
  assert.equal(status.installed, false);
  assert.equal(typeof status.running, "boolean");
  rmSync(home, { recursive: true, force: true });
});
