import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { balancesPlist, installContext, runBalancesOnce, scheduledBudgetPublisher } from "../../bin/balances-agent.mjs";
import { collectorDoctorRow, COLLECTOR_MARKER } from "../../lib/collector-health.mjs";
import { plistProgramArguments } from "../../lib/launch-node.mjs";
import { publishBalanceSnapshot } from "../../lib/balance-publish.mjs";

const root = resolve(".");
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "balances-agent-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const calls = path => readFileSync(path, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));

test("balances plist keeps the scheduled collector alive through the stable node resolver", () => {
  const plist = balancesPlist({ bus: "/Users/x/.agent-bus", home: "/Users/x", path: "/opt/homebrew/bin:/usr/bin:/bin", context: { session: "Workstation-A:trantor", project: "trantor" } });
  // #15497: ProgramArguments is ONLY the named launcher, so Login Items shows "trantor-balances"
  assert.deepEqual(plistProgramArguments(plist), ["/Users/x/.agent-bus/launchers/trantor-balances"]);
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.doesNotMatch(plist, /<key>StartInterval<\/key>/);
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>HOME<\/key><string>\/Users\/x<\/string>/);
  assert.match(plist, /<key>PATH<\/key><string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
  assert.match(plist, /<key>RELAY_SESSION<\/key><string>Workstation-A:trantor<\/string>/);
  assert.match(plist, /<key>RELAY_PROJECT<\/key><string>trantor<\/string>/);
  assert.doesNotMatch(plist, /\/bin\/bash/);
});

test("required publishing needs the project hub even when the local hub accepts", async () => {
  const snapshot = { machine: "mac", balances: [] };
  const targets = [];
  const accepted = await publishBalanceSnapshot(snapshot, {
    required: true,
    post: async target => { targets.push(target); return { ok: target === "/balances", status: target === "/balances" ? 200 : 503 }; },
  });
  assert.equal(accepted, true);
  assert.deepEqual(targets, ["/balances", "http://127.0.0.1:4477/balances"]);
  await assert.rejects(publishBalanceSnapshot(snapshot, {
    required: true,
    post: async target => ({ ok: target !== "/balances", status: target === "/balances" ? 401 : 200 }),
  }), /not accepted by the project hub.*401/);
  targets.length = 0;
  await publishBalanceSnapshot(snapshot, { post: async target => { targets.push(target); return { ok: true, status: 200 }; } });
  assert.equal(targets.length, 2, "manual publishing still updates project and local hubs");
  await assert.rejects(publishBalanceSnapshot(snapshot, {
    required: true,
    post: async () => ({ ok: false, status: 503 }),
  }), /not accepted by the project hub/);
  const manual = await publishBalanceSnapshot(snapshot, { post: async () => { throw new Error("offline"); } });
  assert.equal(manual, false);
});

test("shared 401 and local 200 exits non-zero and logs one episode", () => {
  const bus = join(dir, "required-project-hub");
  const script = join(dir, "required-project-hub.mjs");
  const publisher = pathToFileURL(join(root, "lib", "balance-publish.mjs")).href;
  writeFileSync(script, `import { publishBalanceSnapshot } from ${JSON.stringify(publisher)};
try {
  await publishBalanceSnapshot({}, { required: true, post: async target => ({ ok: target !== "/balances", status: target === "/balances" ? 401 : 200 }) });
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
`);
  const messages = [];
  const options = { bus, script, log: message => messages.push(message) };
  assert.equal(runBalancesOnce(options), 1);
  assert.equal(runBalancesOnce(options), 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /not accepted by the project hub.*401/);
});

test("collector failures log once per episode and recovery rearms logging", () => {
  const bus = join(dir, "episode");
  const messages = [];
  let mode = "ok";
  const options = {
    bus,
    log: message => messages.push(message),
    runner: (node, args) => {
      assert.equal(node, process.execPath);
      assert.deepEqual(args.slice(1), ["--json", "--require-push"]);
      return mode === "ok" ? { status: 0, stdout: "{}" } : { status: 1, stderr: "hub offline" };
    },
  };
  assert.equal(runBalancesOnce(options), 0);
  assert.deepEqual(messages, []);
  mode = "fail";
  assert.equal(runBalancesOnce(options), 1);
  assert.equal(runBalancesOnce(options), 1);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /hub offline/);
  assert.equal(existsSync(join(bus, "balances-collector.failed")), true);
  mode = "ok";
  assert.equal(runBalancesOnce(options), 0);
  assert.equal(messages.length, 2);
  assert.match(messages[1], /recovered/);
  assert.equal(existsSync(join(bus, "balances-collector.failed")), false);
  mode = "fail";
  assert.equal(runBalancesOnce(options), 1);
  assert.equal(messages.length, 3);
});

test("balances agent install reloads through a refused first bootstrap", () => {
  const fixture = join(dir, "reload");
  const bin = join(fixture, "bin");
  const home = join(fixture, "home");
  const bus = join(home, ".agent-bus");
  mkdirSync(bin, { recursive: true });
  mkdirSync(bus, { recursive: true });
  writeFileSync(join(bus, "config.json"), JSON.stringify({ hubs: { trantor: "http://127.0.0.1:9" } }));
  const patch = join(fixture, "as-darwin.cjs");
  writeFileSync(patch, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
  const state = join(fixture, "launchd-state.json");
  const log = join(fixture, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(bin, "launchctl"), `#!${process.execPath}
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(['launchctl',...process.argv.slice(2)])+'\\n');
const s = existsSync(process.env.BALANCES_TEST_STATE) ? JSON.parse(readFileSync(process.env.BALANCES_TEST_STATE, 'utf8')) : {loaded:true,boots:0};
const cmd = process.argv[2];
if (cmd === 'bootout') s.loaded = false;
if (cmd === 'bootstrap') {
  s.boots++;
  if (process.env.BALANCES_TEST_BOOTSTRAP_EXIT === 'always' || s.boots === 1) { writeFileSync(process.env.BALANCES_TEST_STATE, JSON.stringify(s)); process.exit(5); }
  s.loaded = true;
}
writeFileSync(process.env.BALANCES_TEST_STATE, JSON.stringify(s));
if (cmd === 'list') console.log(s.loaded ? '7777\\t0\\tcom.trantor.balances' : 'PID\\tStatus\\tLabel');
`, { mode: 0o700 });
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, PATH: `${bin}:${process.env.PATH}`, BALANCES_TEST_LOG: log, BALANCES_TEST_STATE: state };
  const up = (extra = {}) => {
    try {
      const stdout = execFileSync(process.execPath, ["-r", patch, join(root, "bin", "balances-agent.mjs"), "up"], { env: { ...env, ...extra }, encoding: "utf8" });
      return { code: 0, stdout };
    } catch (error) {
      return { code: error.status, stdout: error.stdout, stderr: error.stderr };
    }
  };
  const good = up({ RELAY_SESSION: "owner:trantor", RELAY_PROJECT: "trantor" });
  assert.equal(good.code, 0, good.stderr);
  assert.match(good.stdout, /com\.trantor\.balances installed \(pid 7777\)/);
  const plist = join(home, "Library", "LaunchAgents", "com.trantor.balances.plist");
  assert.match(readFileSync(plist, "utf8"), /<key>KeepAlive<\/key><true\/>/);
  assert.match(readFileSync(plist, "utf8"), /<key>RELAY_SESSION<\/key><string>owner:trantor<\/string>/);
  assert.match(readFileSync(plist, "utf8"), /<key>RELAY_PROJECT<\/key><string>trantor<\/string>/);
  // #14646 + #15497: the named launcher resolves node at exec time and runs the collector
  const launcher = readFileSync(join(bus, "launchers", "trantor-balances"), "utf8");
  assert.ok(launcher.startsWith("#!/bin/bash\n"), launcher);
  assert.match(launcher, /command -v node/);
  assert.match(launcher, /exec "\$NODE_BIN" '[^']*\/bin\/balances-agent\.mjs' 'run'/);
  assert.doesNotMatch(launcher, /\/Cellar\/node/);
  const rows = calls(log);
  assert.ok(rows.some(row => row[1] === "bootout"));
  assert.equal(rows.filter(row => row[1] === "bootstrap").length, 2);
  const bad = up({ BALANCES_TEST_BOOTSTRAP_EXIT: "always" });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr || bad.stdout, /NOT loaded/);
});

test("duty up installs both launchd services and duty down removes them", () => {
  const fixture = join(dir, "duty");
  const bin = join(fixture, "bin");
  const home = join(fixture, "home");
  const bus = join(home, ".agent-bus");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(bus, "keys"), { recursive: true });
  for (const file of ["cli.mjs", "wake-nudge.mjs", "balances-agent.mjs"]) copyFileSync(join(root, "bin", file), join(bin, file));
  for (const folder of ["lib", "hooks"]) symlinkSync(join(root, folder), join(fixture, folder));
  const patch = join(fixture, "as-darwin.cjs");
  writeFileSync(patch, "Object.defineProperty(process, 'platform', { value: 'darwin' });\n");
  const log = join(fixture, "calls.jsonl");
  const state = join(fixture, "launchd-state.json");
  writeFileSync(log, "");
  writeFileSync(join(bin, "duty.mjs"), `import {appendFileSync} from 'node:fs';
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(['duty',...process.argv.slice(2)])+'\\n');
console.log('com.trantor.duty '+(process.argv[2]||'status'));
process.exit(Number(process.env.BALANCES_TEST_DUTY_EXIT||0));`);
  writeFileSync(join(bin, "launchctl"), `#!${process.execPath}
import {appendFileSync, existsSync, readFileSync, writeFileSync} from 'node:fs';
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(['launchctl',...process.argv.slice(2)])+'\\n');
const s = existsSync(process.env.BALANCES_TEST_STATE) ? JSON.parse(readFileSync(process.env.BALANCES_TEST_STATE, 'utf8')) : {loaded:[]};
const cmd = process.argv[2];
if (cmd === 'bootout') s.loaded = s.loaded.filter(label => !process.argv[3].endsWith(label));
if (cmd === 'bootstrap') {
  const label = process.argv[4].split('/').pop().replace('.plist','');
  if (!s.loaded.includes(label)) s.loaded.push(label);
}
writeFileSync(process.env.BALANCES_TEST_STATE, JSON.stringify(s));
if (cmd === 'list') console.log(s.loaded.map(label => '8888\\t0\\t'+label).join('\\n'));
if (cmd === 'print') console.log(process.argv[3]);
`, { mode: 0o700 });
  writeFileSync(join(bus, "keys", "claude_trantor-duty.json"), JSON.stringify({ pubkey: "fixture", privkey: "fixture" }));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: `--require ${patch}`, BALANCES_TEST_LOG: log, BALANCES_TEST_STATE: state };
  // Started from the scratch home folder, which is no project: the collector must not sign as it.
  delete env.RELAY_SESSION; delete env.RELAY_PROJECT; delete env.RELAY_AGENT; delete env.CLAUDE_PROJECT_DIR;
  const invoke = (args, extra = {}) => execFileSync(process.execPath, [join(bin, "cli.mjs"), "duty", ...args], { cwd: home, env: { ...env, ...extra }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const output = invoke(["up", "--hub", "http://localhost:54321"]);
  assert.match(output, /com\.trantor\.wake-nudge installed/);
  assert.match(output, /com\.trantor\.balances installed \(pid 8888\)/);
  const wakePlist = join(home, "Library", "LaunchAgents", "com.trantor.wake-nudge.plist");
  const balancesPlistPath = join(home, "Library", "LaunchAgents", "com.trantor.balances.plist");
  assert.equal(existsSync(wakePlist), true);
  assert.equal(existsSync(balancesPlistPath), true);
  const installed = readFileSync(balancesPlistPath, "utf8");
  assert.match(installed, /<key>RELAY_SESSION<\/key><string>claude:trantor-duty<\/string>/);
  assert.match(installed, /<key>RELAY_PROJECT<\/key><string>trantor-duty<\/string>/);
  assert.match(installed, /<key>RELAY_URL<\/key><string>http:\/\/localhost:54321<\/string>/);
  assert.equal(calls(log)[0][0], "duty");
  assert.ok(calls(log).some(row => row[1] === "bootstrap" && row[3].includes("com.trantor.balances")));
  assert.match(invoke(["status"]), /com\.trantor\.balances/);
  invoke(["down"]);
  assert.equal(existsSync(wakePlist), false);
  assert.equal(existsSync(balancesPlistPath), false);
  const before = calls(log).length;
  assert.throws(() => invoke(["up"], { BALANCES_TEST_DUTY_EXIT: "7" }), error => error.status === 7);
  assert.equal(calls(log).length, before + 1);
  assert.equal(existsSync(balancesPlistPath), false);
});

test("up refuses an empty project and --project names the signing session", () => {
  const empty = { session: "Workstation-A:", project: "" };
  const enrolled = { projects: ["example-app", "trantor"] };
  assert.throws(() => installContext([], empty, {}, enrolled), /run `up` from a project checkout or pass --project <name>/);
  assert.throws(() => installContext(["--project"], empty, {}, enrolled), /pass --project <name>/);
  assert.deepEqual(installContext(["--project", "trantor"], empty, {}, enrolled), { session: "Workstation-A:trantor", project: "trantor" });
  assert.deepEqual(installContext([], { session: "Workstation-A:trantor", project: "trantor" }, {}, enrolled), { session: "Workstation-A:trantor", project: "trantor" });
  assert.deepEqual(installContext(["--project", "trantor"], { session: "claude:trantor-duty", project: "trantor-duty" }, { RELAY_SESSION: "claude:trantor-duty" }, enrolled),
    { session: "claude:trantor-duty", project: "trantor" });
});

test("up refuses a folder that is not an enrolled project and names the ones that are", () => {
  const home = { session: "Workstation-A:exampleuser", project: "exampleuser" };
  const enrolled = { projects: ["example-app", "trantor"] };
  assert.throws(() => installContext([], home, {}, enrolled),
    /this folder \("exampleuser"\) is not an enrolled Trantor project.*pass --project <name> \(enrolled projects: example-app, trantor\)/);
  assert.deepEqual(installContext(["--project", "example-app"], home, {}, enrolled), { session: "Workstation-A:example-app", project: "example-app" });
  assert.throws(() => installContext(["--project", "exampleuser"], home, {}, enrolled), /--project "exampleuser" is not an enrolled Trantor project/);
  assert.throws(() => installContext([], home, {}, { projects: [] }), /no enrolled project was found on this machine/);
});

test("the duty path signs as the duty seat on the fleet hub from any folder", () => {
  const home = { session: "Workstation-A:exampleuser", project: "exampleuser" };
  const context = installContext(["--duty", "claude:trantor-duty", "--hub", "http://hub.example:4477"], home, {}, { projects: [] });
  assert.deepEqual(context, { session: "claude:trantor-duty", project: "trantor-duty", hub: "http://hub.example:4477" });
  assert.throws(() => installContext(["--duty"], home, {}, { projects: [] }), /--duty needs the duty seat's session/);
  const plist = balancesPlist({ bus: "/Users/x/.agent-bus", home: "/Users/x", path: "/usr/bin:/bin", context });
  assert.match(plist, /<key>RELAY_SESSION<\/key><string>claude:trantor-duty<\/string>/);
  assert.match(plist, /<key>RELAY_PROJECT<\/key><string>trantor-duty<\/string>/);
  assert.match(plist, /<key>RELAY_URL<\/key><string>http:\/\/hub\.example:4477<\/string>/);
  assert.doesNotMatch(plist, /exampleuser/);
});

test("a failed scheduled publish leaves a dated marker that recovery removes", async () => {
  const bus = join(dir, "scheduled-marker");
  let fail = true, clock = 1_000_000;
  const tick = scheduledBudgetPublisher({
    bus, machine: "Workstation-A", now: () => clock, log: () => {},
    get: async () => ({ ok: false }),
    script: join(dir, "absent-probe.mjs"),
    publish: async () => { if (fail) throw new Error("budget snapshot was not accepted by the project hub (/balances: hub 401)"); },
  });
  assert.equal(await tick(), false);
  assert.match(readFileSync(join(bus, COLLECTOR_MARKER), "utf8"), /hub 401/);
  fail = false; clock += 3 * 60 * 60 * 1000;
  assert.equal(await tick(), true);
  assert.equal(existsSync(join(bus, COLLECTOR_MARKER)), false);
});

test("doctor reports a collector whose failure marker is older than an hour", () => {
  const bus = join(dir, "doctor-row");
  mkdirSync(bus, { recursive: true });
  const marker = join(bus, COLLECTOR_MARKER);
  const now = Date.now();
  assert.equal(collectorDoctorRow({ bus, now }), null, "no marker is healthy");
  writeFileSync(marker, "budget snapshot was not accepted by the project hub (/balances: hub 401)\n");
  assert.equal(collectorDoctorRow({ bus, now }), null, "a fresh failure is not yet reported");
  const old = new Date(now - 50 * 60 * 60 * 1000);
  utimesSync(marker, old, old);
  const row = collectorDoctorRow({ bus, now });
  assert.match(row.message, /^budget collector: failing for 2 days — budget snapshot was not accepted by the project hub \(\/balances: hub 401\)$/);
  assert.match(row.fix, /trantor duty up.*balances-agent\.mjs up --project <name>/);
});

test("trantor doctor prints the stale collector line from a scratch home", () => {
  const home = join(dir, "doctor-home");
  const bus = join(home, ".agent-bus");
  mkdirSync(bus, { recursive: true });
  const marker = join(bus, COLLECTOR_MARKER);
  writeFileSync(marker, "hub 401 for Workstation-A:exampleuser\n");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(marker, old, old);
  const env = { HOME: home, AGENT_BUS_DIR: bus, PATH: "/usr/bin:/bin", RELAY_URL: "http://127.0.0.1:9" };
  let stdout = "";
  try { stdout = execFileSync(process.execPath, [join(root, "bin", "doctor.mjs"), "--json"], { env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }); }
  catch (error) { stdout = error.stdout; }
  const issue = JSON.parse(stdout).issues.find(row => row.message.startsWith("budget collector:"));
  assert.ok(issue, "doctor lists the collector failure");
  assert.match(issue.message, /failing for 2h — hub 401 for Workstation-A:exampleuser/);
  assert.match(issue.fix, /trantor duty up/);
});
