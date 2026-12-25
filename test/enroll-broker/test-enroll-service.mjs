import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { askBroker, enrollRequest } from "../../lib/enroll-broker/client.mjs";
import { changeableBy, install, parseOptions, status, uninstall, unitText, UNIT } from "../../lib/enroll-broker/service.mjs";
import { drillEnv } from "../drill-env.mjs";
import { enrollWorld, seatKey } from "../lib/enroll-world.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const at = path => fileURLToPath(new URL("../../" + path, import.meta.url));
const { uid, gid } = { uid: process.getuid(), gid: process.getgid() };

// The hub, the owner and the service are real. Only systemd and the group list are played.
async function linux(t, { group = "seats:x:4711:" } = {}) {
  const w = await enrollWorld(t);
  await w.stopBroker();
  process.env.AGENT_BUS_DIR = w.ownerBus;
  process.env.RELAY_URL = "http://127.0.0.1:9";
  t.after(() => { delete process.env.RELAY_URL; });
  writeFileSync(join(w.ownerBus, "config.json"), JSON.stringify({ url: w.hub.base, ownerIdentity: "sam" }));
  const calls = [], unitDir = join(w.dir, "units"), node = join(w.dir, "node"), script = join(w.dir, "broker.mjs");
  chmodSync(w.dir, 0o755);
  for (const file of [node, script]) writeFileSync(file, "", { mode: 0o755 });
  let service = null;
  const stopService = async () => { if (service) { service.kill(); await ended(service); service = null; } };
  t.after(stopService);
  const run = (name, args) => {
    calls.push([name, ...args].join(" "));
    if (name === "getent") return { ok: !!group, out: group, error: "" };
    if (args[0] === "is-active") return { ok: !!service, out: service ? "active" : "inactive", error: "" };
    if (args[0] === "restart") service = execFile(process.execPath, [at("bin/enroll-broker.mjs"), join(w.ownerBus, "enroll-service.json")], { env: drillEnv({ HOME: w.dir }) }, () => {});
    return { ok: true, out: "", error: "" };
  };
  const host = { bus: w.ownerBus, account: { name: "keeper", uid, gid }, uid: 0, platform: "linux", run, unitDir, node, script, socket: w.socket, state: w.settings.state };
  return { ...w, host, calls, unitDir, stopService, options: ["--group", "seats", "--projects", "demo"] };
}

test("install, use, status and uninstall", async t => {
  const m = await linux(t);
  const lines = await install(m.options, m.host);
  assert.match(lines.join("\n"), /config set enrollSocket/);
  assert.deepEqual(m.calls, ["getent group seats", "systemctl daemon-reload", "systemctl enable " + UNIT, "systemctl restart " + UNIT]);
  const saved = join(m.ownerBus, "enroll-service.json");
  assert.equal(statSync(saved).mode & 0o777, 0o600);
  assert.equal(readFileSync(saved, "utf8").includes(m.owner.privkey), false);
  assert.equal((await askBroker(m.socket, enrollRequest(seatKey("codex:demo"), "demo"))).ok, true);
  assert.equal((await askBroker(m.socket, enrollRequest(seatKey("codex:other"), "other"))).code, "project");
  const now = await status(m.host);
  assert.equal(now.ok, true);
  assert.match(now.lines.join("\n"), /active[\s\S]*demo[\s\S]*seats/);
  await m.stopService();
  assert.equal((await status(m.host)).ok, false);
  uninstall(m.host);
  assert.equal(existsSync(join(m.unitDir, UNIT)) || existsSync(saved), false);
  assert.match((await status(m.host)).lines[0], /not installed/);
});

test("install refuses what would give the key away or can't work", async t => {
  const m = await linux(t);
  const refused = (change, message, options = m.options) => assert.rejects(install(options, { ...m.host, ...change }), message);
  await refused({ platform: "darwin" }, /needs Linux/);
  await refused({ uid: 1000 }, /needs root/);
  await refused({ run: () => ({ ok: false, out: "", error: "" }) }, /no group seats/);
  await refused({ run: () => ({ ok: true, out: "root:x:0:", error: "" }) }, /not for seats/);
  const open = join(m.dir, "open");
  mkdirSync(open);
  chmodSync(open, 0o777);
  writeFileSync(join(open, "node"), "");
  await refused({ node: join(open, "node") }, /another account can change/);
  const key = join(m.ownerBus, "keys", "sam.json");
  chmodSync(key, 0o640);
  await refused({}, /other accounts can read/);
  chmodSync(key, 0o600);
  writeFileSync(join(m.ownerBus, "config.json"), JSON.stringify({ url: "http://127.0.0.1:9", ownerIdentity: "sam" }));
  await refused({}, /does not answer/);
  writeFileSync(join(m.ownerBus, "config.json"), JSON.stringify({ url: m.hub.base }));
  await refused({}, /no owner key/);
  assert.equal(existsSync(m.unitDir), false, "nothing was written");
});

test("the options name a group and single projects", () => {
  assert.deepEqual(parseOptions(["--group", "seats", "--projects", "a, b,a", "--seats", "reviewer"]), { group: "seats", projects: ["a", "b"], seats: ["reviewer"] });
  for (const bad of [[], ["--group", "seats"], ["--projects", "a"], ["--group", "--projects"], ["--group", "g", "--projects", "a", "--role", "owner"]]) assert.throws(() => parseOptions(bad), /usage/);
  for (const [option, value] of [["--projects", "*"], ["--projects", "trantor-duty"], ["--seats", "claude-orch"], ["--seats", "hub"], ["--seats", "a:b"]]) {
    assert.throws(() => parseOptions(["--group", "g", "--projects", "a", option, value]), option + value);
  }
});

test("the unit is closed down and can't be broken out of by a path", () => {
  const unit = unitText({ user: "keeper", group: "seats", node: "/usr/bin/node", script: "/opt/a b/$x%n.mjs", settings: "/srv/keeper/s.json" });
  for (const line of ["User=keeper", "Group=seats", "NoNewPrivileges=yes", "ProtectSystem=strict", "PrivateTmp=yes", "CapabilityBoundingSet=", "RuntimeDirectoryMode=0750", "StateDirectoryMode=0700", "UMask=0077", "LimitCORE=0"]) {
    assert.ok(unit.split("\n").includes(line), line);
  }
  assert.ok(unit.includes('ExecStart="/usr/bin/node" "/opt/a b/$$x%%n.mjs" "/srv/keeper/s.json"\n'), unit);
  assert.throws(() => unitText({ user: "a", group: "b", node: "/n\nUser=root", settings: "/s" }), /line break/);
});

test("code only root or the service's account can change is accepted", t => {
  const dir = mkdtempSync(join(tmpdir(), "enroll-code-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  chmodSync(dir, 0o755);
  const file = join(dir, "x.mjs");
  writeFileSync(file, "");
  assert.equal(changeableBy(file, { uid, gid: 4711 }), "");
  // Root's own files are fine for every account, so root can't play the stranger.
  if (uid) assert.notEqual(changeableBy(file, { uid: uid + 1, gid: 4711 }), "", "it belongs to someone else");
  chmodSync(file, 0o664);
  assert.equal(changeableBy(file, { uid, gid: 4711 }), "");
  assert.notEqual(changeableBy(file, { uid, gid: statSync(file).gid }), "", "the seats' group may write");
});

test("the command says what it needs", async () => {
  const cli = (...args) => new Promise(resolve => execFile(process.execPath, [at("bin/cli.mjs"), "enroll-service", ...args], { env: drillEnv() }, (error, stdout, stderr) => resolve({ code: error?.code || 0, text: stdout + stderr })));
  const none = await cli();
  assert.deepEqual([none.code, /usage: trantor enroll-service install/.test(none.text)], [1, true]);
  assert.match((await cli("--help")).text, /--group <group>/);
  if (process.platform !== "linux") assert.match((await cli("install", "--group", "a", "--projects", "b")).text, /needs Linux/);
});

test("the service process stops when it is told to", async t => {
  const m = await linux(t);
  await install(m.options, m.host);
  await m.stopService();
  await eventually(() => !existsSync(m.socket), "the socket to go");
});
