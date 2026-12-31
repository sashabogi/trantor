import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { enrollWorld, seatKey } from "../lib/enroll-world.mjs";
import { drillEnv } from "../drill-env.mjs";
import { spawnRunner, killRunner } from "../lib/runner-process.mjs";
import { keyFile } from "../../lib/identity.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
async function fixture(t, options) {
  const w = await enrollWorld(t, options);
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ enrollSocket: resolve(w.socket) }));
  // The keeper is asked before names are claimed; its route needs an enrolled machine identity.
  // A fixed host id keeps the signer name deterministic, and enrolling it (write scope on demo)
  // models a real machine: placement auth passes and the keeper's off mode 404s like an old hub.
  const hostKey = seatKey("enroll-host:demo", "agent");
  writeFileSync(keyFile(join(w.seatBus, "keys"), hostKey.name), JSON.stringify(hostKey), { mode: 0o600 });
  await w.takeAsOwner(hostKey, "demo", "write");
  const bin = join(w.dir, "bin"), launch = join(w.dir, "launch.log");
  mkdirSync(bin);
  for (const name of ["codex", "tmux", "herdr", "osascript", "ssh"]) {
    const body = name === "codex" ? `echo "$*" >> '${join(w.dir, "provider.log")}'\necho 'codex-cli 0.177.3'` : `echo "$*" >> '${launch}'\ncase "$1" in has-session) exit 1;; esac`;
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  const preload = join(w.dir, "preload.mjs");
  writeFileSync(preload, `import cp from 'node:child_process'; import { syncBuiltinESMExports } from 'node:module';
const original = cp.spawnSync;
cp.spawnSync = (cmd, args, opts) => {
  if (args?.some(a => /bin\\/(connect|crew-verify)\\.mjs$/.test(a))) return { status: 0, stdout: '', stderr: '' };
  return original(cmd, args, opts);
}; syncBuiltinESMExports();`);
  const env = drillEnv({ HOME: w.dir, AGENT_BUS_DIR: w.seatBus, RELAY_PROJECT: "demo", CREW_HUB: w.hub.base,
    RELAY_URL: w.hub.base, RELAY_HOST_ID: "enroll-host", CREW_MUX: "tmux", CREW_NO_PROC_KILL: "1", TRANTOR_NO_KEYCHAIN: "1",
    PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, NODE_OPTIONS: "", GIT_CEILING_DIRECTORIES: w.dir });
  const run = (...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", preload, join(root, "bin/crew.mjs"), "up", "--json", ...args], { env, cwd: w.dir });
    let stdout = "", stderr = "";
    child.stdout.on("data", chunk => stdout += chunk); child.stderr.on("data", chunk => stderr += chunk);
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("error", reject); child.on("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr, row: stdout.trim() ? JSON.parse(stdout) : {} }); });
  });
  return { ...w, run, env, launches: () => existsSync(launch) ? readFileSync(launch, "utf8") : "",
    key: name => keyFile(join(w.seatBus, "keys"), `${name}:demo`) };
}

test("up claims codex-2 when an offline key holds codex", async t => {
  const w = await fixture(t), old = seatKey("codex:demo");
  assert.equal((await w.takeAsOwner(old)).status, 200);
  const r = await w.run("codex");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.equal(r.row.seat, "codex-2");
  assert.match(r.stderr, /codex.*held.*codex-2/);
  assert.equal(existsSync(w.key("codex")), false);
  const key = JSON.parse(readFileSync(w.key("codex-2"), "utf8"));
  assert.notEqual((await w.call(key, "GET", "/peer?session=codex-2%3Ademo")).status, 401);
  assert.match(w.launches(), /crew-runner.mjs codex-2/);
  assert.notEqual((await w.call(old, "GET", "/peer?session=codex%3Ademo")).status, 401);
});

test("an explicit held name is checked again while automatic starts use the cache", async t => {
  const w = await fixture(t);
  await w.takeAsOwner(seatKey("codex:demo"));
  for (let n = 0; n < 2; n++) {
    const r = await w.run("codex", "--as", "codex");
    assert.equal(r.code, 1);
    assert.equal(r.row.nothingStarted, true);
    assert.match(r.row.reason, /another key holds/);
    assert.doesNotMatch(w.launches(), /new-session|send-keys|split-window/);
    assert.equal(existsSync(w.key("codex")), false);
    assert.equal(existsSync(join(w.dir, ".agent-bus/personas/demo/codex.json")), false);
  }
  assert.equal(w.log.length, 2);
  const r = await w.run("codex");
  assert.equal(r.row.seat, "codex-2");
  assert.equal(w.log.length, 3);
});

test("a stopped service stops the start without asking for another name, then recovers", async t => {
  const w = await fixture(t);
  await w.stopBroker();
  const r = await w.run("codex");
  assert.equal(r.code, 1);
  assert.equal(r.row.nothingStarted, true);
  assert.match(r.row.reason, /service-unreachable/);
  assert.doesNotMatch(w.launches(), /new-session|send-keys/);
  assert.equal(existsSync(w.key("codex")), false);
  assert.equal(existsSync(w.key("codex-2")), false);
  await w.restartBroker();
  assert.equal((await w.run("codex")).row.seat, "codex");
});

for (const count of [10, 40, 120]) {
  test(`${count} offline held names need only a handful of local claims`, async t => {
    const w = await fixture(t);
    const old = [];
    for (let n = 1; n <= count; n++) {
      const key = seatKey(`${n === 1 ? "codex" : `codex-${n}`}:demo`);
      old.push(key);
      assert.equal((await w.takeAsOwner(key)).status, 200);
    }
    const r = await w.run("codex");
    assert.equal(r.code, 0, r.stdout + r.stderr);
    const suffix = Number(r.row.seat.split("-").at(-1));
    assert(suffix > count && suffix <= 999);
    assert(w.log.length <= 8, `only ${w.log.length} enrollment requests`);
    assert.match(w.launches(), new RegExp(`crew-runner.mjs ${r.row.seat}`));
    for (const key of old) assert.notEqual((await w.call(key, "GET", `/peer?session=${encodeURIComponent(key.name)}`)).status, 401);
  });
}

test("simultaneous local starts reserve different free names", async t => {
  const w = await fixture(t);
  for (let n = 1; n <= 40; n++) await w.takeAsOwner(seatKey(`${n === 1 ? "codex" : `codex-${n}`}:demo`));
  const results = await Promise.all([w.run("codex"), w.run("codex")]);
  for (const r of results) assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.notEqual(results[0].row.seat, results[1].row.seat);
  assert(w.log.length <= 14);
});

test("ordinary service account keeps its requested name and dry run never enrols", async t => {
  const w = await fixture(t);
  const dry = await w.run("codex", "--dry-run");
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(w.log.length, 0);
  assert.equal(existsSync(w.key("codex")), false);
  const live = await w.run("codex");
  assert.equal(live.code, 0, live.stderr);
  assert.equal(live.row.seat, "codex");
  assert.equal(w.log.filter(line => line.startsWith("issued")).length, 1);
});

test("project and rate refusals stop without trying a second name", async t => {
  const w = await fixture(t);
  delete w.settings.hubs.demo;
  await w.restartBroker();
  const project = await w.run("codex");
  assert.match(project.row.reason, /service-project/);
  assert.equal(project.row.nothingStarted, true);
  w.settings.hubs.demo = w.hub.base;
  w.settings.limits = [{ ms: 600000, name: 0, all: 0 }];
  await w.restartBroker();
  const rate = await w.run("codex");
  assert.match(rate.row.reason, /service-rate/);
  assert.equal(rate.row.nothingStarted, true);
  assert.deepEqual(w.log, ["refused: project", "refused: rate"]);
  assert.doesNotMatch(w.launches(), /new-session|send-keys/);
});

test("a runner refused by the service exits before taking a turn", async t => {
  const w = await fixture(t);
  await w.takeAsOwner(seatKey("codex:demo"));
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(root, "bin/crew-runner.mjs"), "codex", w.dir], {
      cwd: w.dir, env: { ...w.env, CREW_PERSONA: "codex", CREW_KICKOFF: "fixture" },
    });
    let output = "";
    child.stdout.on("data", chunk => output += chunk); child.stderr.on("data", chunk => output += chunk);
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.on("error", reject); child.on("close", code => { clearTimeout(timer); resolve({ code, output }); });
  });
  assert.equal(result.code, 1, result.output);
  assert.match(result.output, /name-held.*no turn was started/);
  assert.doesNotMatch(result.output, /TURN [0-9]|turn #|Fixture kickoff/);
  assert.equal(existsSync(join(w.dir, ".agent-bus/logs/codex-demo.jsonl")), false);
  assert.equal(existsSync(join(w.dir, "provider.log")), false, "the provider was never invoked");
});

test("an owner account preserves the offline holder and claims a free name", async t => {
  const w = await fixture(t), old = seatKey("codex:demo");
  await w.takeAsOwner(old);
  writeFileSync(keyFile(join(w.seatBus, "keys"), w.owner.name), JSON.stringify(w.owner), { mode: 0o600 });
  writeFileSync(join(w.seatBus, "config.json"), JSON.stringify({ ownerIdentity: w.owner.name }));
  const r = await w.run("codex");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.row.seat, "codex-2");
  assert.equal(w.log.length, 0);
  assert.notEqual((await w.call(old, "GET", "/peer?session=codex%3Ademo")).status, 401);
});

test("a loopback account without a service or owner still enrols", async t => {
  const w = await fixture(t, { hubEnv: { RELAY_ENROLL: "tofu" } });
  writeFileSync(join(w.seatBus, "config.json"), "{}");
  const r = await w.run("codex");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.row.seat, "codex");
  const key = JSON.parse(readFileSync(w.key("codex"), "utf8"));
  assert.equal((await w.enroll(key)).ok, true, "runner's next probe still authorises the saved key");
  assert.equal(w.log.length, 0);
});

test("a later claim refusal launches none of the batch and releases earlier reservations", async t => {
  const w = await fixture(t);
  const r = await w.run("codex", "--as", "not-listed");
  assert.equal(r.row.nothingStarted, true);
  assert.match(r.row.reason, /service-name/);
  // Two codex seats exercise a successful first claim followed by the service's account rate cap.
  w.settings.limits = [{ ms: 600000, name: 5, all: 1 }];
  await w.restartBroker();
  const batch = await w.run("codex", "codex");
  assert.equal(batch.row.nothingStarted, true);
  assert.match(batch.row.reason, /service-rate/);
  assert.doesNotMatch(w.launches(), /send-keys/);
  assert.equal(existsSync(join(w.dir, ".agent-bus/personas/demo/codex.json")), false);
  assert.equal(existsSync(join(w.dir, ".agent-bus/personas/demo/codex-2.json")), false);
});

test("an unreachable hub stops up without allocating another name", async t => {
  const w = await fixture(t);
  w.env.CREW_HUB = w.env.RELAY_URL = "http://127.0.0.1:1";
  const r = await w.run("codex");
  assert.equal(r.row.nothingStarted, true);
  assert.match(r.row.reason, /hub-unreachable/);
  assert.equal(existsSync(w.key("codex")), false);
  assert.equal(existsSync(w.key("codex-2")), false);
  assert.equal(w.log.length, 0);
  assert.doesNotMatch(w.launches(), /send-keys/);
});


test("an explicit name can recover and clears its held entry", async t => {
  const w = await fixture(t), old = seatKey("codex:demo");
  await w.takeAsOwner(old);
  assert.equal((await w.run("codex", "--as", "codex")).row.nothingStarted, true);
  const held = join(w.dir, ".agent-bus", "held-personas", encodeURIComponent(w.hub.base), "demo", "codex.json");
  assert.equal(existsSync(held), true);
  writeFileSync(w.key("codex"), JSON.stringify(old), { mode: 0o600 });
  const requests = w.log.length;
  const r = await w.run("codex", "--as", "codex");
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.row.seat, "codex");
  assert.equal(existsSync(held), false);
  assert.equal(w.log.length, requests, "the known key needs only its hub probe, no service invite");
});

test("an enrolled runner boots through a 503 and registers when the hub recovers", async t => {
  const w = await fixture(t), key = seatKey("codex:demo");
  await w.takeAsOwner(key);
  writeFileSync(w.key("codex"), JSON.stringify(key), { mode: 0o600 });
  const preload = join(w.dir, "outage.mjs");
  writeFileSync(preload, `const original = globalThis.fetch; let refused = false;
globalThis.fetch = async (url, options) => {
  if (!refused && new URL(url).pathname === '/peer') {
    refused = true; console.log('FIXTURE_503');
    return new Response('{}', { status: 503 });
  }
  const response = await original(url, options);
  if (new URL(url).pathname === '/register' && response.ok) console.log('FIXTURE_REGISTERED');
  return response;
};`);
  const child = spawnRunner(["--import", preload, join(root, "bin/crew-runner.mjs"), "codex", w.dir, "--await-contract"], {
    cwd: w.dir, env: { ...w.env, CREW_PERSONA: "codex" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "", timer;
  try {
    await new Promise((resolve, reject) => {
      const read = chunk => { output += chunk; if (output.includes("FIXTURE_REGISTERED")) resolve(); };
      child.stdout.on("data", read); child.stderr.on("data", read);
      child.once("error", reject);
      child.once("close", code => reject(new Error(`runner exited ${code}: ${output}`)));
      timer = setTimeout(() => reject(new Error(`runner did not recover: ${output}`)), 15000);
    });
    assert.match(output, /FIXTURE_503/);
    assert.match(output, /hub-503.*cards may not record/);
    assert.equal(child.exitCode, null, output);
    assert.doesNotMatch(output, /no turn was started/);
    assert.equal(existsSync(join(w.dir, ".agent-bus/logs/codex-demo.jsonl")), true);
  } finally {
    clearTimeout(timer);
    await killRunner(child);
  }
});
