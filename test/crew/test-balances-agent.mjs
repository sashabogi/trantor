import assert from "node:assert/strict";
import { after, test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import http from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BALANCES_UNIT,
  balancesPlist,
  balancesServiceStatus,
  balancesSystemdUnit,
  installBalancesService,
  installContext,
  resolveCollectorSession,
  runBalancesOnce,
  scheduledBudgetPublisher,
  uninstallBalancesService,
} from "../../bin/balances-agent.mjs";
import { collectorDoctorRow, COLLECTOR_MARKER } from "../../lib/collector-health.mjs";
import { kimiMachinesFromCapacity } from "../../lib/kimi-auth.mjs";
import { plistProgramArguments } from "../../lib/launch-node.mjs";
import { publishBalanceSnapshot, publishTargets } from "../../lib/balance-publish.mjs";
import { generate } from "../../lib/identity.mjs";
import { sfetchJson } from "../../lib/signed-fetch.mjs";
import { drillEnv } from "../drill-env.mjs";
import { startTestHub } from "../lib/test-hub.mjs";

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

test("required publishing needs the project hub and uses config.url instead of hardcoded loopback", async () => {
  assert.deepEqual(
    publishTargets({ projectHub: "http://192.0.2.10:4477", config: { url: "http://192.0.2.10:4477" } }),
    ["/balances"],
  );
  assert.deepEqual(
    publishTargets({ projectHub: "http://192.0.2.10:4477", config: {} }),
    ["/balances"],
  );
  assert.deepEqual(
    publishTargets({ projectHub: "http://hub-a.test:4477", config: { url: "http://hub-b.test:4477/" } }),
    ["/balances", "http://hub-b.test:4477/balances"],
  );
  const snapshot = { machine: "mac", balances: [] };
  const bothTargets = publishTargets({ projectHub: "http://hub-a.test:4477", config: { url: "http://hub-b.test:4477" } });
  const targets = [];
  const accepted = await publishBalanceSnapshot(snapshot, {
    required: true,
    targets: bothTargets,
    fallbackSession: "",
    post: async target => { targets.push(target); return { ok: target === "/balances", status: target === "/balances" ? 200 : 503 }; },
  });
  assert.equal(accepted, true);
  assert.deepEqual(targets, ["/balances", "http://hub-b.test:4477/balances"]);
  await assert.rejects(publishBalanceSnapshot(snapshot, {
    required: true,
    targets: bothTargets,
    fallbackSession: "",
    post: async target => ({ ok: target !== "/balances", status: target === "/balances" ? 401 : 200 }),
  }), /not accepted by the project hub.*401/);
  targets.length = 0;
  await publishBalanceSnapshot(snapshot, {
    targets: bothTargets,
    fallbackSession: "",
    post: async target => { targets.push(target); return { ok: true, status: 200 }; },
  });
  assert.equal(targets.length, 2, "manual publishing updates project hub and distinct config.url");
  await assert.rejects(publishBalanceSnapshot(snapshot, {
    required: true,
    targets: ["/balances"],
    fallbackSession: "",
    post: async () => ({ ok: false, status: 503 }),
  }), /not accepted by the project hub/);
  const manual = await publishBalanceSnapshot(snapshot, {
    targets: ["/balances"],
    fallbackSession: "",
    post: async () => { throw new Error("offline"); },
  });
  assert.equal(manual, false);

  const sessions = [];
  const retried = await publishBalanceSnapshot(snapshot, {
    required: true,
    targets: ["/balances"],
    fallbackSession: "linuxbox-crew",
    post: async (_target, _body, opts) => {
      sessions.push(opts.session || "default");
      return opts.session === "linuxbox-crew" ? { ok: true, status: 200 } : { ok: false, status: 401 };
    },
  });
  assert.equal(retried, true);
  assert.deepEqual(sessions, ["default", "linuxbox-crew"]);
});

test("shared 401 and secondary 200 exits non-zero and logs one episode", () => {
  const bus = join(dir, "required-project-hub");
  const script = join(dir, "required-project-hub.mjs");
  const publisher = pathToFileURL(join(root, "lib", "balance-publish.mjs")).href;
  writeFileSync(script, `import { publishBalanceSnapshot } from ${JSON.stringify(publisher)};
try {
  await publishBalanceSnapshot({}, {
    required: true,
    targets: ["/balances", "http://fallback.test:4477/balances"],
    fallbackSession: "",
    post: async target => ({ ok: target !== "/balances", status: target === "/balances" ? 401 : 200 }),
  });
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

test("linux systemd service installs, inspects, and uninstalls for root system and non-root user scopes", () => {
  const fixture = join(dir, "linux-systemd");
  const home = join(fixture, "home");
  const bus = join(home, ".agent-bus");
  const systemUnits = join(fixture, "etc-systemd");
  mkdirSync(bus, { recursive: true });

  const sysCalls = [];
  const runner = (log, show = "ActiveState=active\nSubState=running\nMainPID=4242\n") => (cmd, args) => {
    log.push([cmd, ...args]);
    return { status: 0, stdout: args.includes("show") ? show : "", stderr: "" };
  };

  const sysInstalled = installBalancesService({
    context: { session: "linuxbox:trantor", project: "trantor", hub: "http://hub.example:4477" },
    platform: "linux",
    bus,
    home,
    uid: 0,
    unitDir: systemUnits,
    runner: runner(sysCalls),
  });
  assert.equal(sysInstalled.system, true);
  assert.equal(sysInstalled.unit, join(systemUnits, BALANCES_UNIT));
  const sysUnit = readFileSync(sysInstalled.unit, "utf8");
  assert.match(sysUnit, /^Type=simple$/m);
  assert.match(sysUnit, /^Restart=always$/m);
  assert.match(sysUnit, /^RestartSec=30$/m);
  assert.match(sysUnit, /^WantedBy=multi-user\.target$/m);
  assert.match(sysUnit, /Environment="RELAY_SESSION=linuxbox:trantor"/);
  assert.match(sysUnit, /Environment="RELAY_PROJECT=trantor"/);
  assert.match(sysUnit, /Environment="RELAY_URL=http:\/\/hub\.example:4477"/);
  assert.match(sysUnit, new RegExp(`Environment="PATH=${join(home, ".local", "bin").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:`));
  assert.match(readFileSync(sysInstalled.launcher, "utf8"), /exec "\$NODE_BIN" '[^']*\/bin\/balances-agent\.mjs' 'run'/);
  assert.deepEqual(sysCalls, [
    ["systemctl", "daemon-reload"],
    ["systemctl", "enable", "--now", BALANCES_UNIT],
  ]);

  const sysStatus = balancesServiceStatus({
    platform: "linux",
    home,
    uid: 0,
    unitDir: systemUnits,
    runner: runner([]),
  });
  assert.match(sysStatus, /trantor-balances\.service \(active\/running, pid 4242\)/);

  const sysDownCalls = [];
  uninstallBalancesService({ platform: "linux", bus, home, uid: 0, unitDir: systemUnits, runner: runner(sysDownCalls) });
  assert.equal(existsSync(sysInstalled.unit), false);
  assert.deepEqual(sysDownCalls, [
    ["systemctl", "disable", "--now", BALANCES_UNIT],
    ["systemctl", "daemon-reload"],
  ]);

  const userCalls = [];
  const userInstalled = installBalancesService({
    context: { session: "linuxbox:trantor", project: "trantor" },
    platform: "linux",
    bus,
    home,
    uid: 501,
    runner: runner(userCalls),
  });
  assert.equal(userInstalled.system, false);
  assert.equal(userInstalled.unit, join(home, ".config", "systemd", "user", BALANCES_UNIT));
  assert.match(readFileSync(userInstalled.unit, "utf8"), /^WantedBy=default\.target$/m);
  assert.deepEqual(userCalls, [
    ["systemctl", "--user", "daemon-reload"],
    ["systemctl", "--user", "enable", "--now", BALANCES_UNIT],
  ]);

  assert.throws(
    () => balancesSystemdUnit({ bus: "bad\npath", home, context: { session: "a:b", project: "b" } }),
    /invalid systemd value/,
  );
  assert.throws(
    () => installBalancesService({
      context: { session: "linuxbox:trantor", project: "trantor" },
      platform: "linux",
      bus,
      home,
      uid: 501,
      runner: () => ({ status: 1, stdout: "", stderr: "Failed to connect to bus" }),
    }),
    /systemctl --user daemon-reload failed: Failed to connect to bus/,
  );
});

test("duty up and balances up install systemd collector on Linux and down removes it", () => {
  const fixture = join(dir, "linux-duty");
  const bin = join(fixture, "bin");
  const home = join(fixture, "home");
  const bus = join(home, ".agent-bus");
  mkdirSync(bin, { recursive: true });
  mkdirSync(join(bus, "keys"), { recursive: true });
  writeFileSync(join(bus, "config.json"), JSON.stringify({ hubs: { trantor: "http://localhost:54321" }, machineLabel: "linuxbox" }));
  for (const file of ["cli.mjs", "wake-nudge.mjs", "balances-agent.mjs", "balances.mjs"]) {
    copyFileSync(join(root, "bin", file), join(bin, file));
  }
  for (const folder of ["lib", "hooks"]) symlinkSync(join(root, folder), join(fixture, folder));
  const patch = join(fixture, "as-linux-user.cjs");
  writeFileSync(patch, "Object.defineProperty(process, 'platform', { value: 'linux' });\nprocess.getuid = () => 501;\n");
  const log = join(fixture, "calls.jsonl");
  writeFileSync(log, "");
  writeFileSync(join(bin, "duty.mjs"), `import {appendFileSync} from 'node:fs';
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(['duty',...process.argv.slice(2)])+'\\n');
console.log('duty '+(process.argv[2]||'status'));
process.exit(0);`);
  writeFileSync(join(bin, "systemctl"), `#!${process.execPath}
import {appendFileSync} from 'node:fs';
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(['systemctl',...process.argv.slice(2)])+'\\n');
if (process.argv.includes('show')) console.log('ActiveState=active\\nSubState=running\\nMainPID=5150');
`, { mode: 0o700 });
  const env = {
    ...process.env,
    HOME: home,
    AGENT_BUS_DIR: bus,
    PATH: `${bin}:${process.env.PATH}`,
    NODE_OPTIONS: `--require ${patch}`,
    BALANCES_TEST_LOG: log,
  };
  delete env.RELAY_SESSION; delete env.RELAY_PROJECT; delete env.RELAY_AGENT; delete env.CLAUDE_PROJECT_DIR;
  const invoke = (args) => execFileSync(process.execPath, [join(bin, "cli.mjs"), ...args], {
    cwd: home,
    env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const dutyUp = invoke(["duty", "up", "--hub", "http://localhost:54321"]);
  assert.match(dutyUp, /trantor-balances\.service installed \(systemd user service/);
  const unitPath = join(home, ".config", "systemd", "user", BALANCES_UNIT);
  assert.equal(existsSync(unitPath), true);
  const unitBody = readFileSync(unitPath, "utf8");
  assert.match(unitBody, /Environment="RELAY_SESSION=claude:trantor-duty"/);
  assert.match(unitBody, /Environment="RELAY_PROJECT=trantor-duty"/);
  assert.match(unitBody, /Environment="RELAY_URL=http:\/\/localhost:54321"/);
  assert.ok(calls(log).some(row => row.join(" ") === `systemctl --user enable --now ${BALANCES_UNIT}`));
  assert.match(invoke(["duty", "status"]), /trantor-balances\.service \(active\/running, pid 5150\)/);
  invoke(["duty", "down"]);
  assert.equal(existsSync(unitPath), false);

  const directUp = invoke(["balances", "up", "--project", "trantor"]);
  assert.match(directUp, /trantor-balances\.service installed/);
  assert.equal(existsSync(unitPath), true);
  assert.match(readFileSync(unitPath, "utf8"), /Environment="RELAY_PROJECT=trantor"/);
  assert.match(invoke(["balances", "status"]), /trantor-balances\.service \(active\/running, pid 5150\)/);
  invoke(["balances", "down"]);
  assert.equal(existsSync(unitPath), false);
});

test("scheduledBudgetPublisher tags rows with configured machineLabel and respects publishUsage:false", async () => {
  const bus = join(dir, "machine-tag-bus");
  mkdirSync(bus, { recursive: true });
  const script = join(dir, "mock-balances.mjs");
  writeFileSync(script, `console.log(JSON.stringify({ balances: [{ provider: "kimi", label: "Kimi Code", kind: "quota", ok: true, via: "oauth", remainingPct: 77 }] }));\n`);
  const published = [];
  const tick = scheduledBudgetPublisher({
    bus,
    machine: "linuxbox",
    script,
    now: () => 2_000_000,
    get: async () => ({ ok: false }),
    publish: async snapshot => { published.push(snapshot); },
  });
  assert.equal(await tick(), true);
  assert.equal(published.length, 1);
  assert.equal(published[0].machine, "linuxbox");
  assert.equal(published[0].balances[0].machine, "linuxbox");

  const optOutBus = join(dir, "optout-bus");
  mkdirSync(optOutBus, { recursive: true });
  writeFileSync(join(optOutBus, "config.json"), JSON.stringify({ publishUsage: false }));
  const skipped = [];
  const optOutTick = scheduledBudgetPublisher({
    bus: optOutBus,
    machine: "linuxbox",
    script,
    now: () => 2_000_000,
    get: async () => ({ ok: false }),
    publish: async snapshot => { skipped.push(snapshot); },
  });
  assert.equal(await optOutTick(), true);
  assert.equal(skipped.length, 0);
});

test("end-to-end drill: linuxbox publishes OAuth Kimi without profile.json and trantor capacity --json lists linuxbox next to Mac", async (t) => {
  const hubDir = mkdtempSync(join(dir, "drill-hub-"));
  const hub = await startTestHub({ dir: hubDir, env: { RELAY_AUTH: "off" } });
  t.after(() => hub.stop());

  const kimiApi = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      user: { membership: { level: "LEVEL_CODING" } },
      limits: [{ window: { duration: 5, timeUnit: "hours" }, detail: { limit: 100, remaining: 82, resetTime: Date.now() + 3600e3 } }],
    }));
  });
  await new Promise(resolveListen => kimiApi.listen(0, "127.0.0.1", resolveListen));
  t.after(() => kimiApi.close());
  const kimiBase = `http://127.0.0.1:${kimiApi.address().port}`;

  const now = Date.now();
  await fetch(`${hub.base}/balances`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      machine: "studio-mac",
      ts: now - 1000,
      by: "studio-mac:trantor",
      profile: { kimi: { plan: "coding-plan", tier: "capped-sub" } },
      balances: [
        { provider: "kimi", label: "Kimi Code", kind: "quota", ok: false, via: "oauth", machine: "studio-mac", error: "Kimi is signed out here" },
        { provider: "claude", label: "Claude", kind: "windows", ok: true, via: "oauth", machine: "studio-mac", windows: [{ name: "5h", usedPct: 12 }] },
      ],
    }),
  });

  const linuxboxHome = mkdtempSync(join(dir, "linuxbox-home-"));
  const linuxboxBus = join(linuxboxHome, ".agent-bus");
  const linuxboxBin = join(linuxboxHome, "bin");
  mkdirSync(linuxboxBus, { recursive: true });
  mkdirSync(linuxboxBin, { recursive: true });
  mkdirSync(join(linuxboxHome, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(join(linuxboxBus, "config.json"), JSON.stringify({ url: hub.base, machineLabel: "linuxbox" }));
  writeFileSync(join(linuxboxBin, "kimi"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(linuxboxBin, "kimi"), 0o755);
  writeFileSync(join(linuxboxHome, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({
    access_token: "linuxbox-live-token",
    refresh_token: "linuxbox-refresh-token",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  }));

  const runAsync = (script, args, env) => new Promise(resolveRun => {
    const child = spawn(process.execPath, [join(root, script), ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolveRun({ code, stdout, stderr }));
  });

  const linuxboxEnv = drillEnv({
    HOME: linuxboxHome,
    AGENT_BUS_DIR: linuxboxBus,
    PATH: `${linuxboxBin}:/usr/bin:/bin`,
    RELAY_URL: hub.base,
    RELAY_PROJECT: "trantor",
    KIMI_CODE_BASE_URL: kimiBase,
    TRANTOR_NO_KEYCHAIN: "1",
    TRANTOR_SECRETS_BACKEND: "none",
    TRANTOR_NO_UPDATE_CHECK: "1",
  });
  for (const key of Object.keys(linuxboxEnv)) {
    if (key.endsWith("_API_KEY") || key.endsWith("_TOKEN")) delete linuxboxEnv[key];
  }

  const balRes = await runAsync("bin/balances.mjs", ["--json", "--require-push"], linuxboxEnv);
  assert.equal(balRes.code, 0, balRes.stderr);
  const balJson = JSON.parse(balRes.stdout);
  assert.ok(balJson.balances.some(row => row.provider === "kimi" && row.ok === true && row.via === "oauth" && row.remainingPct === 82));

  const capRes = await runAsync("bin/capacity.mjs", ["--json"], linuxboxEnv);
  assert.equal(capRes.code, 0, capRes.stderr);
  const ledger = JSON.parse(capRes.stdout);
  const kimiRows = (ledger.budgets?.providers || []).filter(row => row.provider === "kimi");
  assert.equal(kimiRows.length, 2, JSON.stringify(kimiRows));
  const macKimi = kimiRows.find(row => row.machine === "studio-mac");
  const linuxboxKimi = kimiRows.find(row => row.machine === "linuxbox");
  assert.ok(macKimi && macKimi.ok === false, JSON.stringify(macKimi));
  assert.ok(linuxboxKimi && linuxboxKimi.ok === true && linuxboxKimi.via === "oauth" && linuxboxKimi.remainingPct === 82, JSON.stringify(linuxboxKimi));
  assert.deepEqual(kimiMachinesFromCapacity(ledger, { exclude: ["studio-mac"] }), ["linuxbox"]);

  const linuxboxBalances = await (await fetch(`${hub.base}/balances?machine=linuxbox`)).json();
  assert.ok(linuxboxBalances.entries.some(row => row.provider === "kimi" && row.ok === true && row.remainingPct === 82));
  const macCaseBalances = await (await fetch(`${hub.base}/balances?machine=studio-mac`)).json();
  assert.ok(macCaseBalances.entries.some(row => row.provider === "claude"));
});

test("enforce hub: balances up picks config.ownerIdentity when hostId:project is unenrolled, keeps Mac session when enrolled, and runtime falls back on 401", async (t) => {
  const hubDir = mkdtempSync(join(dir, "enforce-hub-"));
  const bootstrapToken = "test-bootstrap-15986";
  const hub = await startTestHub({
    dir: hubDir,
    env: { RELAY_AUTH: "enforce", RELAY_ENROLL: "invite", RELAY_BOOTSTRAP_TOKEN: bootstrapToken },
  });
  t.after(() => hub.stop());

  const makeKey = (name, kind) => ({ name, kind, ...generate(), createdAt: Date.now() });
  const writeKey = (busPath, key) => {
    const safeName = key.name.replace(/\.{2,}/g, "_").replace(/[^A-Za-z0-9_.-]/g, "_");
    mkdirSync(join(busPath, "keys"), { recursive: true });
    writeFileSync(join(busPath, "keys", `${safeName}.json`), JSON.stringify(key), { mode: 0o600 });
  };

  const linuxboxOwner = makeKey("linuxbox-crew", "human");
  const linuxboxUnenrolled = makeKey("v1000000000000000001:trantor", "agent");
  const macOwner = makeKey("mac-owner", "human");
  const macEnrolled = makeKey("studio-mac:trantor", "agent");

  const enrollLinuxboxOwner = await sfetchJson(`${hub.base}/enroll`, {
    method: "POST",
    identity: linuxboxOwner,
    payload: { token: bootstrapToken, name: linuxboxOwner.name, kind: "human", pubkey: linuxboxOwner.pubkey },
  });
  assert.equal(enrollLinuxboxOwner.status, 200, "linuxbox-crew enrolls via bootstrap token");

  const mintInvite = async (name, kind, scopes) => {
    const inv = await sfetchJson(`${hub.base}/invite`, {
      method: "POST",
      identity: linuxboxOwner,
      payload: { name, kind, scopes, ttlSec: 300 },
    });
    assert.equal(inv.status, 200);
    return (await inv.json()).token;
  };
  for (const [identity, scopes] of [
    [macOwner, [{ project: "*", role: "owner" }]],
    [macEnrolled, [{ project: "trantor", role: "write" }]],
  ]) {
    const token = await mintInvite(identity.name, identity.kind, scopes);
    const res = await sfetchJson(`${hub.base}/enroll`, {
      method: "POST",
      identity,
      payload: { token, name: identity.name, kind: identity.kind, pubkey: identity.pubkey },
    });
    assert.equal(res.status, 200, `${identity.name} enrolls`);
  }

  const runAsync = (args, env, cwd = root) => new Promise(resolveRun => {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolveRun({ code, stdout, stderr }));
  });

  const linuxboxHome = mkdtempSync(join(dir, "enforce-linuxbox-"));
  const linuxboxBus = join(linuxboxHome, ".agent-bus");
  const linuxboxBin = join(linuxboxHome, "bin");
  mkdirSync(linuxboxBus, { recursive: true });
  mkdirSync(linuxboxBin, { recursive: true });
  writeFileSync(join(linuxboxBus, "machine-id"), "v1000000000000000001");
  writeFileSync(join(linuxboxBus, "config.json"), JSON.stringify({
    url: hub.base,
    hubs: { trantor: hub.base },
    machineLabel: "linuxbox",
    ownerIdentity: "linuxbox-crew",
  }));
  writeKey(linuxboxBus, linuxboxOwner);
  writeKey(linuxboxBus, linuxboxUnenrolled);
  const linuxPatch = join(linuxboxHome, "as-linux.cjs");
  writeFileSync(linuxPatch, "Object.defineProperty(process, 'platform', { value: 'linux' });\nprocess.getuid = () => 501;\n");
  const linuxboxCallsLog = join(linuxboxHome, "service-calls.jsonl");
  writeFileSync(linuxboxCallsLog, "");
  writeFileSync(join(linuxboxBin, "systemctl"), `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(["systemctl", ...process.argv.slice(2)]) + "\\n");
`, { mode: 0o755 });
  writeFileSync(join(linuxboxBin, "launchctl"), "#!/bin/sh\necho 'unexpected launchctl on linux' >&2\nexit 99\n", { mode: 0o755 });
  const linuxboxUnit = join(linuxboxHome, "units", BALANCES_UNIT);
  const linuxboxEnv = drillEnv({
    HOME: linuxboxHome,
    AGENT_BUS_DIR: linuxboxBus,
    PATH: `${linuxboxBin}:/usr/bin:/bin`,
    NODE_OPTIONS: `--require ${linuxPatch}`,
    BALANCES_TEST_LOG: linuxboxCallsLog,
    TRANTOR_BALANCES_UNIT: linuxboxUnit,
    TRANTOR_NO_KEYCHAIN: "1",
    TRANTOR_SECRETS_BACKEND: "none",
    TRANTOR_NO_UPDATE_CHECK: "1",
  });

  const linuxboxUp = await runAsync([join(root, "bin", "cli.mjs"), "balances", "up", "--project", "trantor"], linuxboxEnv, linuxboxHome);
  assert.equal(linuxboxUp.code, 0, linuxboxUp.stderr);
  assert.match(readFileSync(linuxboxUnit, "utf8"), /Environment="RELAY_SESSION=linuxbox-crew"/);
  const linuxboxServiceCalls = calls(linuxboxCallsLog);
  assert.ok(linuxboxServiceCalls.some(row => row.join(" ") === "systemctl --user daemon-reload"), JSON.stringify(linuxboxServiceCalls));
  assert.ok(linuxboxServiceCalls.some(row => row.join(" ") === `systemctl --user enable --now ${BALANCES_UNIT}`), JSON.stringify(linuxboxServiceCalls));
  assert.ok(linuxboxServiceCalls.every(row => row[0] === "systemctl"), JSON.stringify(linuxboxServiceCalls));

  const kimiApi = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      user: { membership: { level: "LEVEL_CODING" } },
      limits: [{ window: { duration: 5, timeUnit: "hours" }, detail: { limit: 100, remaining: 91, resetTime: Date.now() + 3600e3 } }],
    }));
  });
  await new Promise(resolveListen => kimiApi.listen(0, "127.0.0.1", resolveListen));
  t.after(() => kimiApi.close());
  mkdirSync(join(linuxboxHome, ".kimi-code", "credentials"), { recursive: true });
  writeFileSync(join(linuxboxHome, ".kimi-code", "credentials", "kimi-code.json"), JSON.stringify({
    access_token: "live-tok",
    refresh_token: "live-ref",
    expires_at: Math.floor(Date.now() / 1000) + 3600,
  }));
  writeFileSync(join(linuxboxBin, "kimi"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const manualRun = await runAsync([join(root, "bin", "balances.mjs"), "--json", "--require-push"], {
    ...linuxboxEnv,
    RELAY_PROJECT: "trantor",
    KIMI_CODE_BASE_URL: `http://127.0.0.1:${kimiApi.address().port}`,
  }, linuxboxHome);
  assert.equal(manualRun.code, 0, manualRun.stderr);

  const cap = await sfetchJson(`${hub.base}/capacity?project=trantor`, { method: "GET", identity: linuxboxOwner });
  assert.equal(cap.status, 200);
  const capJson = await cap.json();
  assert.ok(
    (capJson.budgets?.providers || []).some(row => row.provider === "kimi" && row.machine === "linuxbox" && row.ok === true && row.remainingPct === 91),
    JSON.stringify(capJson.budgets),
  );

  const macHome = mkdtempSync(join(dir, "enforce-mac-"));
  const macBus = join(macHome, ".agent-bus");
  const macBin = join(macHome, "bin");
  mkdirSync(macBus, { recursive: true });
  mkdirSync(macBin, { recursive: true });
  writeFileSync(join(macBus, "machine-id"), "studio-mac");
  writeFileSync(join(macBus, "config.json"), JSON.stringify({
    url: hub.base,
    hubs: { trantor: hub.base },
    ownerIdentity: "mac-owner",
  }));
  writeKey(macBus, macOwner);
  writeKey(macBus, macEnrolled);
  const darwinPatch = join(macHome, "as-darwin.cjs");
  writeFileSync(darwinPatch, "Object.defineProperty(process, 'platform', { value: 'darwin' });\nprocess.getuid = () => 501;\n");
  const macCallsLog = join(macHome, "service-calls.jsonl");
  const macState = join(macHome, "launchd-state.json");
  writeFileSync(macCallsLog, "");
  writeFileSync(join(macBin, "launchctl"), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
appendFileSync(process.env.BALANCES_TEST_LOG, JSON.stringify(["launchctl", ...process.argv.slice(2)]) + "\\n");
const state = existsSync(process.env.BALANCES_TEST_STATE) ? JSON.parse(readFileSync(process.env.BALANCES_TEST_STATE, "utf8")) : { loaded: false };
const cmd = process.argv[2];
if (cmd === "bootout") state.loaded = false;
if (cmd === "bootstrap") state.loaded = true;
writeFileSync(process.env.BALANCES_TEST_STATE, JSON.stringify(state));
if (cmd === "list") console.log(state.loaded ? "7777\\t0\\tcom.trantor.balances" : "PID\\tStatus\\tLabel");
`, { mode: 0o755 });
  writeFileSync(join(macBin, "systemctl"), "#!/bin/sh\necho 'unexpected systemctl on darwin' >&2\nexit 99\n", { mode: 0o755 });
  const macEnv = drillEnv({
    HOME: macHome,
    AGENT_BUS_DIR: macBus,
    PATH: `${macBin}:/usr/bin:/bin`,
    NODE_OPTIONS: `--require ${darwinPatch}`,
    BALANCES_TEST_LOG: macCallsLog,
    BALANCES_TEST_STATE: macState,
    TRANTOR_NO_KEYCHAIN: "1",
    TRANTOR_SECRETS_BACKEND: "none",
    TRANTOR_NO_UPDATE_CHECK: "1",
  });
  const macUp = await runAsync([join(root, "bin", "balances-agent.mjs"), "up", "--project", "trantor"], macEnv, macHome);
  assert.equal(macUp.code, 0, macUp.stderr);
  const macPlist = readFileSync(join(macHome, "Library", "LaunchAgents", "com.trantor.balances.plist"), "utf8");
  assert.match(macPlist, /<key>RELAY_SESSION<\/key><string>studio-mac:trantor<\/string>/);
  const macServiceCalls = calls(macCallsLog);
  assert.ok(macServiceCalls.some(row => row[0] === "launchctl" && row[1] === "bootstrap" && row[3] === join(macHome, "Library", "LaunchAgents", "com.trantor.balances.plist")), JSON.stringify(macServiceCalls));
  assert.ok(macServiceCalls.every(row => row[0] === "launchctl"), JSON.stringify(macServiceCalls));

  const unitPicked = await resolveCollectorSession({
    session: "missing:trantor",
    project: "trantor",
    hub: hub.base,
    config: { ownerIdentity: "linuxbox-crew" },
    env: {},
    loadKey: name => (name === "linuxbox-crew" ? linuxboxOwner : null),
  });
  assert.equal(unitPicked, "linuxbox-crew");
});
