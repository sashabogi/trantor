import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { askBroker, enrollRequest } from "../../lib/enroll-broker/client.mjs";
import { install, parseOptions, status, uninstall, unitText, UNIT } from "../../lib/enroll-broker/service.mjs";
import { changeableBy } from "../../lib/enroll-broker/trusted-code.mjs";
import { drillEnv } from "../drill-env.mjs";
import { enrollWorld, seatKey } from "../lib/enroll-world.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const at = path => fileURLToPath(new URL("../../" + path, import.meta.url));
const { uid, gid } = { uid: process.getuid(), gid: process.getgid() };

/// A package as npm leaves it, with one dependency inside and one beside it. Returns the service's script.
function fakePackage(folder) {
  for (const path of ["bin", "lib/deep", "node_modules/zod/lib", "../beside/lib"]) mkdirSync(join(folder, path), { recursive: true, mode: 0o755 });
  for (const path of ["bin/enroll-broker.mjs", "lib/deep/x.mjs", "node_modules/zod/lib/index.js", "../beside/lib/index.js"]) writeFileSync(join(folder, path), "", { mode: 0o644 });
  writeFileSync(join(folder, "package.json"), JSON.stringify({ dependencies: { zod: "1", beside: "1", missing: "1" } }), { mode: 0o644 });
  return join(folder, "bin/enroll-broker.mjs");
}

// The hub, the owner and the service are real. Only systemd and the group list are played.
async function linux(t, { group = "seats:x:4711:" } = {}) {
  const w = await enrollWorld(t);
  await w.stopBroker();
  process.env.AGENT_BUS_DIR = w.ownerBus;
  process.env.RELAY_URL = "http://127.0.0.1:9";
  t.after(() => { delete process.env.RELAY_URL; });
  writeFileSync(join(w.ownerBus, "config.json"), JSON.stringify({ url: w.hub.base, ownerIdentity: "sam" }));
  const calls = [], unitDir = join(w.dir, "units"), node = join(w.dir, "node");
  chmodSync(w.dir, 0o755);
  writeFileSync(node, "", { mode: 0o755 });
  const script = fakePackage(join(w.dir, "lib", "node_modules", "trantor"));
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
  await refused({ node: join(open, "node") }, /another account could change/);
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

test("install names the one path in the package or its dependencies that another account could change", async t => {
  const m = await linux(t);
  const folder = join(m.dir, "lib", "node_modules", "trantor");
  const refused = path => assert.rejects(install(m.options, m.host), error => error.message.includes("could change " + realpathSync(path) + ","), path);
  for (const path of ["lib/deep/x.mjs", "lib/deep", "package.json", "node_modules", "node_modules/zod/lib/index.js", "../beside/lib", "../beside/lib/index.js"]) {
    const target = join(folder, path), { mode } = statSync(target);
    for (const extra of [0o002, 0o1002]) {
      chmodSync(target, mode | extra);
      await refused(target);
    }
    chmodSync(target, mode);
  }
  const store = join(m.dir, "store");
  mkdirSync(store, { mode: 0o755 });
  writeFileSync(join(store, "index.js"), "");
  chmodSync(join(store, "index.js"), 0o666);
  symlinkSync(store, join(folder, "node_modules", "linked"));
  await refused(join(store, "index.js"));
  chmodSync(join(store, "index.js"), 0o644);
  symlinkSync(join(m.dir, "gone"), join(folder, "node_modules", "broken"));
  symlinkSync(folder, join(folder, "node_modules", "loop"));

  const shared = join(folder, "lib/deep/x.mjs"), group = statSync(shared).gid;
  chmodSync(shared, 0o664);
  const mine = { ...m.host, account: { ...m.host.account, gid: group } };
  // Root's own group always counts as root's, so root has to hand the file to another one.
  if (!uid) chownSync(shared, 0, 4712);
  // Check this file first so a shared scratch ancestor cannot obscure its exact refusal path.
  await assert.rejects(install(m.options, { ...m.host, node: shared, account: { ...m.host.account, gid: uid ? 4712 : 0 } }), /could change .*x\.mjs/, "a group that isn't the account's own");
  if (!uid) chownSync(shared, 0, group);
  assert.match((await install(m.options, mine)).join(), /runs as keeper/, "the account's own group is no other account");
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
  const own = statSync(file).gid, seats = 4711;
  assert.equal(changeableBy(file, { uid, gid: own, seats }), "");
  // Root's own files are fine for every account, so root can't play the stranger.
  if (uid) assert.notEqual(changeableBy(file, { uid: uid + 1, gid: own, seats }), "", "it belongs to someone else");
  chmodSync(file, 0o664);
  assert.equal(changeableBy(file, { uid, gid: own, seats }), "");
  assert.notEqual(changeableBy(file, { uid, gid: own, seats: own }), "", "the seats' group may write");
  // Root's files belong to root's group, whoever runs the service.
  if (uid) assert.notEqual(changeableBy(file, { uid, gid: own + 1, seats }), "", "some other group may write");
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
