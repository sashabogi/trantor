import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { resolve, join } from "node:path";
import test from "node:test";
import { generate, verifyRequest } from "../../lib/identity.mjs";
import { machineHealthRows, recordMachineBeat, resetMachinesForTest } from "../../lib/capacity-machines.mjs";
import { heartbeatService, runHeartbeat, sendHeartbeat } from "../../lib/machine-heartbeat.mjs";

function fixture(t) {
  const root = resolve(".agent-bus-out");
  mkdirSync(root, { recursive: true });
  const home = mkdtempSync(join(root, "beat & 50% $test '"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, bus: join(home, "bus"), systemDir: join(home, "system") };
}

const options = {
  refresh: async () => {}, candidates: () => [], host: "studio-mac", hub: "https://hub.invalid/", config: { machineLabel: "studio" },
  os: { cpus: () => [1, 2], loadavg: () => [1], totalmem: () => 1024, freemem: () => 256 },
};

test("machine key signs the exact POST without a seat", async () => {
  const identity = generate();
  const key = name => { assert.equal(name, "studio-mac:demo"); return identity; };
  const request = async (url, init) => {
    assert.equal(url.href, "https://hub.invalid/machines/health");
    assert.equal(init.method, "POST");
    assert.equal(verifyRequest({ ...init, path: url.pathname }).pubkey, identity.pubkey);
    const data = JSON.parse(init.body);
    assert.equal(data.project, "demo");
    assert.equal(data.machine, "studio");
    assert.equal(data.cpuPct, 50);
    assert.equal(data.memUsed, 768);
    return Response.json({ ok: true });
  };
  assert.equal(await sendHeartbeat("demo", { ...options, key, request }), true);
});

test("missing key and explicit opt-out send nothing", async () => {
  const deps = { ...options, key: () => null, request: () => assert.fail("unexpected request") };
  await assert.rejects(sendHeartbeat("demo", deps), /machine key/);
  assert.equal(await sendHeartbeat("demo", { ...deps, config: { healthHeartbeat: false } }), false);
});

test("invite-only hub accepts the configured owner after refusing the host", async () => {
  const keys = { "studio-mac:demo": generate(), operator: generate() };
  const seen = [];
  const request = async (url, init) => {
    seen.push(verifyRequest({ ...init, path: url.pathname }).pubkey);
    return seen.length === 1 ? new Response(null, { status: 401 }) : Response.json({ ok: true });
  };
  await sendHeartbeat("demo", { ...options, key: name => keys[name], config: { ownerIdentity: "operator" }, request });
  assert.deepEqual(seen, Object.values(keys).map(k => k.pubkey));
});

test("immediate beat and 30s retries keep capacity fresh over ten simulated idle minutes", async t => {
  const { home: bus } = fixture(t);
  resetMachinesForTest();
  t.after(resetMachinesForTest);
  const identity = generate();
  let now = 0, attempts = 0;
  const errors = [];
  const request = async (_, init) => {
    attempts++;
    if (attempts === 3) throw new Error("offline");
    assert.ok(recordMachineBeat(JSON.parse(init.body), now));
    return Response.json({ ok: true });
  };
  const tick = runHeartbeat("demo", {
    bus, report: error => errors.push(error),
    send: project => sendHeartbeat(project, { ...options, key: () => identity, request }),
    schedule: (fn, delay) => { assert.equal(delay, 30000); return fn; },
  });
  assert.equal(attempts, 1);
  await new Promise(resolve => setImmediate(resolve));
  for (now = 30000; now <= 600000; now += 30000) {
    assert.equal(machineHealthRows(now)[0].stale, false);
    await tick();
  }
  assert.equal(attempts, 21);
  assert.deepEqual(errors, ["offline"]);
  assert.equal(machineHealthRows(690001)[0].stale, true);
});

// #18985: a heartbeat whose supervisor died without stop() is reparented to 1 and ends itself,
// so a killed supervisor leaves nothing behind. One started by a person or launchd has parent 1
// from the start — that is not an orphan and keeps beating.
test("a heartbeat ends itself when orphaned; a launchd-started one beats on", async t => {
  const { bus } = fixture(t);
  mkdirSync(bus, { recursive: true });
  let parent = 4242, beats = 0;
  const exits = [];
  const start = born => {
    parent = born;
    let tickFn;
    runHeartbeat("demo", {
      bus, schedule: fn => { tickFn = fn; return 1; }, janitor: () => {},
      send: async () => { beats += 1; return true; },
      ppid: () => parent, exit: code => exits.push(code),
    });
    return tickFn;
  };
  const supervisorBorn = start(4242);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(beats, 1);
  assert.deepEqual(exits, []);
  parent = 1;
  await supervisorBorn();
  assert.deepEqual(exits, [0], "the orphaned heartbeat ends itself");
  assert.equal(beats, 1, "no beat fires after the orphan check");
  const launchdBorn = start(1);
  await new Promise(resolve => setImmediate(resolve));
  await launchdBorn();
  assert.equal(beats, 3, "parent 1 from the start is not an orphan; it keeps beating");
  assert.deepEqual(exits, [0]);
});

for (const [platform, uid] of [["darwin", 501], ["linux", 1000], ["linux", 0]]) {
  test(`${platform} uid ${uid} service lifecycle and doctor states`, async t => {
    const paths = fixture(t);
    const calls = [];
    let active = false;
    const mac = platform === "darwin";
    const runner = (cmd, args) => {
      assert.equal(cmd, mac ? "launchctl" : "systemctl");
      if (!mac) assert.equal(args.includes("--user"), uid !== 0);
      calls.push(args.join(" "));
      if (args.includes("print") || args.includes("is-active")) {
        return { status: active ? 0 : 1, stdout: mac ? "state = running" : "active\n" };
      }
      return { status: 0, stdout: "" };
    };
    const service = action => heartbeatService(action, { ...paths, platform, uid, runner, project: "demo" });
    assert.equal(service("status").state, "missing");
    const { unit } = service("install");
    assert.ok(unit.startsWith(paths.home + "/"));
    const contents = readFileSync(unit, "utf8");
    const launcher = join(paths.bus, "launchers", "trantor-machine-heartbeat");
    assert.match(readFileSync(launcher, "utf8"), /'heartbeat' 'run' 'demo'/);
    if (mac) {
      if (process.platform === "darwin") execFileSync("plutil", ["-lint", unit]);
      assert.match(contents, /<key>StandardErrorPath<\/key><string>.*machine-heartbeat\.log<\/string>/);
      assert.match(contents, /<key>KeepAlive<\/key><true\/>/);
      assert.ok(contents.includes(launcher.replaceAll("&", "&amp;").replaceAll("'", "&apos;")));
      assert.ok(calls.includes(`bootstrap gui/501 ${unit}`));
    } else {
      assert.ok(contents.includes("50%% $$test"));
      assert.ok(contents.includes(uid ? "WantedBy=default.target" : "WantedBy=multi-user.target"));
      assert.match(contents, /StandardError=journal/);
      assert.match(contents, /Restart=always/);
      assert.ok(calls.some(call => call.endsWith("restart trantor-machine-heartbeat.service")));
    }
    assert.equal(service("status").state, "stopped");
    active = true;
    assert.equal(service("status").state, "no recent successful beat");
    const errors = [];
    runHeartbeat("demo", {
      bus: paths.bus, send: async () => { throw new Error("hub offline"); },
      report: message => errors.push(message), schedule: () => {},
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(errors, ["hub offline"]);
    assert.equal(service("status").lastError, "hub offline");
    assert.match(service("status").log, mac ? /machine-heartbeat\.log$/ : /^journalctl .*trantor-machine-heartbeat.service$/);
    runHeartbeat("demo", { bus: paths.bus, send: async () => true, schedule: () => {} });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(service("status").state, "healthy");
    assert.equal(service("status").lastError, null);
    utimesSync(join(paths.bus, "machine-heartbeat.ok"), 1, 1);
    assert.equal(service("status").state, "no recent successful beat");
    calls.length = 0;
    service("uninstall");
    assert.ok(calls.some(call => call.includes(mac ? "bootout gui/501/" : "disable --now")));
    assert.equal(existsSync(launcher), false);
    assert.equal(service("status").state, "missing");
  });
}

for (const name of ["studio-mac:demo", "human", "operator"]) {
  test(`generated launcher signs for the pinned hub with only ${name} enrolled`, t => {
    const paths = fixture(t);
    const { bus } = paths;
    const identity = { ...generate(), name, kind: "human" };
    mkdirSync(join(bus, "keys"), { recursive: true });
    writeFileSync(join(bus, "keys", name.replace(":", "_") + ".json"), JSON.stringify(identity));
    writeFileSync(join(bus, "config.json"), JSON.stringify({ hubs: { demo: "https://hub.invalid" } }));
    heartbeatService("install", {
      ...paths, platform: "linux", uid: 1000, project: "demo", runner: () => ({ status: 0 }),
    });
    const stub = `
      globalThis.setInterval = () => {};
      globalThis.fetch = async (url, { method, headers, body }) => {
        console.log(JSON.stringify({ url, method, headers, body }));
        return Response.json({ ok: true });
      };
    `;
    const preload = "data:text/javascript;base64," + Buffer.from(stub).toString("base64");
    const output = execFileSync("/bin/bash", [join(bus, "launchers", "trantor-machine-heartbeat")], {
      encoding: "utf8", timeout: 8000, env: { TRANTOR_NO_KEYCHAIN: "1", RELAY_HOST_ID: "studio-mac", NODE_OPTIONS: "--import=" + preload },
    });
    const post = output.trim().split("\n").map(line => JSON.parse(line)).find(row => row.url);
    assert.equal(post.url, "https://hub.invalid/machines/health");
    assert.equal(verifyRequest({ ...post, path: "/machines/health" }).pubkey, identity.pubkey);
    assert.equal(readFileSync(join(bus, "machine-heartbeat.ok"), "utf8"), "demo");
  });
}

test('heartbeat refresh signs capacity reads, saves facts and refreshes only every three minutes', async t => {
  const { refreshWorkCapacity } = await import('../../lib/machine-heartbeat.mjs');
  const { readWorkCapacity } = await import('../../lib/work-capacity-cache.mjs');
  const { bus } = fixture(t);
  const identity = generate(), now = Date.now();
  let requests = 0;
  const args = { project: 'demo', hub: 'https://hub.invalid/', bus, identity, now,
    request: async (url, init) => {
      requests++;
      assert.equal(url.pathname + url.search, '/capacity?project=demo');
      assert.equal(verifyRequest({ ...init, path: url.pathname + url.search }).pubkey, identity.pubkey);
      return Response.json({ machines: [{ machine: 'box', ts: now }], budgets: { providers: [{ provider: 'codex', remainingPct: 80 }] } });
    } };
  await refreshWorkCapacity(args);
  assert.equal(readWorkCapacity(bus, 'demo', args.hub).capacity.budgets.providers[0].remainingPct, 80);
  await refreshWorkCapacity({ ...args, now: now + 120000 });
  assert.equal(requests, 1);
  await refreshWorkCapacity({ ...args, now: now + 180000 });
  assert.equal(requests, 2);
  assert.equal(readWorkCapacity(bus, 'demo', 'https://different.invalid'), null);
});
