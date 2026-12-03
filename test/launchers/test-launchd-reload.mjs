// #14661: launchd installers must reload an already-registered agent — bootout (a not-loaded job
// is the fresh-install case), a bounded wait for the label to leave launchctl list, bootstrap
// retried once against the teardown race, and a failed bootstrap returned as an error.
// Scripted launchctl drives lib/launchd.mjs; the bin-level drills live in the darwin suites.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reloadLaunchAgent, labelLoaded, labelPid } from "../../lib/launchd.mjs";

// A scripted launchctl: state { loaded, bootstraps, teardownPolls } plus per-call recording.
// bootout unloads (the teardown takes teardownPolls list calls to land); bootstrap fails with
// status 5 for the first raceFails calls ("Bootstrap failed: 5" — the incident), then succeeds.
function scriptedLaunchctl(label, { loaded = false, raceFails = 0, teardownPolls = 0, listPid = 0 } = {}) {
  const calls = [];
  const state = { loaded, bootstraps: 0, polls: 0, pid: 0 };
  const launchctl = (argv) => {
    calls.push(argv);
    const [cmd, target] = argv;
    if (cmd === "bootout") { if (target.endsWith(`/${label}`)) { state.loaded = false; state.polls = 0; } return { status: 0, stdout: "" }; }
    if (cmd === "list") {
      if (state.loaded) return { status: 0, stdout: "PID\tStatus\tLabel\n4321\t0\tcom.apple.other\n" + `${listPid}\t0\t${label}\n` };
      if (state.polls++ < teardownPolls) return { status: 0, stdout: "PID\tStatus\tLabel\n4321\t0\tcom.apple.other\n" + `99\t0\t${label}\n` };
      return { status: 0, stdout: "PID\tStatus\tLabel\n4321\t0\tcom.apple.other\n" };
    }
    if (cmd === "bootstrap") {
      state.bootstraps++;
      if (state.bootstraps <= raceFails) return { status: 5, stdout: "", stderr: "Bootstrap failed: 5: Input/output error" };
      state.loaded = true;
      state.pid = listPid;
      return { status: 0, stdout: "" };
    }
    return { status: 0, stdout: "" };
  };
  return { launchctl, calls, state };
}
const argv = (call) => call[0];

test("fresh install: a not-loaded job's bootout is ignored, one bootstrap, no wait", () => {
  const { launchctl, calls } = scriptedLaunchctl("com.trantor.wake-nudge");
  const r = reloadLaunchAgent({ label: "com.trantor.wake-nudge", plist: "/x/y.plist", domain: "gui/501", launchctl, waitMs: 200, pollMs: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.pid, 0);
  assert.equal(calls.filter((c) => argv(c) === "bootout").length, 1);
  assert.equal(calls.filter((c) => argv(c) === "bootstrap").length, 1);
  assert.equal(calls.filter((c) => argv(c) === "list").length, 2, "one wait check, one pid read — no polling loop");
});

test("already loaded: bootout, teardown lands, bootstrap reloads and reports the pid", () => {
  const { launchctl, calls } = scriptedLaunchctl("com.trantor.wake-nudge", { loaded: true, listPid: 999 });
  const r = reloadLaunchAgent({ label: "com.trantor.wake-nudge", plist: "/x/y.plist", domain: "gui/501", launchctl, waitMs: 200, pollMs: 10 });
  assert.equal(r.ok, true);
  assert.equal(r.pid, 999);
  assert.deepEqual(calls[0], ["bootout", "gui/501/com.trantor.wake-nudge"]);
  assert.ok(calls.some((c) => argv(c) === "list" && String(c).includes("list")), "the label is watched off the list");
  assert.equal(calls.filter((c) => argv(c) === "bootstrap").length, 1);
});

test("the teardown race: a slow label drop waits, then one bootstrap succeeds", () => {
  const { launchctl, calls, state } = scriptedLaunchctl("com.trantor.wake-nudge", { loaded: true, teardownPolls: 2 });
  const r = reloadLaunchAgent({ label: "com.trantor.wake-nudge", plist: "/x/y.plist", domain: "gui/501", launchctl, waitMs: 500, pollMs: 10 });
  assert.equal(r.ok, true);
  assert.equal(calls.filter((c) => argv(c) === "bootstrap").length, 1, "the wait alone absorbs the race");
  assert.ok(state.polls >= 2);
});

test("the bootstrap race: status 5 on the first try is retried once and then succeeds", () => {
  const { launchctl, calls } = scriptedLaunchctl("com.trantor.wake-nudge", { loaded: true, raceFails: 1 });
  const r = reloadLaunchAgent({ label: "com.trantor.wake-nudge", plist: "/x/y.plist", domain: "gui/501", launchctl, waitMs: 200, pollMs: 10 });
  assert.equal(r.ok, true);
  const boots = calls.filter((c) => argv(c) === "bootstrap");
  assert.equal(boots.length, 2);
  assert.equal(boots[0][2], "/x/y.plist");
});

test("a bootstrap that keeps failing is an error naming the job as NOT loaded", () => {
  const { launchctl } = scriptedLaunchctl("com.trantor.wake-nudge", { raceFails: 9 });
  const r = reloadLaunchAgent({ label: "com.trantor.wake-nudge", plist: "/x/y.plist", domain: "gui/501", launchctl, waitMs: 50, pollMs: 5 });
  assert.equal(r.ok, false);
  assert.match(r.error, /launchctl bootstrap gui\/501 \/x\/y\.plist failed with status 5/);
  assert.match(r.error, /NOT loaded/);
});

test("missing label, plist or domain is an error, never a launchctl call", () => {
  const { launchctl, calls } = scriptedLaunchctl("x");
  assert.equal(reloadLaunchAgent({ plist: "/x", domain: "gui/501", launchctl }).ok, false);
  assert.equal(reloadLaunchAgent({ label: "x", domain: "gui/501", launchctl }).ok, false);
  assert.equal(reloadLaunchAgent({ label: "x", plist: "/x", launchctl }).ok, false);
  assert.equal(calls.length, 0);
});

test("labelLoaded matches the whole label field, never a suffix", () => {
  const list = "PID\tStatus\tLabel\n123\t0\tcom.trantor.wake-nudge2\n-\t0\tcom.trantor.wake-nudge\n";
  assert.equal(labelLoaded(list, "com.trantor.wake-nudge"), true);
  assert.equal(labelLoaded(list, "com.trantor.wake-nudge2"), true);
  assert.equal(labelLoaded(list, "com.trantor.wake"), false);
  assert.equal(labelLoaded("PID\tStatus\tLabel", "com.trantor.wake-nudge"), false, "the header row is not a job");
  assert.equal(labelLoaded("", "com.trantor.wake-nudge"), false);
});

test("labelPid reads the row's pid and treats '-' as not running", () => {
  assert.equal(labelPid("991\t0\tcom.trantor.wake-nudge\n", "com.trantor.wake-nudge"), 991);
  assert.equal(labelPid("-\t0\tcom.trantor.wake-nudge\n", "com.trantor.wake-nudge"), 0);
  assert.equal(labelPid("123\t0\tcom.trantor.other\n", "com.trantor.wake-nudge"), 0);
});
