import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync, spawn } from "node:child_process";
import { setupMachine, remoteHub, SETUP_STEPS } from "../../lib/machine-setup/setup.mjs";
import { checkMachine } from "../../lib/machine-check.mjs";
import { PREFIX, NODE_VERSION, pathScript, configScript, nodeScript, supervisorScript, npmScript, herdrScript } from "../../lib/machine-setup/scripts.mjs";
import { guardedScript, runCommand } from "../../lib/machine-setup/transport.mjs";
import { restartDelay, startSupervisor } from "../../lib/machine-setup/supervisor.mjs";
import { inventory, frame, snapshot } from "./machine-check-fixture.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
// The scripts refuse root on purpose, and a full run on a server may be root.
const ordinary = { skip: process.getuid?.() === 0 && "needs an ordinary account; run this file as one" };
function fixture(t) {
  mkdirSync(join(root, ".agent-bus-out"), { recursive: true });
  const home = mkdtempSync(join(root, ".agent-bus-out/machine-install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "package.json"), '{"type":"commonjs"}');
  const id = "11111111-1111-4111-8111-111111111111", bus = join(home, ".agent-bus");
  mkdirSync(join(bus, "machine-ssh", id), { recursive: true });
  writeFileSync(join(bus, "machine-ssh", id, "config"), "Host 100.100.0.2\n", { mode: 0o600 });
  const config = { machines: { fixture: { ssh: "agents@100.100.0.2", join: { id } } } };
  writeFileSync(join(bus, "config.json"), JSON.stringify(config));
  const env = { ...process.env, HOME: home, AGENT_BUS_DIR: bus };
  return { home, config, env };
}
function machineReport(route, _run, options) {
  return checkMachine(route, (_command, args) => {
    if (args.includes("-G")) return "user agents\nport 22";
    if (args.at(-1).includes("capture hub_")) return frame("hub_0", "200");
    return inventory({ agent_claude: [""], agent_kimi: [""], auth_claude: ["false"], auth_codex: ["false"] }, {
      ...snapshot, machine: "fixture", health: { ...snapshot.health, machine: "fixture" }, check: { hubs: [{ project: "sample", configured: true, address: "https://hub.example" }], projects: [{ project: "sample", present: true }] },
    });
  }, options);
}
function shellInput(input) {
  const text = String(input), match = /child\.stdin\.end\((.*)\);/.exec(text);
  return match ? JSON.parse(match[1]) : text;
}
function fakeSetup(t, options = {}) {
  const w = fixture(t), events = [], calls = [], finished = new Set();
  let current, dropped = false;
  const run = async (command, args, opts) => {
    calls.push({ command, args, opts, id: current });
    if (command === "git") {
      const action = args[2];
      if (action === "rev-parse") return "a".repeat(40);
      if (action === "config" && args[3] === "user.name") return "Fixture";
      if (action === "config" && args[3] === "user.email") return "fixture@example.invalid";
      if (action === "config" && args[3] === "--get") throw new Error("unset");
      return "";
    }
    assert.equal(command, "ssh"); assert.equal(args[0], "-F");
    assert(args.includes("StrictHostKeyChecking=yes")); assert(opts.timeout > 0 && opts.timeout <= 600_000);
    assert(!args.join(" ").includes("sudo"));
    if (String(opts.input).includes('exec "$HOME/.local/bin/trantor" machine self --json')) return JSON.stringify({ machine: options.self ?? "fixture" });
    if (options.fail === current) throw new Error("The fixture step failed.");
    if (options.drop === current && !dropped) { dropped = true; const error = new Error("Connection lost"); error.connectionLost = true; throw error; }
    const input = shellInput(opts.input);
    if (input.includes("const selected =")) return "unchanged";
    const wanted = /const wanted = (.*);/.exec(input);
    if (wanted) return wanted[1];
    if (current === "trantor" && input.includes("echo needed")) return finished.has(current) ? "unchanged" : "needed";
    if (current === "trantor" && !input.includes("trantor.sha256")) return "";
    const result = finished.has(current) ? "unchanged" : "changed"; finished.add(current); return result;
  };
  const deps = { ...w, run, pack: async () => Buffer.from("package fixture"), checkout: () => w.home, hubInfo: () => ({ url: "https://hub.example" }),
    enroll: async () => ({ ok: true }), check: machineReport, save: label => label,
    emit: row => { events.push(row); if (row.state === "running") current = row.id; },
  };
  return { ...w, deps, events, calls, finished };
}
test("all setup steps use managed SSH, JSON state pairs and the existing check truth", async t => {
  const w = fakeSetup(t);
  const result = await setupMachine("fixture", { projects: ["sample"] }, w.deps);
  assert(result.ok, JSON.stringify(result));
  assert.equal(JSON.parse(readFileSync(join(w.home, ".agent-bus/config.json"))).machines.fixture.enrollBy, "caller");
  assert.deepEqual(w.events.map(row => row.state), SETUP_STEPS.flatMap(() => ["running", "ok"]));
  assert.deepEqual(result.report.steps.map(row => row.id), machineReport("agents@fixture", null, { projects: ["sample"] }).steps.map(row => row.id));
  assert.equal(result.report.steps.find(row => row.id === "agents").state, "missing", "Provider login stays an honest, separate check fact");
  const push = w.calls.find(row => row.command === "git" && row.args.includes("push"));
  assert(push); assert.match(push.opts.env.GIT_SSH_COMMAND, /ssh -F/);
  assert(!w.calls.some(row => row.command === "git" && row.args.includes("--force")));
  w.events.length = 0;
  const again = await setupMachine("fixture", { projects: ["sample"] }, w.deps);
  assert(again.ok); assert(again.steps.filter(row => !["projects"].includes(row.id)).every(row => !row.changed));
});
for (const id of ["node", "path", "trantor", "herdr", "claude", "codex", "kimi", "config", "projects", "services"]) {
  test(`${id}: failed step is reported with a retry and a broken connection is resumed`, async t => {
    const broken = fakeSetup(t, { fail: id });
    const failed = await setupMachine("fixture", { projects: ["sample"], step: id }, broken.deps);
    assert(!failed.ok); const row = failed.steps.find(row => row.id === id);
    assert.equal(row.state, "failed"); assert.match(row.next, new RegExp(`--step ${id}`));
    const dropped = fakeSetup(t, { drop: id });
    const resumed = await setupMachine("fixture", { projects: ["sample"], step: id }, dropped.deps);
    assert(resumed.ok, JSON.stringify(resumed));
    assert(dropped.calls.filter(row => row.id === id && row.command === "ssh").length >= 2);
  });
}
test("unmanaged routes, invalid steps and loopback hubs fail before mutation", async t => {
  const w = fakeSetup(t);
  await assert.rejects(setupMachine("unknown", {}, w.deps), /saved machine/);
  await assert.rejects(setupMachine("fixture", { step: "bogus" }, w.deps), /Unknown setup step/);
  for (const url of ["http://localhost:4477", "http://localhost.:4477", "http://127.1:4477", "http://[::1]:4477", "http://[::ffff:127.0.0.1]:4477", "http://0.0.0.0:4477"]) assert.throws(() => remoteHub(url), /loopback/);
  await assert.rejects(setupMachine("fixture", { projects: ["sample"] }, { ...w.deps, hubInfo: () => ({ url: "http://localhost:4477" }) }), /loopback/);
  assert.equal(w.calls.length, 0);
  assert.equal(remoteHub("https://hub.example"), "https://hub.example");
});
test("a project that can't be copied is named and doesn't hold up the machine", async t => {
  const w = fakeSetup(t), run = w.deps.run;
  w.deps.checkout = project => project === "pinned-only" ? null : join(w.home, project);
  w.deps.run = async (command, args, opts) => {
    if (command === "git" && args[1].endsWith("empty") && args[2] === "rev-parse") throw new Error("git exited 128");
    return run(command, args, opts);
  };
  const result = await setupMachine("fixture", { projects: ["sample", "pinned-only", "empty"] }, w.deps);
  assert(result.ok, JSON.stringify(result));
  const row = result.steps.find(step => step.id === "projects");
  assert.match(row.reason, /pinned-only has no folder on this computer/); assert.match(row.reason, /empty has no commit yet/);
});
test("one failed copy doesn't stop the others, and the step says which one it was", async t => {
  const w = fakeSetup(t), run = w.deps.run, pushed = [], enrolled = [];
  w.deps.enroll = async ({ project }) => { enrolled.push(project); return { ok: true }; };
  w.deps.checkout = project => join(w.home, project);
  w.deps.run = async (command, args, opts) => {
    if (command === "git" && args.includes("push")) {
      assert(opts.timeout >= 1_800_000, "a big project needs more than three minutes");
      if (args[1].endsWith("broken")) throw new Error("git exited 1");
      pushed.push(args[1]);
    }
    if (command === "ssh" && shellInput(opts.input).includes(".git/trantor-machine-setup")) return "changed";
    return run(command, args, opts);
  };
  const result = await setupMachine("fixture", { projects: ["one", "broken", "two"] }, w.deps);
  assert.equal(pushed.length, 2); assert(!result.ok);
  assert.deepEqual(enrolled, ["one", "two"]);
  const row = result.steps.find(step => step.id === "projects");
  assert.equal(row.state, "failed"); assert.match(row.reason, /1 of 3 .*broken/);
  assert(w.events.some(event => event.id === "projects" && event.state === "running" && event.reason === "Copying 2 of 3: broken"));
  assert.equal(result.steps.find(step => step.id === "services").state, "ok");
});
test("a machine without projects can finish", async t => {
  const w = fakeSetup(t);
  w.deps.check = (route, run, options) => { const report = machineReport(route, run, options); return { ...report, steps: report.steps.map(row => ["hub", "heartbeat"].includes(row.id) ? { ...row, state: "missing" } : row) }; };
  const result = await setupMachine("fixture", {}, w.deps);
  assert(result.ok, JSON.stringify(result.steps.at(-1).reason));
  assert(!(await setupMachine("fixture", { projects: ["sample"] }, w.deps)).ok, "with a project the hub must answer");
});
test("PATH/config scripts execute idempotently and preserve unrelated configuration", ordinary, t => {
  const w = fixture(t);
  writeFileSync(join(w.home, ".bashrc"), "[ -z \"$PS1\" ] && return\n# existing\n");
  writeFileSync(join(w.home, ".agent-bus/config.json"), JSON.stringify({ keep: "yes" }));
  const run = script => spawnSync("/bin/sh", ["-s"], { input: script, env: w.env, timeout: 10_000, encoding: "utf8" });
  const sample = join(w.home, "development/sample");
  mkdirSync(sample, { recursive: true });
  assert.equal(spawnSync("git", ["init", "-q", sample]).status, 0);
  assert.equal(spawnSync("git", ["-C", sample, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-qm", "fixture"]).status, 0);
  for (const script of [pathScript, configScript([{ project: "sample", hub: "https://hub.example" }])]) {
    const first = run(script); assert.equal(first.status, 0, first.stderr); assert.match(first.stdout, /changed/);
    const second = run(script); assert.equal(second.status, 0, second.stderr); assert.match(second.stdout, /^unchanged\s*$/);
  }
  assert(readFileSync(join(w.home, ".bashrc"), "utf8").startsWith("export PATH="));
  const config = JSON.parse(readFileSync(join(w.home, ".agent-bus/config.json")));
  assert.equal(config.keep, "yes"); assert.equal(config.enrollBy, "caller"); assert.equal(config.projectFolders.sample, join(w.home, "development/sample"));
});
test("generated shell is valid, installs pinned Node with an official checksum, and has no root escalation", () => {
  for (const script of [nodeScript, pathScript, configScript([]), supervisorScript(["sample"]), guardedScript("exit 0", 1000)]) {
    assert.equal(spawnSync("sh", ["-n"], { input: script, timeout: 5000 }).status, 0);
    assert.doesNotMatch(script, /sudo|launchctl bootstrap/);
  }
  assert.match(nodeScript, /SHASUMS256/); assert.match(nodeScript, /checksum does not match/);
  assert.match(nodeScript, /--proto '=https'/); assert.match(PREFIX, /id -u/);
  assert.deepEqual([0, 1, 2, 20].map(restartDelay), [1000, 2000, 4000, 60_000]);
});
test("local and remote command deadlines end the whole fixture process group", async t => {
  const w = fixture(t);
  await assert.rejects(runCommand(process.execPath, ["-e", "setInterval(()=>{},1000)"], { timeout: 60 }), /time limit/);
  const result = spawnSync("sh", ["-s"], { input: guardedScript("sleep 30", 60), env: w.env, timeout: 3000 });
  assert.equal(result.status, 1);
});

test("Node archive installation checks bytes before extracting, repeats unchanged, and rejects a mismatch", ordinary, t => {
  for (const mismatch of [false, true]) {
    const w = fixture(t), bin = join(w.home, "stubs"); mkdirSync(bin);
    const stub = `#!${process.execPath}
const fs=require('node:fs'),p=require('node:path'),c=require('node:crypto');
const args=process.argv.slice(2), name=p.basename(process.argv[1]);
const home=process.env.HOME;
if(name==='curl') {
  fs.appendFileSync(p.join(home,'downloads'),args.join(' ')+'\\n');
  const target=args[args.indexOf('-o')+1];
  const body=args.some(x=>x.endsWith('SHASUMS256.txt'))
    ? (${mismatch} ? '0'.repeat(64) : c.createHash('sha256').update('fixture archive').digest('hex'))+'  node-v${NODE_VERSION}-linux-x64.tar.gz\\n'
    : 'fixture archive';
  fs.writeFileSync(target,body);
} else if(name==='uname') console.log(args[0]==='-s'?'Linux':'x86_64');
else if(name==='tar') {
  fs.writeFileSync(p.join(home,'extracted'),'yes');
  const dir=p.join(args[args.indexOf('-C')+1],'node-v${NODE_VERSION}-linux-x64/bin');fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(p.join(dir,'node'),'#!/bin/sh\\necho v${NODE_VERSION}\\n',{mode:0o755});
}
`;
    for (const name of ["curl", "uname", "tar"]) writeFileSync(join(bin, name), stub, { mode: 0o755 });
    const script = nodeScript.replace('export PATH="', `export PATH="${bin}:`);
    const run = () => spawnSync("sh", ["-s"], { input: script, env: w.env, timeout: 8000, encoding: "utf8" });
    const first = run();
    if (mismatch) {
      assert.equal(first.status, 1); assert.match(first.stderr, /checksum does not match/);
      assert.throws(() => readFileSync(join(w.home, "extracted")), /ENOENT/);
    } else {
      assert.equal(first.status, 0, first.stderr); assert.equal(readFileSync(join(w.home, "extracted"), "utf8"), "yes");
      const requests = readFileSync(join(w.home, "downloads"), "utf8");
      assert.equal(requests.trim().split("\n").length, 2); assert.match(requests, /https:\/\/nodejs.org\/dist\/v/);
      const second = run(); assert.equal(second.status, 0, second.stderr); assert.equal(second.stdout.trim(), "unchanged");
      assert.equal(readFileSync(join(w.home, "downloads"), "utf8"), requests);
    }
  }
});
test("agent package steps use the home prefix and skip working binaries", ordinary, t => {
  const w = fixture(t), bin = join(w.home, "stubs"); mkdirSync(bin);
  writeFileSync(join(bin, "npm"), `#!${process.execPath}
const fs=require('node:fs'),p=require('node:path');
const spec=process.argv.at(-1), binary=spec.includes('anthropic')?'claude':spec.includes('openai')?'codex':'kimi';
if(process.env.npm_config_prefix!==p.join(process.env.HOME,'.local'))process.exit(1);
fs.appendFileSync(p.join(process.env.HOME,'npm-calls'),spec+'\\n');
fs.writeFileSync(p.join(process.env.npm_config_prefix,'bin',binary),'#!/bin/sh\\necho 1.2.3\\n',{mode:0o755});
`, { mode: 0o755 });
  for (const [binary, spec] of [["claude", "@anthropic-ai/claude-code"], ["codex", "@openai/codex"], ["kimi", "@moonshot-ai/kimi-code"]]) {
    const script = npmScript(binary, spec).replace('export PATH="', `export PATH="${bin}:`);
    for (const expected of ["changed", "unchanged"]) {
      const result = spawnSync("sh", ["-s"], { input: script, env: w.env, timeout: 5000, encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr); assert.equal(result.stdout.trim(), expected);
    }
  }
  assert.equal(readFileSync(join(w.home, "npm-calls"), "utf8").trim().split("\n").length, 3);
});
test("supervisor starts only account children, backs off failures, and stops its own process groups", ordinary, async t => {
  const w = fixture(t), children = [];
  mkdirSync(join(w.home, ".local/share/trantor-machine"), { recursive: true });
  writeFileSync(join(w.home, ".local/share/trantor-machine/projects.json"), '["sample"]');
  let clock = 1000, tick;
  const stop = startSupervisor({ home: w.home, now: () => clock, schedule: fn => { tick = fn; return 1; }, cancel: () => {},
    probe: () => ({ status: 1, stdout: "" }),
    spawnChild: (command, args, opts) => {
      assert(command.startsWith(w.home) || command === process.execPath);
      assert.equal(opts.env.HOME, w.home); assert.equal(opts.detached, true);
      const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], opts); children.push(child); return child;
    },
  });
  t.after(stop);
  assert.equal(children.length, 3);
  const status = () => JSON.parse(readFileSync(join(w.home, ".agent-bus/machine-supervisor.json")));
  assert(status().children.heartbeat.pid > 0);
  const dead = children[0];
  const ended = new Promise(resolve => dead.once("exit", resolve)); process.kill(dead.pid, "SIGTERM"); await ended;
  assert.equal(status().children.herdr.next, 2000);
  clock = 1999; tick(); assert.equal(children.length, 3);
  clock = 2000; tick(); assert.equal(children.length, 4);
  const heartbeat = children[2];
  const retired = new Promise(resolve => heartbeat.once("exit", resolve));
  writeFileSync(join(w.home, ".local/share/trantor-machine/projects.json"), '[]');
  tick(); await retired;
  assert(!status().children["heartbeat:sample"]);
  assert(!status().children.heartbeat);
  clock += 60000; tick();
  assert.equal(children.length, 4, "removed projects never restart a heartbeat");
  await stop();
  for (const child of children) assert.throws(() => process.kill(child.pid, 0), /ESRCH/);
});

// #18985: a supervisor that died without stop() left detached children (reparented to 1), and
// the next supervisor started a second set next to them. A starting supervisor ends what its
// dead predecessor left — pids from the status file, validated by command line and uid, plus
// older generations found by sweeping for our child commands with parent 1 under our account.
test("a starting supervisor ends only its dead predecessor's children", ordinary, async t => {
  const w = fixture(t);
  mkdirSync(join(w.home, ".local/share/trantor-machine"), { recursive: true });
  writeFileSync(join(w.home, ".local/share/trantor-machine/projects.json"), '["sample"]');
  const uid = process.getuid(), signals = [];
  // Linux and macOS homes, one per row: matching is on the command shape, not the path.
  const psText = [
    [4444, 1, uid, "node /Users/alice/.local/lib/node_modules/trantor/bin/machine.mjs heartbeat run sample"],
    [5555, 1, uid, "node /Users/alice/.local/lib/node_modules/trantor/bin/resource-guardian.mjs run"],
    [6666, 1, uid, "node /home/agents/.local/lib/node_modules/trantor/bin/machine.mjs heartbeat run sample"],
    [7777, 1, uid, "node /x/machine.mjs heartbeat run other"],
    [8888, 1, 0, "node /x/machine.mjs heartbeat run sample"],
    [9999, 1, uid, "node /x/herdr server"],
  ].map(([pid, ppid, rowUid, command]) => `${pid} ${ppid} ${rowUid} ${command}`).join("\n") + "\n";
  writeFileSync(join(w.home, ".agent-bus/machine-supervisor.json"), JSON.stringify({
    pid: 4242, updatedAt: 1,
    children: { "heartbeat:sample": { pid: 4444 }, guardian: { pid: 5555 }, "heartbeat:legacy": { pid: 8888 } },
  }));
  let nextPid = 100;
  const stop = startSupervisor({ home: w.home, graceMs: 30, stopGraceMs: 30, now: () => 10_000,
    schedule: fn => fn, cancel: () => {},
    probe: (command) => command === "ps" ? { status: 0, stdout: psText } : { status: 1, stdout: "" },
    signal: (pid, sig) => { signals.push([pid, sig]); },
    spawnChild: () => { const child = { pid: nextPid++, once: () => {} }; return child; },
  });
  t.after(stop);
  const termed = new Set(signals.filter(([, sig]) => sig === "SIGTERM").map(([pid]) => pid));
  assert(termed.has(-4444) && termed.has(-5555) && termed.has(-6666), JSON.stringify(signals));
  assert(!signals.some(([pid]) => [7777, 8888, 9999].some(other => Math.abs(pid) === other)), JSON.stringify(signals));
  await new Promise(resolve => setTimeout(resolve, 120));
  const killed = new Set(signals.filter(([, sig]) => sig === "SIGKILL").map(([pid]) => pid));
  assert(killed.has(-4444) && killed.has(-5555) && killed.has(-6666), JSON.stringify(signals));
});

// #18985: after the installed CLI changes version, the supervisor waits for the package to hold
// still for 30 s, then restarts guardian and heartbeats one after the other — never herdr — so
// the children run the new version.
test("the supervisor rolls guardian and heartbeats onto a new CLI version, not herdr", ordinary, async t => {
  const w = fixture(t);
  mkdirSync(join(w.home, ".local/share/trantor-machine"), { recursive: true });
  writeFileSync(join(w.home, ".local/share/trantor-machine/projects.json"), '["sample"]');
  const cliPkg = join(w.home, ".local/lib/node_modules/trantor/package.json");
  mkdirSync(join(w.home, ".local/lib/node_modules/trantor"), { recursive: true });
  const setVersion = (version, mtimeSeconds) => {
    writeFileSync(cliPkg, JSON.stringify({ version }) + "\n");
    const when = new Date(mtimeSeconds * 1000);
    utimesSync(cliPkg, when, when);
  };
  setVersion("0.18.294", 1_800_000);
  let clock = 1_800_000_000, tick;
  const events = [], signals = [];
  let nextPid = 100;
  const child = () => { const fake = { pid: nextPid++, once: () => {} }; return fake; };
  const stop = startSupervisor({ home: w.home, graceMs: 30, stopGraceMs: 30, now: () => clock,
    schedule: fn => { tick = fn; return 1; }, cancel: () => {},
    probe: () => ({ status: 1, stdout: "" }),
    signal: (pid, sig) => { signals.push([pid, sig]); if (sig === "SIGTERM") setImmediate(() => process.emit("exit-check")); },
    spawnChild: (command, args) => { events.push(["launch", args.join(" ")]); return child(); },
  });
  t.after(stop);
  tick();
  const launches = () => events.filter(([kind]) => kind === "launch").length;
  assert.equal(launches(), 3, "herdr, guardian and one heartbeat start");
  // A new version: seen, then ignored while the file keeps changing, then rolled after 30 s still.
  setVersion("0.18.295", 1_800_100);
  tick();
  clock += 31_000;
  setVersion("0.18.295", 1_800_200);
  tick();
  assert.equal(launches(), 3, "an unsettled package restarts nothing");
  clock += 31_000;
  tick();
  const deadline = Date.now() + 5000;
  while (launches() < 5 && Date.now() < deadline) await new Promise(resolve => setImmediate(resolve));
  assert.equal(launches(), 5, "guardian and heartbeat restart, herdr does not");
  const guardian = events.filter(([, what]) => what.includes("resource-guardian")).length;
  const heartbeat = events.filter(([, what]) => what.includes("machine.mjs heartbeat")).length;
  const herdr = events.filter(([, what]) => !what.includes("resource-guardian") && !what.includes("machine.mjs")).length;
  assert.equal(guardian, 2); assert.equal(heartbeat, 2); assert.equal(herdr, 1);
  // Guardian stops and relaunches before the heartbeat is touched, one after the other.
  const order = events.map(([, what]) => what.includes("resource-guardian") ? "guardian" : what.includes("machine.mjs") ? "heartbeat" : "herdr");
  assert.deepEqual(order, ["herdr", "guardian", "heartbeat", "guardian", "heartbeat"]);
  // The new version is the baseline now: a stable file on the same version restarts nothing.
  setVersion("0.18.295", 1_800_300);
  clock += 120_000;
  tick();
  assert.equal(launches(), 5);
});

// #18985: the drill, for real — kill -9 a live supervisor twice. After each restart exactly one
// heartbeat per project is alive (the orphans were reaped), and after the installed CLI's version
// changes the children come up on the new version. Every process lives under the fixture home.
test("a SIGKILLed supervisor leaves one heartbeat per project and children follow an update", ordinary, { timeout: 240_000 }, async t => {
  const w = fixture(t);
  const cli = join(w.home, ".local/lib/node_modules/trantor"), machineDir = join(w.home, ".local/share/trantor-machine");
  mkdirSync(join(cli, "bin"), { recursive: true });
  mkdirSync(machineDir, { recursive: true });
  writeFileSync(join(cli, "package.json"), JSON.stringify({ version: "0.18.294" }) + "\n");
  // Child stand-ins: report the CLI version they started with, then stay alive like a heartbeat.
  const stub = `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path");
const home = process.env.HOME;
const project = process.argv.at(-1) === "run" ? "guardian" : process.argv.at(-1);
const version = JSON.parse(fs.readFileSync(path.join(home, ".local/lib/node_modules/trantor/package.json"), "utf8")).version;
fs.writeFileSync(path.join(home, ".agent-bus", "child-" + project + ".version"), version + "\\n");
setInterval(() => {}, 3600000);
`;
  writeFileSync(join(cli, "bin", "machine.mjs"), stub, { mode: 0o755 });
  writeFileSync(join(cli, "bin", "resource-guardian.mjs"), stub, { mode: 0o755 });
  writeFileSync(join(machineDir, "projects.json"), '["alpha","beta"]');
  const supervisorPids = [];
  t.after(() => { for (const pid of supervisorPids) try { process.kill(pid, "SIGKILL"); } catch {} });
  const start = () => {
    const child = spawn(process.execPath, [join(root, "lib/machine-setup/supervisor.mjs")], { env: { ...w.env, HOME: w.home }, stdio: "ignore" });
    supervisorPids.push(child.pid);
    return child;
  };
  const status = () => JSON.parse(readFileSync(join(w.home, ".agent-bus/machine-supervisor.json"), "utf8"));
  const waitFor = async (what, timeoutMs) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) { try { const value = what(); if (value) return value; } catch {} await new Promise(resolve => setTimeout(resolve, 250)); }
    throw new Error("timed out");
  };
  const heartbeats = project => {
    const r = spawnSync("ps", ["-axo", "command="], { encoding: "utf8" });
    return r.stdout.split("\n").filter(line => line.includes(join(cli, "bin/machine.mjs heartbeat run " + project))).length;
  };
  start();
  await waitFor(() => { const s = status(); return s.children["heartbeat:alpha"]?.pid > 0 && s.children["heartbeat:beta"]?.pid > 0 && s.children.guardian?.pid > 0 && s; }, 20_000);
  for (const project of ["alpha", "beta"]) assert.equal(heartbeats(project), 1, `one ${project} heartbeat under the fixture home`);
  for (let round = 0; round < 2; round += 1) {
    process.kill(supervisorPids.at(-1), "SIGKILL");
    await waitFor(() => { const s = status(); return s.pid !== supervisorPids.at(-1) && s.pid > 0 && s; }, 60_000).catch(() => null);
    start();
    await waitFor(() => { const s = status(); return s.pid === supervisorPids.at(-1) && s.children["heartbeat:alpha"]?.pid > 0 && s.children["heartbeat:beta"]?.pid > 0 && Date.now() - s.updatedAt < 5000 && s; }, 30_000);
    for (const project of ["alpha", "beta"]) assert.equal(heartbeats(project), 1, `round ${round + 1}: exactly one ${project} heartbeat, the orphan was reaped`);
  }
  writeFileSync(join(cli, "package.json"), JSON.stringify({ version: "0.18.295" }) + "\n");
  await waitFor(() => {
    for (const who of ["guardian", "alpha", "beta"]) {
      try { if (readFileSync(join(w.home, `.agent-bus/child-${who}.version`), "utf8").trim() !== "0.18.295") return null; }
      catch { return null; }
    }
    return true;
  }, 120_000);
  await waitFor(() => { try { process.kill(supervisorPids.at(-1), 0); return true; } catch { return null; } }, 5000);
  process.kill(supervisorPids.at(-1), "SIGTERM");
  await waitFor(() => { try { process.kill(supervisorPids.at(-1), 0); return null; } catch { return true; } }, 10_000);
  for (const project of ["alpha", "beta"]) assert.equal(heartbeats(project), 0, `no ${project} heartbeat survives a clean stop`);
});

test("project copies use a real managed push, repeat unchanged, and preserve dirty remote work", ordinary, async t => {
  const { setupProject } = await import("../../lib/machine-setup/projects.mjs");
  const w = fixture(t), checkout = join(w.home, "source"), remoteHome = join(w.home, "remote"), bin = join(w.home, "bin");
  for (const dir of [checkout, remoteHome, bin]) mkdirSync(dir);
  writeFileSync(join(remoteHome, "package.json"), '{"type":"commonjs"}');
  writeFileSync(join(bin, "ssh"), `#!${process.execPath}
const {spawn}=require('node:child_process');
const args=process.argv.slice(2);
if(args.includes('-G')) { console.log('hostname fixture');process.exit(0); }
const child=spawn('/bin/sh',['-c',args.at(-1)],{env:{...process.env,HOME:process.env.FIXTURE_REMOTE_HOME},stdio:'inherit'});
child.once('exit',code=>process.exit(code??1));
`, { mode: 0o755 });
  const env = { ...w.env, PATH: `${bin}:${process.env.PATH}`, FIXTURE_REMOTE_HOME: remoteHome };
  const git = args => runCommand("git", ["-C", checkout, ...args], { env, timeout: 5000 });
  await git(["init", "-b", "source"]); await git(["config", "user.name", "Fixture"]); await git(["config", "user.email", "fixture@example.invalid"]);
  writeFileSync(join(checkout, "README.md"), "one\n"); await git(["add", "README.md"]); await git(["commit", "-m", "first"]);
  const deps = {
    route: "agents@fixture", machine: w.config.machines.fixture,
    options: ["-F", join(w.home, ".agent-bus/machine-ssh", w.config.machines.fixture.join.id, "config")], env,
    remote: script => runCommand("sh", ["-s"], { input: script, env: { ...env, HOME: remoteHome }, timeout: 5000 }),
    run: runCommand,
  };
  const row = { project: "sample", checkout };
  assert.equal(await setupProject(row, deps), "changed");
  const target = join(remoteHome, "development/sample");
  assert.equal(readFileSync(join(target, "README.md"), "utf8"), "one\n");
  const remoteGit = args => runCommand("git", ["-C", target, ...args], { env, timeout: 5000 });
  assert.equal(await remoteGit(["remote"]), "");
  assert.equal(await remoteGit(["config", "receive.denyCurrentBranch"]), "updateInstead");
  assert.equal(await remoteGit(["config", "user.email"]), "fixture@example.invalid");
  assert.equal(await setupProject(row, deps), "unchanged");
  writeFileSync(join(target, "README.md"), "keep remote work\n");
  writeFileSync(join(checkout, "README.md"), "two\n"); await git(["add", "README.md"]); await git(["commit", "-m", "second"]);
  await assert.rejects(setupProject(row, deps), /git exited/);
  assert.equal(readFileSync(join(target, "README.md"), "utf8"), "keep remote work\n");
  assert.throws(() => readFileSync(join(w.home, ".ssh/config")), /ENOENT/);
});

test("remote step locks serialize retries and remove their lock after completion", async t => {
  const w = fixture(t);
  const run = name => runCommand("sh", ["-s"], {
    input: guardedScript(`printf '${name} start\\n' >> "$HOME/order"; sleep 0.1; printf '${name} end\\n' >> "$HOME/order"`, 3000, "fixture"), env: w.env, timeout: 5000,
  });
  await Promise.all([run("first"), run("second")]);
  const lines = readFileSync(join(w.home, "order"), "utf8").trim().split("\n");
  assert(["first start,first end,second start,second end", "second start,second end,first start,first end"].includes(lines.join(",")));
  assert.throws(() => readFileSync(join(w.home, ".local/share/trantor-machine/locks/fixture.lock")), /ENOENT/);
});
test("public CLI emits setup/check JSON states, rejects a missing step, and adopts the checked routing ID", t => {
  const w = fixture(t), bin = join(w.home, "bin"); mkdirSync(bin);
  const bus = join(w.home, ".agent-bus"), path = join(bus, "config.json");
  writeFileSync(path, JSON.stringify(w.config));
  const data = inventory({ agent_claude: [""], agent_kimi: [""] }, { ...snapshot, check: { hubs: [{ project: "sample", configured: true, address: "https://hub.example" }], projects: [] } });
  writeFileSync(join(bin, "ssh"), `#!${process.execPath}
const args=process.argv.slice(2);
if(args.includes('-G'))console.log('user agents\\nport 22');
else if(args.at(-1).includes('capture os'))console.log(${JSON.stringify(data)});
else if(args.at(-1).includes('capture hub_'))console.log(${JSON.stringify(frame("hub_0", "200"))});
else {let input='';process.stdin.on('data',b=>input+=b);process.stdin.on('end',()=>console.log(input.includes('machine self --json')?JSON.stringify({machine:'studio-mac'}):'unchanged'));}
`, { mode: 0o755 });
  const env = { ...w.env, PATH: `${bin}:${process.env.PATH}` };
  const cli = args => spawnSync(process.execPath, [join(root, "bin/machine.mjs"), "setup", "fixture", ...args, "--json"], { env, timeout: 10_000, encoding: "utf8" });
  const invalid = cli(["--step"]); assert.equal(invalid.status, 1); assert.match(invalid.stdout, /needs a value/);
  const result = cli(["--step", "path"]); assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout.trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(events.slice(0, -1).map(row => [row.id, row.state]), [["path", "running"], ["path", "ok"], ["check", "running"], ["check", "ok"]]);
  assert.equal(events.at(-1).ok, true); assert.equal(events.at(-1).steps.length, 2);
  assert.equal(events.at(-1).label, snapshot.machine); assert(events.at(-1).report.steps.length > 0);
  const saved = JSON.parse(readFileSync(path)); assert(!saved.machines.fixture); assert.equal(saved.machines[snapshot.machine].ssh, w.config.machines.fixture.ssh);
});

test("caller enrollment receives only the registered route and reports first use versus repeat", async t => {
  const w = fakeSetup(t); let calls = 0;
  w.deps.enroll = async options => {
    assert.equal(options.machine, "fixture"); assert.equal(options.route, w.config.machines.fixture.ssh);
    assert.equal(options.project, "sample"); assert.equal(options.hub, "https://hub.example");
    assert.equal(options.config.machines.fixture.enrollBy, "caller");
    assert.equal(options.env.AGENT_BUS_DIR, w.env.AGENT_BUS_DIR);
    return { ok: true, changed: calls++ === 0 };
  };
  const first = await setupMachine("fixture", { projects: ["sample"] }, w.deps);
  assert(first.ok); assert(first.steps.find(row => row.id === "enroll").changed);
  const second = await setupMachine("fixture", { projects: ["sample"], step: "enroll" }, w.deps);
  assert(second.ok); assert(!second.steps.find(row => row.id === "enroll").changed);
  const failed = await setupMachine("fixture", { projects: ["sample"], step: "enroll" }, { ...w.deps, enroll: async () => ({ ok: false, reason: "The owner refused enrollment." }) });
  assert(!failed.ok); assert.match(failed.steps.find(row => row.id === "enroll").reason, /owner refused/);
  const accepted = await setupMachine("fixture", { projects: ["sample"], step: "enroll" }, { ...w.deps, enroll: async () => ({ ok: true }) });
  assert(accepted.ok); assert.equal(Object.hasOwn(accepted.steps.find(row => row.id === "enroll"), "changed"), false);
});

test("one refused enrollment names each outcome and still starts services for accepted projects", async t => {
  const w = fakeSetup(t), attempted = [], outcomes = [];
  w.deps.projectResult = row => outcomes.push(row);
  w.deps.enroll = async ({ project }) => {
    attempted.push(project);
    if (project === "refused") return { ok: false, reason: "The owner refused this project." };
    if (project === "offline") throw new Error("The hub did not answer.");
    return { ok: true, changed: true };
  };
  const result = await setupMachine("fixture", { projects: ["refused", "sample", "offline", "last"] }, w.deps);
  assert.equal(result.ok, false);
  assert.deepEqual(attempted, ["refused", "sample", "offline", "last"]);
  const enrollment = result.steps.find(row => row.id === "enroll");
  assert.deepEqual(enrollment.projects, [
    { project: "refused", state: "failed", reason: "The owner refused this project." },
    { project: "sample", state: "ok" },
    { project: "offline", state: "failed", reason: "The hub did not answer." },
    { project: "last", state: "ok" },
  ]);
  assert.match(enrollment.reason, /refused .*owner refused.*offline .*hub did not answer/);
  assert.deepEqual(w.events.filter(row => row.id === "enroll" && row.project).map(row => row.reason), [
    "refused: The owner refused this project.", "sample: enrolled", "offline: The hub did not answer.", "last: enrolled",
  ]);
  assert.equal(result.steps.find(row => row.id === "services").state, "ok");
  const service = w.calls.find(row => row.id === "services" && shellInput(row.opts.input).includes("projectsFile"));
  assert.match(shellInput(service.opts.input), /\["sample","last"\]/);
  assert.deepEqual(outcomes.filter(row => row.state === "failed").map(row => row.project), ["refused", "offline"]);
});

test("provisional setup adopts the remote ID before enrollment and accepts the old join label on retry", async t => {
  const w = fakeSetup(t), entry = w.config.machines.fixture, provisional = `joined-${entry.join.id}`;
  w.config.machines = { [provisional]: entry };
  const file = join(w.env.AGENT_BUS_DIR, "config.json"); writeFileSync(file, JSON.stringify(w.config));
  let enrollments = 0;
  w.deps.enroll = async ({ machine, config, route }) => {
    assert.equal(machine, "fixture"); assert.equal(route, entry.ssh);
    assert(!config.machines[provisional]); assert.equal(config.machines.fixture.join.id, entry.join.id);
    assert.equal(JSON.parse(readFileSync(file)).machines.fixture.join.id, entry.join.id);
    enrollments++; return { ok: true };
  };
  const first = await setupMachine(provisional, { projects: ["sample"] }, w.deps);
  assert(first.ok, JSON.stringify(first)); assert.equal(first.label, "fixture");
  const at = w.events.findIndex(row => row.id === "trantor" && row.state === "ok");
  assert(w.events.slice(0, at).every(row => row.label === provisional));
  assert(w.events.slice(at).every(row => row.label === "fixture"));
  const retry = await setupMachine(provisional, { projects: ["sample"], step: "enroll" }, w.deps);
  assert(retry.ok, JSON.stringify(retry)); assert.equal(enrollments, 2);
});

test("a single step resolves identity first; invalid IDs and collisions stop before enrollment", async t => {
  for (const self of ["fixture", "bad id", "occupied"]) {
    const w = fakeSetup(t, { self }), entry = w.config.machines.fixture, provisional = `joined-${entry.join.id}`;
    w.config.machines = { [provisional]: { ...entry, name: "Invited" }, occupied: { name: "Other", ssh: "agents@other" } };
    const file = join(w.env.AGENT_BUS_DIR, "config.json"), before = JSON.stringify(w.config); writeFileSync(file, before);
    let calls = 0;
    w.deps.enroll = async ({ machine }) => { calls++; assert.equal(machine, "fixture"); return { ok: true }; };
    const result = await setupMachine(provisional, { projects: ["sample"], step: "enroll" }, w.deps);
    assert.equal(result.ok, self === "fixture", JSON.stringify(result));
    assert.equal(calls, self === "fixture" ? 1 : 0);
    if (self !== "fixture") {
      assert.equal(readFileSync(file, "utf8"), before);
      assert.equal(result.steps.length, 2);
      assert.match(result.steps.at(-1).reason, self === "occupied" ? /already used/ : /invalid routing ID/);
    }
  }
});


test("a stale provisional label cannot select a different join identity", async t => {
  const w = fakeSetup(t), entry = w.config.machines.fixture;
  const provisional = `joined-${entry.join.id}`;
  w.config.machines[provisional] = { ...entry, join: { id: "22222222-2222-4222-8222-222222222222" } };
  await assert.rejects(setupMachine(provisional, { step: "enroll" }, w.deps), /no longer belongs/);
  assert.equal(w.calls.length, 0);
});

test('enroll without --project discovers the projects registered on the remote machine', async t => {
  const w = fakeSetup(t), enrolled = [];
  const run = w.deps.run;
  w.deps.run = async (command, args, options) => {
    if (command === 'ssh' && args.at(-1).includes('machine self --json --check-data')) {
      return JSON.stringify({ check: { listed: true, projects: [{ project: 'sample', present: true }, { project: 'gone', present: false }] } });
    }
    return run(command, args, options);
  };
  w.deps.enroll = async ({ project }) => { enrolled.push(project); return { ok: true, changed: true }; };
  const result = await setupMachine('fixture', { step: 'enroll' }, w.deps);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(enrolled, ['sample']);
  assert.deepEqual(result.steps.find(row => row.id === 'enroll').projects, [{ project: 'sample', state: 'ok' }]);
});

test('enroll without registered projects explains that nothing can be enrolled', async t => {
  const w = fakeSetup(t);
  const run = w.deps.run;
  w.deps.run = async (command, args, options) => command === 'ssh' && args.at(-1).includes('machine self --json --check-data')
    ? JSON.stringify({ check: { listed: true, projects: [] } }) : run(command, args, options);
  w.deps.enroll = async () => assert.fail('empty enrollment must not run');
  await assert.rejects(setupMachine('fixture', { step: 'enroll' }, w.deps), /No projects are registered on this machine/);
});
