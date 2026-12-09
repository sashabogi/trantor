import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadOrCreate } from "../../lib/identity.mjs";
import {
  installRelay, inspectRelayService, relayDoctorRow, relayStatus, relayStatusText,
  uninstallRelay, writeRelayStatus,
} from "../../lib/relay-service.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const out = join(root, ".agent-bus-out");
mkdirSync(out, { recursive: true });
const dir = mkdtempSync(join(out, "relay-service-"));
const bus = join(dir, "bus");
const home = join(dir, "home");
mkdirSync(bus, { recursive: true });
mkdirSync(home, { recursive: true });
const enabled = { machineLabel: "remotehost", relay: { crew: true } };
let passed = 0;
const ok = label => { passed++; console.log(`ok ${passed} - ${label}`); };
const runner = (calls, show = "ActiveState=active\nMainPID=42\n") => (command, args) => {
  calls.push([command, ...args]);
  return { status: 0, stdout: args.includes("show") ? show : "", stderr: "" };
};

try {
  const calls = [];
  const unitPath = join(dir, "root", "trantor-relay.service");
  const installed = installRelay({
    config: enabled, platform: "linux", uid: 0, unitPath, bus, home, cwd: root,
    project: "trantor", hub: "http://hub.test", runner: runner(calls), script: join(root, "bin", "relay.mjs"),
  });
  const unit = readFileSync(unitPath, "utf8");
  const launcher = readFileSync(installed.launcher, "utf8");
  assert.match(unit, /Restart=always/);
  assert.match(unit, /RestartSec=30/);
  assert.match(unit, /WantedBy=multi-user.target/);
  assert.match(unit, /After=network-online.target/);
  assert.match(unit, new RegExp(`^WorkingDirectory=${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  assert.doesNotMatch(unit, /__[A-Z]+__/);
  assert.match(launcher, /NODE_BIN="\$\(command -v node/);
  assert.match(launcher, /bin\/relay\.mjs' run/);
  assert.doesNotMatch(launcher, /RELAY_SESSION/);
  assert.ok(calls.some(row => row.join(" ") === "systemctl daemon-reload"));
  assert.ok(calls.some(row => row.join(" ") === "systemctl enable --now trantor-relay.service"));
  assert.equal(inspectRelayService({ platform: "linux", uid: 0, unitPath, runner: runner([], "ActiveState=active\nMainPID=42\n") }).running, true);
  ok("the root systemd install renders a boot-enabled, restarting unit and resolves node at exec time");

  const userCalls = [];
  const userUnit = join(dir, "user", "trantor-relay.service");
  installRelay({ config: enabled, platform: "linux", uid: 501, unitPath: userUnit, bus, home, cwd: root, runner: runner(userCalls), user: "fixture" });
  assert.match(readFileSync(userUnit, "utf8"), /WantedBy=default.target/);
  assert.ok(userCalls.some(row => row.join(" ") === "loginctl enable-linger fixture"));
  assert.ok(userCalls.some(row => row.join(" ") === "systemctl --user enable --now trantor-relay.service"));
  ok("a non-root Linux install uses a lingering systemd user service");

  const macUnit = join(home, "Library", "LaunchAgents", "com.trantor.relay.plist");
  const mac = installRelay({
    config: enabled, platform: "darwin", uid: 501, unitPath: macUnit, bus, home, cwd: root,
    runner: runner([]), reload: ({ label, plist, domain }) => {
      assert.equal(label, "com.trantor.relay");
      assert.equal(plist, macUnit);
      assert.equal(domain, "gui/501");
      return { ok: true, pid: 88 };
    },
  });
  const plist = readFileSync(macUnit, "utf8");
  assert.match(plist, /<key>KeepAlive<\/key><true\/>/);
  assert.match(plist, /<key>ThrottleInterval<\/key><integer>30<\/integer>/);
  assert.equal(mac.running, true);
  const macState = inspectRelayService({
    platform: "darwin", uid: 501, unitPath: macUnit,
    launchctl: args => { assert.deepEqual(args, ["list"]); return { status: 0, stdout: "88\t0\tcom.trantor.relay\n" }; },
  });
  assert.equal(macState.pid, 88);
  assert.equal(macState.running, true);
  ok("the macOS install reuses the launchd reload seam with KeepAlive and throttling");

  assert.throws(() => installRelay({ config: {}, platform: "linux", uid: 0, unitPath: join(dir, "disabled.service"), bus, home }), /disabled.*relay\.crew/);
  assert.equal(existsSync(join(dir, "disabled.service")), false);
  ok("install refuses to create a keepalive before the explicit opt-in");

  const publishedAt = Date.now();
  writeRelayStatus(bus, { machine: "remotehost", session: "owner", rosterPublishedAt: publishedAt, startedAt: publishedAt - 1000 });
  const status = await relayStatus({
    config: enabled, platform: "linux", uid: 0, unitPath, bus, home, project: "trantor", hub: "http://hub.test",
    runner: runner([], "ActiveState=active\nMainPID=42\n"),
    probeSigner: async (hub, session) => {
      assert.equal(hub, "http://hub.test");
      assert.equal(session, "owner");
      return { enrolled: true };
    },
  });
  assert.equal(status.enabled, true);
  assert.equal(status.running, true);
  assert.equal(status.signerEnrolled, true);
  assert.equal(status.rosterPublishedAt, publishedAt);
  assert.match(relayStatusText(status), /relay: enabled[\s\S]*running \(pid 42\)[\s\S]*owner \(enrolled\)[\s\S]*remotehost/);
  assert.equal(relayDoctorRow(status).level, "ok");
  assert.match(relayDoctorRow(status).message, /phone relay: enabled, running.*signer owner enrolled, last roster/);
  ok("status and doctor report enablement, process, enrolled signer, and last roster publication");

  const down = { ...status, running: false, signerEnrolled: false };
  assert.equal(relayDoctorRow(down).level, "warn");
  assert.match(relayDoctorRow(down).message, /not running.*NOT enrolled/);
  assert.equal(relayDoctorRow({ ...status, enabled: false }).level, "note");
  ok("doctor distinguishes a healthy relay, a broken enabled relay, and an optional disabled relay");

  const removedCalls = [];
  uninstallRelay({ platform: "linux", uid: 0, unitPath, bus, runner: runner(removedCalls) });
  assert.equal(existsSync(unitPath), false);
  assert.equal(existsSync(installed.launcher), false);
  assert.ok(removedCalls.some(row => row.join(" ") === "systemctl disable --now trantor-relay.service"));
  ok("uninstall disables the service and removes only its generated unit and launcher");

  const identityBus = join(dir, "identity-bus");
  mkdirSync(identityBus, { recursive: true });
  const previousBus = process.env.AGENT_BUS_DIR;
  process.env.AGENT_BUS_DIR = identityBus;
  const identity = loadOrCreate("wire-owner", "human");
  writeRelayStatus(identityBus, { session: identity.name, rosterPublishedAt: publishedAt });
  let method = "";
  const server = createServer((req, res) => {
    method = req.method;
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"complete":true,"identities":[]}');
  });
  await new Promise(listen => server.listen(0, "127.0.0.1", listen));
  try {
    const wire = await relayStatus({
      config: enabled, platform: "linux", uid: 0, unitPath: userUnit, bus: identityBus,
      hub: `http://127.0.0.1:${server.address().port}`, runner: runner([]),
    });
    assert.equal(wire.signerEnrolled, true);
    assert.equal(method, "GET");
  } finally {
    await new Promise(close => server.close(close));
    if (previousBus === undefined) delete process.env.AGENT_BUS_DIR;
    else process.env.AGENT_BUS_DIR = previousBus;
  }
  ok("the enrolled-signer probe is a signed GET, matching the owner resolver");

  const cliBus = join(dir, "cli-bus");
  mkdirSync(cliBus, { recursive: true });
  writeFileSync(join(cliBus, "config.json"), JSON.stringify(enabled));
  const cliUnit = join(dir, "cli-unit.service");
  const cli = spawnSync(process.execPath, [join(root, "bin", "cli.mjs"), "relay", "status", "--json"], {
    cwd: root,
    env: { ...process.env, HOME: home, AGENT_BUS_DIR: cliBus, RELAY_PROJECT: "trantor", RELAY_URL: "http://hub.test", TRANTOR_RELAY_UNIT: cliUnit },
    encoding: "utf8",
  });
  assert.equal(cli.status, 0, cli.stderr);
  const cliStatus = JSON.parse(cli.stdout);
  assert.equal(cliStatus.enabled, true);
  assert.equal(cliStatus.installed, false);
  assert.equal(cliStatus.session, "");
  const disabled = spawnSync(process.execPath, [join(root, "bin", "cli.mjs"), "relay", "install"], {
    cwd: root,
    env: { ...process.env, HOME: home, AGENT_BUS_DIR: join(dir, "empty-bus"), TRANTOR_RELAY_UNIT: join(dir, "never.service") },
    encoding: "utf8",
  });
  assert.equal(disabled.status, 1);
  assert.match(disabled.stderr, /disabled.*relay\.crew/);
  ok("the real CLI status entrypoint works and install keeps the opt-in gate");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log(`${passed} passed`);
