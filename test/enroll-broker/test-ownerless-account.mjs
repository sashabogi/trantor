import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ownerKey, keyFile } from "../../lib/identity.mjs";
import { sendHeartbeat } from "../../lib/machine-heartbeat.mjs";
import { enrollWorld } from "../lib/enroll-world.mjs";

const humans = bus => readdirSync(join(bus, "keys")).filter(file => file.endsWith(".json")).filter(file => JSON.parse(readFileSync(join(bus, "keys", file))).kind === "human");
const accountKey = w => keyFile(join(w.seatBus, "keys"), JSON.parse(readFileSync(join(w.seatBus, "account-signers/demo.json"))).name);

test("socket account heartbeat enrolls its project signer without a seat", async t => {
  const w = await enrollWorld(t);
  assert.equal(await sendHeartbeat("demo", { config: { enrollSocket: w.socket }, hub: w.hub.base, host: "worker" }), true);
  assert.deepEqual(humans(w.seatBus), []);
});

for (const mode of [{ enrollSocket: "/missing.sock" }, { enrollBy: "caller" }]) {
  test(`owner command refuses a human key in ${Object.keys(mode)[0]} account`, async t => {
    const w = await enrollWorld(t);
    writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ ...mode, ownerIdentity: "operator" }));
    await assert.rejects(ownerKey(w.hub.base), /needs the owner/);
    assert.deepEqual(humans(w.seatBus), []);
  });
}

import { spawnSync } from "node:child_process";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { claimPersona } from "../../bin/crew/claim-persona.mjs";
import { enrollRemoteMachine, upElsewhere } from "../../bin/crew/remote-up.mjs";
import { claimSeatIdentity, projectSigner, readCallerInvites } from "../../lib/enroll.mjs";
import { load, loadOrCreate } from "../../lib/identity.mjs";
import { heartbeatService } from "../../lib/machine-heartbeat.mjs";
import { seatKey } from "../lib/enroll-world.mjs";
import { drillEnv } from "../drill-env.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const callerConfig = { enrollBy: "caller", machine: "worker" };
const markCaller = w => writeFileSync(join(w.seatBus, "config.json"), JSON.stringify(callerConfig));
async function invite(w, project = "demo", ttlSec = 300) {
  const r = await w.call(w.owner, "POST", "/invite", { scopes: [{ project, role: "write" }], kind: "agent", ttlSec, replace: false });
  assert.equal(r.status, 200);
  return r.body.token;
}

for (const mode of [{ enrollSocket: "/missing.sock" }, { enrollBy: "caller" }]) {
  test(`canary and doctor stop before creating human keys with ${Object.keys(mode)[0]}`, async t => {
    const w = await enrollWorld(t);
    writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ ...mode, ownerIdentity: "operator" }));
    for (const command of ["canary", "doctor"]) {
      const result = spawnSync(process.execPath, [join(root, "bin", `${command}.mjs`), "--json"], {
        env: drillEnv({ HOME: w.dir, AGENT_BUS_DIR: w.seatBus, TRANTOR_NO_KEYCHAIN: "1" }), timeout: 10000, encoding: "utf8",
      });
      assert.equal(result.status, 1);
      assert.match(result.stderr, /needs the owner/);
      assert.deepEqual(humans(w.seatBus), []);
    }
  });
}

test("caller invite survives a held name, saves the accepted key, and cannot be reused", async t => {
  const w = await enrollWorld(t);
  markCaller(w);
  const old = seatKey("codex:demo");
  await w.takeAsOwner(old);
  const token = await invite(w);
  const seat = await claimPersona({ hub: w.hub.base, dir: w.seatBus, project: "demo", agent: "codex", invite: token, log() {} });
  assert.equal(seat.persona, "codex-2");
  const key = load("codex-2:demo");
  assert.ok(key?.privkey);
  assert.equal((await w.call(old, "GET", "/peers?project=demo")).status, 200);
  assert.deepEqual((await w.held(key)).scopes, [{ project: "demo", role: "write" }]);
  assert.equal((await w.call(key, "POST", "/invite", { scopes: [{ project: "demo", role: "write" }] })).status, 403);
  assert.equal((await claimSeatIdentity(w.hub.base, "codex-3:demo", "demo", { invite: token })).reason, "enroll-403");
  const restarted = await claimSeatIdentity(w.hub.base, "codex-2:demo", "demo");
  assert.equal(restarted.ok, true);
  assert.equal(load("codex-2:demo").pubkey, key.pubkey);
  assert.deepEqual(humans(w.seatBus), []);
});

test("caller account refuses missing, expired and wrong-project invitations", async t => {
  const w = await enrollWorld(t);
  markCaller(w);
  assert.match((await claimSeatIdentity(w.hub.base, "codex:demo", "demo")).reason, /start this seat from your own computer/);
  const expired = await invite(w, "demo", 1);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal((await claimSeatIdentity(w.hub.base, "codex:demo", "demo", { invite: expired })).reason, "enroll-403");
  const wrong = await invite(w, "other");
  assert.equal((await claimSeatIdentity(w.hub.base, "codex:demo", "demo", { invite: wrong })).reason, "project-refused");
  assert.equal(load("codex:demo"), null);
  assert.deepEqual(readdirSync(join(w.seatBus, "keys")), []);
});

test("caller crew key sends heartbeats without a seat or another invitation", async t => {
  const w = await enrollWorld(t);
  markCaller(w);
  const first = await projectSigner(w.hub.base, "demo", { invite: await invite(w) });
  assert.match(first.name, /^crew-[a-f0-9]{12}:demo$/);
  assert.equal((await projectSigner(w.hub.base, "demo")).pubkey, first.pubkey);
  assert.equal(await sendHeartbeat("demo", { config: callerConfig, hub: w.hub.base, host: "worker" }), true);
  assert.equal(readdirSync(join(w.seatBus, "keys")).length, 1);
  assert.deepEqual((await w.held(first)).scopes, [{ project: "demo", role: "write" }]);
});

test("stdin envelope rejects another project or machine before spending an invite", async () => {
  const target = { hub: "https://hub.example", project: "demo", machine: "worker" };
  const packet = { ...target, version: 1, account: "a".repeat(64), seats: ["b".repeat(64)] };
  assert.deepEqual(await readCallerInvites(target, Readable.from([JSON.stringify(packet)])), packet);
  for (const change of [{ project: "other" }, { machine: "other" }, { hub: "https://other.example" }, { account: "invalid" }]) {
    await assert.rejects(readCallerInvites(target, Readable.from([JSON.stringify({ ...packet, ...change })])), /does not match/);
  }
  await assert.rejects(readCallerInvites(target, Readable.from(["{bad"])), /Invalid invite input/);
});

test("setup helper sends one project-scoped five-minute invite only on registered SSH stdin", async t => {
  const w = await enrollWorld(t);
  markCaller(w);
  const config = { machines: { worker: { ssh: "agents@worker", enrollBy: "caller" } } };
  process.env.AGENT_BUS_DIR = w.ownerBus;
  const fetchBefore = globalThis.fetch;
  const minted = [];
  globalThis.fetch = async (url, options) => {
    if (String(url).endsWith("/invite")) minted.push(JSON.parse(options.body));
    return fetchBefore(url, options);
  };
  t.after(() => { globalThis.fetch = fetchBefore; });
  let calls = 0;
  const run = async (command, args, options) => {
    calls++;
    assert.equal(command, "ssh");
    if (!options.input) {
      process.env.AGENT_BUS_DIR = w.seatBus;
      const present = await projectSigner(w.hub.base, "demo").catch(() => null);
      process.env.AGENT_BUS_DIR = w.ownerBus;
      return JSON.stringify(present ? { ok: true } : { ok: false, needsInvite: true });
    }
    const packet = JSON.parse(options.input);
    assert.equal(packet.seats.length, 0);
    assert.equal(args.some(arg => arg.includes(packet.account)), false);
    assert.equal(JSON.stringify(options.env).includes(packet.account), false);
    assert.match(args.at(-1), /--enroll-account/);
    process.env.AGENT_BUS_DIR = w.seatBus;
    try { await projectSigner(w.hub.base, "demo", { invite: packet.account }); }
    finally { process.env.AGENT_BUS_DIR = w.ownerBus; }
    return '{"ok":true}';
  };
  const options = { project: "demo", hub: w.hub.base, machine: "worker", route: "agents@worker", config, env: {}, run };
  assert.deepEqual(await enrollRemoteMachine(options), { ok: true, changed: true });
  assert.deepEqual(minted, [{ scopes: [{ project: "demo", role: "write" }], kind: "agent", ttlSec: 300, replace: false }]);
  for (const change of [{ machine: "unknown" }, { route: "elsewhere" }, { config: { machines: { worker: { ssh: "agents@worker" } } } }]) {
    const refused = await enrollRemoteMachine({ ...options, ...change });
    assert.equal(refused.ok, false);
    assert.match(refused.reason, /registered SSH route/);
  }
  assert.equal(calls, 2);
  assert.deepEqual(await enrollRemoteMachine(options), { ok: true, changed: false });
  assert.equal(calls, 3);
  assert.equal(minted.length, 1);
});

test("a job name is no seat and gets no invite", async t => {
  const w = await enrollWorld(t);
  process.env.AGENT_BUS_DIR = w.ownerBus;
  const ctx = { project: "demo", hub: w.hub.base.replace("127.0.0.1", "2130706433"), env: { RELAY_SESSION: "operator:demo" } };
  const result = await upElsewhere(ctx, "worker", ["--task", "code", "--job", "machine-test", "codex"], {
    config: { machines: { worker: { ssh: "agents@worker", enrollBy: "caller" } } },
    placements: async () => [{ label: "worker", ssh: "agents@worker", available: true }], sync() {},
    run: async (command, args, options) => {
      assert.equal(JSON.parse(options.input).seats.length, 1);
      return '{"ok":true,"seat":"codex"}';
    },
    get: async () => ({ ok: true, json: { peers: [{ session: "codex:demo", online: true, machine: "worker" }] } }),
  });
  assert.equal(result.ok, true);
});

test("remote start delivers one account invite and one per seat on stdin", async t => {
  const w = await enrollWorld(t);
  process.env.AGENT_BUS_DIR = w.ownerBus;
  // A numeric loopback spelling permits the remote-placement fixture to use this isolated hub.
  const hub = w.hub.base.replace("127.0.0.1", "2130706433");
  const ctx = { project: "demo", hub, env: { RELAY_SESSION: "operator:demo" } };
  const config = { machines: { worker: { ssh: "agents@worker", enrollBy: "caller" } } };
  const result = await upElsewhere(ctx, "worker", ["--task", "code", "codex", "kimi"], {
    config, placements: async () => [{ label: "worker", ssh: "agents@worker", available: true }], sync() {},
    run: async (command, args, options) => {
      assert.equal(command, "ssh");
      const packet = JSON.parse(options.input);
      assert.equal(packet.seats.length, 2);
      assert.equal(new Set([packet.account, ...packet.seats]).size, 3);
      for (const token of [packet.account, ...packet.seats]) {
        assert.equal(JSON.stringify(args).includes(token), false);
        assert.equal(JSON.stringify(options.env).includes(token), false);
      }
      assert.match(args.at(-1), /--enroll-stdin/);
      return '{"ok":true,"seat":"codex,kimi"}';
    },
    get: async () => ({ ok: true, json: { peers: ["codex", "kimi"].map(name => ({ session: `${name}:demo`, online: true, machine: "worker" })) } }),
  });
  assert.equal(result.ok, true);
});

test("owner account keeps its human signer and ordinary remote starts carry no invite", async t => {
  const w = await enrollWorld(t);
  process.env.AGENT_BUS_DIR = w.ownerBus;
  writeFileSync(join(w.ownerBus, "config.json"), JSON.stringify({ ownerIdentity: w.owner.name }));
  assert.equal((await ownerKey(w.hub.base)).pubkey, w.owner.pubkey);
  assert.equal((await projectSigner(w.hub.base, "demo")).pubkey, w.owner.pubkey);
  assert.equal(loadOrCreate("operator", "human").kind, "human");
  await upElsewhere({ project: "demo", hub: "https://hub.example", env: { RELAY_SESSION: "operator:demo" } }, "worker", ["codex"], {
    config: { machines: { worker: { ssh: "agents@worker" } } },
    placements: async () => [{ label: "worker", ssh: "agents@worker", available: true }], sync() {},
    run: (_command, args, options) => { assert.equal(options.input, undefined); assert.doesNotMatch(args.at(-1), /--enroll-stdin/); return '{"ok":true,"seat":"codex"}'; },
    get: async () => ({ ok: true, json: { peers: [{ session: "codex:demo", online: true, machine: "worker" }] } }),
  });
});

test("heartbeat status reads fresh, stale and stopped supervisor receipts without invoking services", async t => {
  const w = await enrollWorld(t);
  const file = join(w.seatBus, "machine-supervisor.json");
  writeFileSync(join(w.seatBus, "machine-heartbeat.ok"), "demo");
  const status = () => heartbeatService("status", { bus: w.seatBus, home: w.dir, platform: "linux", uid: 1000,
    runner() { assert.fail("must not call a real service manager"); } });
  for (const child of ["heartbeat", "heartbeat:demo"]) {
    writeFileSync(file, JSON.stringify({ pid: 123, updatedAt: Date.now(), children: { [child]: { pid: 456 } } }));
    assert.equal(status().state, "healthy");
    writeFileSync(file, JSON.stringify({ pid: 123, updatedAt: Date.now() - 20000, children: { [child]: { pid: 456 } } }));
    assert.equal(status().running, true, "a recent accepted beat proves liveness even without a fresh supervisor receipt");
    utimesSync(join(w.seatBus, "machine-heartbeat.ok"), new Date(0), new Date(0));
    assert.equal(status().running, false);
    writeFileSync(join(w.seatBus, "machine-heartbeat.ok"), "demo");
  }
  writeFileSync(file, JSON.stringify({ pid: 123, updatedAt: Date.now(), children: { heartbeat: {} } }));
  assert.equal(status().state, "healthy");
  utimesSync(join(w.seatBus, "machine-heartbeat.ok"), new Date(0), new Date(0));
  assert.equal(status().state, "stopped");
});

import { spawn } from "node:child_process";
import { existsSync, mkdirSync, utimesSync } from "node:fs";
import { dirname } from "node:path";

async function cliFixture(t) {
  const w = await enrollWorld(t);
  const bin = join(w.dir, "bin"), launch = join(w.dir, "launch.log");
  mkdirSync(bin);
  for (const name of ["codex", "tmux", "herdr", "osascript", "ssh"]) {
    const body = name === "codex" ? "echo 'codex-cli 0.177.3'" : `echo "$*" >> '${launch}'\ncase "$1" in has-session) exit 1;; esac`;
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const preload = join(w.dir, "preload.mjs");
  writeFileSync(preload, `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (args?.some(a => /bin\\/(connect|crew-verify)\\.mjs$/.test(a))) return { status: 0, stdout: '', stderr: '' };
  if (String(cmd).includes('herdr')) return { status: 0, stdout: '{"workspaces":[]}', stderr: '' };
  return original(cmd, args, opts);
}; syncBuiltinESMExports();`);
  const config = { enrollBy: "caller", machineLabel: "worker", projectFolders: { demo: w.dir } };
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify(config));
  const env = drillEnv({ HOME: w.dir, AGENT_BUS_DIR: w.seatBus, RELAY_PROJECT: "demo", CREW_HUB: w.hub.base,
    RELAY_URL: w.hub.base, CREW_MUX: "tmux", CREW_NO_PROC_KILL: "1", TRANTOR_NO_KEYCHAIN: "1",
    TRANTOR_UP_HERE: "1", TRANTOR_EXPECT_MACHINE: "worker",
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: "", GIT_CEILING_DIRECTORIES: w.dir });
  const run = (args, input = "") => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", preload, join(root, "bin/crew.mjs"), "up", "--json", ...args], { env, cwd: w.dir });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.on("error", reject);
    child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, row: stdout.trim() ? JSON.parse(stdout) : {} }); });
  });
  const packet = async count => JSON.stringify({ version: 1, hub: w.hub.base, machine: "worker", project: "demo", account: await invite(w),
    seats: await Promise.all(Array.from({ length: count }, () => invite(w))) });
  return { ...w, config, run, packet, launches: () => existsSync(launch) ? readFileSync(launch, "utf8") : "" };
}

test("remote CLI consumes stdin, retries a held name and starts with the accepted key", async t => {
  const w = await cliFixture(t);
  await w.takeAsOwner(seatKey("codex:demo"));
  const input = await w.packet(1);
  const r = await w.run(["codex", "--enroll-stdin"], input);
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.row.seat, "codex-2");
  assert.match(w.launches(), /crew-runner.mjs codex-2/);
  for (const token of [JSON.parse(input).account, ...JSON.parse(input).seats]) {
    assert.equal((r.stdout + r.stderr + w.launches()).includes(token), false);
    for (const file of readdirSync(join(w.seatBus, "keys"))) assert.equal(readFileSync(join(w.seatBus, "keys", file), "utf8").includes(token), false);
  }
  assert.deepEqual(humans(w.seatBus), []);
});

for (const count of [10, 40, 120]) {
  test(`remote CLI keeps its caller invite through ${count} held names`, async t => {
    const w = await cliFixture(t);
    const old = seatKey("codex:demo");
    await w.takeAsOwner(old);
    for (let n = 2; n <= count; n++) await w.takeAsOwner(seatKey(`codex-${n}:demo`));
    const input = await w.packet(1);
    const r = await w.run(["codex", "--enroll-stdin"], input);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const suffix = Number(r.row.seat.split("-").at(-1));
    assert(suffix > count && suffix <= 999);
    assert.match(w.launches(), new RegExp(`crew-runner.mjs ${r.row.seat}`));
    assert.notEqual((await w.call(old, "GET", "/peer?session=codex%3Ademo")).status, 401);
    for (const token of [JSON.parse(input).account, ...JSON.parse(input).seats]) assert.equal((r.stdout + r.stderr).includes(token), false);
  });
}

test("two remote starts with separate caller packets claim different names", async t => {
  const w = await cliFixture(t);
  for (let n = 1; n <= 40; n++) await w.takeAsOwner(seatKey(`${n === 1 ? "codex" : `codex-${n}`}:demo`));
  // Enroll the shared account before racing the two independent seat invitations.
  assert.equal((await w.run(["--enroll-account", "--enroll-stdin"], await w.packet(0))).code, 0);
  const packets = await Promise.all([w.packet(1), w.packet(1)]);
  const results = await Promise.all(packets.map(packet => w.run(["codex", "--enroll-stdin"], packet)));
  for (const r of results) assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.notEqual(results[0].row.seat, results[1].row.seat);
});

test("remote account setup works without a checkout and missing invitations start nothing", async t => {
  const w = await cliFixture(t);
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollBy: "caller", machineLabel: "worker" }));
  const missing = await w.run(["--enroll-account"]);
  assert.equal(missing.row.needsInvite, true);
  assert.equal(missing.code, 0, "an absent account key is a successful probe, not an SSH failure");
  const setup = await w.run(["--enroll-account", "--enroll-stdin"], await w.packet(0));
  assert.equal(setup.code, 0, setup.stdout + setup.stderr);
  assert.equal(setup.row.action, "enroll-account");
  const before = readFileSync(accountKey(w), "utf8");
  const repeat = await w.run(["--enroll-account"]);
  assert.equal(repeat.code, 0, repeat.stdout + repeat.stderr);
  assert.equal(readFileSync(accountKey(w), "utf8"), before);
  assert.equal(w.launches(), "");
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify(w.config));
  const refused = await w.run(["codex"]);
  assert.equal(refused.code, 1);
  assert.match(refused.row.reason, /start this seat from your own computer/);
  assert.equal(refused.row.nothingStarted, true);
  assert.doesNotMatch(w.launches(), /new-session|send-keys|split-window/);
});

test("setup uses the configured managed SSH route and returns transport refusals", async t => {
  const w = await enrollWorld(t);
  const id = "00000000-0000-0000-0000-000000000001";
  const dir = join(w.ownerBus, "machine-ssh", id);
  mkdirSync(dir, { recursive: true });
  const path = join(dir, "config");
  writeFileSync(path, "Host *\n  BatchMode yes\n", { mode: 0o600 });
  const config = { machines: { worker: { ssh: "agents@worker", enrollBy: "caller", join: { id } } } };
  const options = { project: "demo", hub: w.hub.base, machine: "worker", route: "agents@worker", config, env: { AGENT_BUS_DIR: w.ownerBus } };
  const result = await enrollRemoteMachine({ ...options, run: async (command, args, settings) => {
    assert.equal(command, "ssh");
    assert.deepEqual(args.slice(0, 2), ["-F", path]);
    assert.equal(settings.input, undefined);
    return '{"ok":true}';
  } });
  assert.deepEqual(result, { ok: true, changed: false });
  const refused = await enrollRemoteMachine({ ...options, run: async () => { throw new Error("connection failed"); } });
  assert.equal(refused.ok, false);
  assert.match(refused.reason, /: connection failed$/);
  const secret = "ab".repeat(32);
  const leaky = await enrollRemoteMachine({ ...options, run: async () => { throw Object.assign(new Error("ssh exited 1."), { diagnostic: `noise\nrefused ${secret} here` }); } });
  assert.match(leaky.reason, /: refused \[removed\] here$/);
  const elsewhere = await enrollRemoteMachine({ ...options, run: async () => '{"ok":false,"reason":"SSH reached a different machine; no seat was started."}' });
  assert.match(elsewhere.reason, /different machine/);
});

test("real SSH stdin plumbing enrolls through a fake SSH executable and leaves repeat setup unchanged", async t => {
  const w = await cliFixture(t);
  const bin = join(w.dir, "bin");
  writeFileSync(join(bin, "ssh"), `#!/bin/sh
case "$*" in *--enroll-stdin*) extra=--enroll-stdin;; *) extra=;; esac
export HOME='${w.dir}' AGENT_BUS_DIR='${w.seatBus}' RELAY_PROJECT=demo CREW_HUB='${w.hub.base}' RELAY_URL='${w.hub.base}'
export TRANTOR_UP_HERE=1 TRANTOR_EXPECT_MACHINE=worker CREW_MUX=tmux TRANTOR_NO_KEYCHAIN=1
exec '${process.execPath}' '${join(root, "bin/crew.mjs")}' up --enroll-account --json $extra
`, { mode: 0o755 });
  process.env.AGENT_BUS_DIR = w.ownerBus;
  const options = { project: "demo", hub: w.hub.base, machine: "worker", route: "agents@worker",
    config: { machines: { worker: { ssh: "agents@worker", enrollBy: "caller" } } },
    env: drillEnv({ HOME: w.dir, AGENT_BUS_DIR: w.ownerBus, PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: "" }) };
  assert.deepEqual(await enrollRemoteMachine(options), { ok: true, changed: true });
  const path = accountKey(w);
  const before = readFileSync(path, "utf8");
  assert.deepEqual(await enrollRemoteMachine(options), { ok: true, changed: false });
  assert.equal(readFileSync(path, "utf8"), before);
  assert.equal(w.launches(), "");
});
