// #15783: after a CLI release a long-running Trantor service must run the installed version the
// way crew runners do. Real daemons from a scratch install, a real in-place exec, no supervisor.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createReleaseWatch, installedVersion, newerVersion, releaseDue, supervisedByService } from "../../lib/release-restart.mjs";
import { eventually } from "../lib/waits.mjs";

const root = resolve(".");
const out = join(root, ".agent-bus-out", "release-restart");
mkdirSync(out, { recursive: true });

test("only a strictly newer version restarts, and a daemon that booted before package.json was takes the first readable one", () => {
  assert.equal(newerVersion("0.18.186", "0.18.185"), true);
  assert.equal(newerVersion("0.19.0", "0.18.186"), true);
  assert.equal(newerVersion("1.0.0", "1.0.0"), false);
  assert.equal(newerVersion("0.18.185", "0.18.186"), false, "a downgrade is not a release");
  assert.equal(newerVersion("1.0.0", "1.0.0-rc.1"), true);
  assert.equal(newerVersion("1.0.0-rc.2", "1.0.0-rc.1"), true);
  assert.equal(newerVersion("1.0.0-rc.1", "1.0.0"), false);
  for (const bad of ["", "junk", "1.0", undefined]) assert.equal(newerVersion(bad, "1.0.0"), false, String(bad));
  assert.equal(releaseDue("1.1.0", "1.0.0"), true);
  assert.equal(releaseDue("1.0.0", "1.0.0"), false);
  assert.equal(releaseDue("", "1.0.0"), false, "an unreadable install is not a release");
  assert.equal(releaseDue("1.0.0", ""), true);
  assert.equal(releaseDue("", ""), false);
  assert.equal(installedVersion(), JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version);
  assert.equal(installedVersion(new URL("file:///nonexistent/package.json")), "");
});

test("supervision is the service's own launchd label or a systemd invocation, never an inherited app name", () => {
  assert.equal(supervisedByService("com.trantor.resource-guardian", { XPC_SERVICE_NAME: "com.trantor.resource-guardian" }), true);
  assert.equal(supervisedByService("trantor-resource-guardian.service", { INVOCATION_ID: "3f0c" }), true);
  assert.equal(supervisedByService("com.trantor.wake-nudge", { XPC_SERVICE_NAME: "application.com.apple.Terminal.7ae2" }), false);
  assert.equal(supervisedByService("com.trantor.wake-nudge", {}), false);
});

function watchFixture(overrides = {}) {
  const calls = { exec: [], exit: [], log: [] };
  let installed = "1.0.0";
  const check = createReleaseWatch({ label: "com.trantor.fixture", boot: "1.0.0", read: () => installed, env: {},
    exec: (file, args) => calls.exec.push([file, args]), exit: code => calls.exit.push(code), log: line => calls.log.push(line), ...overrides });
  return { calls, check, install: version => { installed = version; } };
}

test("a newer installed version execs this same process in place, once per version", () => {
  const { calls, check, install } = watchFixture();
  assert.equal(check(), "");
  assert.deepEqual(calls.exec, [], "the version it booted on is not a release");
  install("1.0.1");
  assert.equal(check(), "1.0.1");
  assert.deepEqual(calls.exec, [[process.execPath, [process.execPath, ...process.execArgv, ...process.argv.slice(1)]]]);
  assert.deepEqual(calls.log, ["com.trantor.fixture: trantor 1.0.1 is installed but this process runs 1.0.0; restarting onto it"]);
  assert.equal(check(), "");
  assert.equal(calls.exec.length, 1, "one restart per version");
  install("1.0.0");
  assert.equal(check(), "");
  install("1.0.2");
  assert.equal(check(), "1.0.2");
  assert.equal(calls.exec.length, 2);
  assert.deepEqual(calls.exit, []);
});

test("with no in-place exec a supervised daemon exits for its supervisor; an unsupervised one keeps running", () => {
  const missing = () => { throw new Error("ENOENT: node is gone"); };
  for (const exec of [null, missing]) {
    const supervised = watchFixture({ exec, env: { XPC_SERVICE_NAME: "com.trantor.fixture" } });
    supervised.install("1.1.0");
    assert.equal(supervised.check(), "");
    assert.deepEqual(supervised.calls.exit, [0]);
    assert.equal(supervised.check(), "");
    assert.deepEqual(supervised.calls.exit, [0], "it does not ask twice for one version");
    assert.ok(!supervised.calls.log.some(line => /restart it by hand/.test(line)), JSON.stringify(supervised.calls.log));
    const loose = watchFixture({ exec, env: {} });
    loose.install("1.1.0");
    assert.equal(loose.check(), "");
    assert.deepEqual(loose.calls.exit, [], "nothing supervises it: exiting would kill it");
    assert.match(loose.calls.log.at(-1), /^com\.trantor\.fixture: still on 1\.0\.0; restart it by hand with trantor duty up$/);
    assert.equal(loose.check(), "");
    assert.equal(loose.calls.log.length, exec ? 3 : 2, "the manual line is said once");
  }
});

const DAEMONS = [
  { name: "resource guardian", slug: "guardian", label: "com.trantor.resource-guardian", script: "resource-guardian.mjs", from: "1.0.0" },
  { name: "wake-nudge", slug: "wake-nudge", label: "com.trantor.wake-nudge", script: "wake-nudge.mjs", args: ["--hub", "http://127.0.0.1:9"], from: "" },
  { name: "balances collector", slug: "balances", label: "com.trantor.balances", script: "balances-agent.mjs", from: "", probe: true },
];


async function drill(daemon, dir) {
  const install = join(dir, "install"), home = join(dir, "home"), bus = join(dir, "bus");
  const probe = join(dir, "probe"), gate = join(dir, "gate");
  for (const folder of ["bin", "lib", "hooks"]) cpSync(join(root, folder), join(install, folder), { recursive: true });
  mkdirSync(join(install, "engine"), { recursive: true });
  cpSync(join(root, "engine", "services.json"), join(install, "engine", "services.json"));
  mkdirSync(join(bus, "keys"), { recursive: true });
  // The wake daemon's idle-retirement child is its own CLI with its own hub needs; it is not under test.
  writeFileSync(join(install, "bin", "retire.mjs"), "process.exit(0);\n");
  // The collector's first round probes `balances.mjs`: hold that probe until the release has landed.
  writeFileSync(join(install, "bin", "balances.mjs"), `import { appendFileSync, existsSync } from "node:fs";
appendFileSync(process.env.FIXTURE_PROBE, "probe\\n");
while (!existsSync(process.env.FIXTURE_GATE)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
console.error("fixture probe: nothing to collect");
process.exit(2);
`);
  // The collector publishes each round to real hub URLs; a fixture round must never reach one.
  writeFileSync(join(install, "lib", "balance-publish.mjs"), `export async function publishBudgetSnapshot() { throw new Error("fixture: no hub takes the snapshot"); }\n`);
  writeFileSync(join(bus, "keys", "claude_trantor-duty.json"), JSON.stringify({ name: "claude:trantor-duty", pubkey: "fixture", privkey: "fixture" }));
  if (daemon.from) writeFileSync(join(install, "package.json"), JSON.stringify({ type: "module", version: daemon.from }));
  let output = "";
  const child = spawn(process.execPath, [join(install, "bin", daemon.script), "run", ...(daemon.args || [])], {
    cwd: dir, detached: true, stdio: ["ignore", "pipe", "pipe"],
    env: { HOME: home, AGENT_BUS_DIR: bus, PATH: process.env.PATH, TMPDIR: dir, RELAY_URL: "http://127.0.0.1:9",
      TRANTOR_NO_KEYCHAIN: "1", TRANTOR_SECRETS_BACKEND: "file", FIXTURE_PROBE: probe, FIXTURE_GATE: gate },
  });
  const closed = new Promise(done => child.once("close", done));
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const lines = pattern => output.split("\n").filter(line => pattern.test(line));
  const said = text => output.split("\n").filter(line => line === text).length;
  const status = () => { try { return JSON.parse(readFileSync(join(bus, "resource-guardian-status.json"), "utf8")); } catch { return {}; } };
  try {
    await eventually(() => child.exitCode !== null || (daemon.probe ? existsSync(probe)
      : daemon.slug === "guardian" ? status().ts > 0 : lines(/wake-nudge delivery polling FAILED/).length > 0), `${daemon.name}: first round`);
    assert.equal(child.exitCode, null, `${daemon.name} exited early:\n${output}`);
    const pid = child.pid;
    // The release: a new package.json and a marker only the new code prints.
    const to = "1.1.0", marker = `fixture ${daemon.name} ${to} booted`;
    writeFileSync(join(install, "package.json"), JSON.stringify({ type: "module", version: to }));
    appendFileSync(join(install, "bin", daemon.script), `\nconsole.log(${JSON.stringify(marker)});\n`);
    if (daemon.probe) writeFileSync(gate, "release landed\n");
    await eventually(() => said(marker) > 0, `${daemon.name}: restarted onto ${to}`);
    const seenAt = Date.now();
    assert.equal(child.pid, pid, "the exec keeps the pid");
    assert.equal(child.exitCode, null, `${daemon.name} died at the restart:\n${output}`);
    assert.deepEqual(lines(/restarting onto/), [`${daemon.label}: trantor ${to} is installed but this process runs ${daemon.from || "an unreadable version"}; restarting onto it`]);
    assert.ok(output.indexOf(marker) > output.indexOf("restarting onto"), "the new code speaks after the old one said it would restart");
    if (daemon.probe) await eventually(() => readFileSync(probe, "utf8").split("\n").filter(Boolean).length > 1, "collector: new code runs its round");
    else if (daemon.slug === "guardian") await eventually(() => status().ts >= seenAt - 200, "guardian: new code samples");
    else await eventually(() => output.slice(output.indexOf(marker)).includes("wake-nudge delivery polling FAILED"), "wake-nudge: new code polls");
    assert.equal(said(marker), 1, "one restart");
    return `${daemon.name}: pid ${pid} ${daemon.from || "unreadable"} -> ${to}`;
  } finally {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
    await closed;
  }
}

test("a guardian, wake-nudge and balances collector running from an install exec onto a new version by themselves",
  { skip: !process.execve, timeout: 60000 }, async t => {
    const dir = mkdtempSync(join(out, "drill-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const settled = await Promise.allSettled(DAEMONS.map(daemon => drill(daemon, join(dir, daemon.slug))));
    const failed = settled.find(result => result.status === "rejected");
    if (failed) throw failed.reason;
    const results = settled.map(result => result.value);
    console.log(`PASS release-restart drill: ${results.join("; ")}`);
  });
