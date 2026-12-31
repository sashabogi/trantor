import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

test("the same machine slot excludes a second build and refuses high load and live tools", t => {
  const out = resolve(".agent-bus-out");
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(out, "apple-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = `
from pathlib import Path
import sys
sys.path.insert(0, "bin")
import apple_gate as gate
gate.sys.platform = "fixture"
root = Path(sys.argv[1])
gate.os.getloadavg = lambda: (40,0,0)
gate.subprocess.check_output = lambda *args, **options: "node"
def refused():
    try:
        gate.hold(root)
        raise AssertionError("admitted an unsafe run")
    except SystemExit as error:
        assert error.code == 75
first = gate.hold(root)
refused()
first.close()
gate.hold(root).close()
gate.os.getloadavg = lambda: (40.1,0,0)
refused()
gate.os.getloadavg = lambda: (1,0,0)
gate.subprocess.check_output = lambda *args, **options: "/usr/bin/xcodebuild"
refused()
assert gate.guarded("xcrun", ["--sdk", "iphoneos", "xcodebuild", "test"])
assert gate.guarded("xcrun", ["simctl", "diagnose"])
assert not gate.guarded("xcrun", ["simctl", "shutdown", "device"])
assert gate.guarded("simctl", ["launch"])
assert gate.guarded("xcodebuild", ["build"])
assert not gate.guarded("xcrun", ["swift", "--version"])
`;
  execFileSync("python3", ["-B", "-c", program, root], {
    env: { ...process.env, RELAY_SESSION: "worker:demo" }, stdio: "pipe", timeout: 10000,
  });
  const rows = readFileSync(join(root, "refusals.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => row.owner === "worker:demo"));
  assert.match(rows[1].reason, /40.10/);
});

test("runner and every direct Xcode drill enter the shared guard", () => {
  const scripts = "ios/Packages/Features/Tests";
  for (const name of readdirSync(scripts).filter(name => /^run-.*-drill\.py$/.test(name))) {
    const script = readFileSync(join(scripts, name), "utf8");
    if (script.includes('"xcodebuild"')) assert.match(script, /hold_apple_run\(\)/, name);
  }
  assert.match(readFileSync("bin/crew-runner.mjs", "utf8"), /heavy-gate-shim", "apple"/);
  for (const name of ["xcrun", "xcodebuild", "simctl"]) {
    assert.match(readFileSync(join("bin/heavy-gate-shim/apple", name), "utf8"), /apple_gate.py/);
  }
});

// #18948 round 2: simctl create through the gate must record the RIGHT name (args carry options
// such as --set before the name) and must stream output — capture_output hid everything until
// the create finished.
test("simctl create records the device name past options and pipes stdout only", t => {
  const out = resolve(".agent-bus-out");
  mkdirSync(out, { recursive: true });
  const root = mkdtempSync(join(out, "apple-gate-create-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const program = `
from pathlib import Path
import json, os, subprocess, sys
sys.path.insert(0, "bin")
import apple_gate as gate

NEW_UDID = "11111111-2222-4333-8444-555555555599"

class Result:
    returncode = 0
    stdout = NEW_UDID + "\\n"
    stderr = ""

seen = {}
def fake_run(cmd, **options):
    seen["cmd"] = list(cmd)
    seen["capture_output"] = options.get("capture_output")
    seen["stdout"] = options.get("stdout")
    return Result()

class FakeLock:
    def fileno(self): return 0
    def close(self): pass

gate.subprocess.run = fake_run
gate.hold = lambda: FakeLock()
code = gate.main("simctl", ["create", "--set", "testset", "my-device", "com.apple.CoreSimulator.SimDeviceType.iPhone-15"])
assert code == 0, code
assert seen["cmd"] == ["simctl", "create", "--set", "testset", "my-device", "com.apple.CoreSimulator.SimDeviceType.iPhone-15"], seen
assert not seen["capture_output"], "output must stream, not be swallowed until the end"
assert seen["stdout"] == subprocess.PIPE, "only stdout is piped, so the UDID is recorded and output still passes through"
registry = json.loads((Path(sys.argv[1]) / ".agent-bus" / "simulators.json").read_text())
row = registry[NEW_UDID]
assert row["name"] == "my-device", row
assert row["seat"] == "worker", row
assert row["claims"][0]["seat"] == "worker", row
assert row["claims"][0]["project"] == "gate-demo", row
assert row["createdByAgent"] is True, row
assert row["project"] == "gate-demo", row
`;
  execFileSync("python3", ["-B", "-c", program, root], {
    env: { ...process.env, HOME: root, RELAY_SESSION: "worker:demo", RELAY_PROJECT: "gate-demo" },
    stdio: "pipe", timeout: 10000,
  });
});
