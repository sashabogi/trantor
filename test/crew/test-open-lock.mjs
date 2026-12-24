#!/usr/bin/env node
// #17989: one trantor open per project at a time, whoever asks, and never a second leader beside a living one.
import { scrubIdentityEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { ended, eventually } from "../lib/waits.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { asks, calls, helperWorld, launched, NEW, OLD, PROJECT, turnEnded } from "../lib/helper-world.mjs";
import { readMarker } from "../../lib/helper-host.mjs";
import { paneOfProcess, recordLeader } from "../../lib/leader.mjs";
import { processFamily } from "../../lib/session-instances.mjs";

scrubIdentityEnv();
let hub, world;
afterEach(async () => { await world?.close(); await hub?.stop(); world = hub = null; });

async function begin({ helpers = true, ...options } = {}) {
  hub = await startTestHub();
  world = await helperWorld({ hub: hub.base, takeoverMs: 60_000, ...options });
  if (helpers) world.old.helper("alpha", [asks("go"), calls("Bash", "t1")]);
  world.old.parent([launched("tool-alpha", "alpha"), turnEnded()]);
}
const open = (extra = {}) => world.run("bin/crew.mjs", ["open", PROJECT], { extra });
const started = () => world.herdrState().started?.length || 0;
const marker = () => readMarker(world.claude.pid, world.bus);
const guarded = async () => /deny/.test((await world.hook("helper-host", OLD, { tool_name: "Bash" })).stdout);
const lockFile = () => join(world.bus, "open-locks", `${PROJECT}.lock`);
const emptyPane = () => world.changeHerdr(state => { state.panes = { "W1:p5": { cwd: world.project, agent: false } }; });
const renumber = (from, to) => world.changeHerdr(state => { state.panes[to] = state.panes[from]; delete state.panes[from]; });
const noLeader = async () => { world.claude.kill("SIGKILL"); await ended(world.claude); emptyPane(); };

test("two opens at once start one session, and both name its pane", async () => {
  await begin({ helpers: false });
  await noLeader();
  const ran = await Promise.all([open(), open(), open()]);
  assert.deepEqual(ran.map(one => one.code), [0, 0, 0], ran.map(one => one.stderr).join("\n"));
  assert.equal(started(), 1);
  assert.equal(new Set(ran.map(one => one.stdout.trim().split("\n").at(-1))).size, 1);
  assert.deepEqual(readdirSync(join(world.bus, "open-locks")).filter(name => name.includes(".lock")), []);
});

test("a handoff and an open of the app at once start one session", async () => {
  await begin();
  const handoff = world.baton();
  await eventually(() => marker()?.watcher, "the watcher");
  await Promise.all([handoff, open()]);
  assert.equal(started(), 1);
  assert.equal(world.orchPane(), "W1:p2");
});

test("a second open does not type into a pane whose shell is still loading", async () => {
  await begin({ helpers: false });
  await noLeader();
  world.changeHerdr(state => { state.loading = true; });
  assert.equal((await open()).code, 0);
  assert.equal(world.herdrState().typed.length, 1);
  const second = open();
  await eventually(() => world.read("herdr.log").split("\n").filter(line => line.includes("process-info")).length > 3, "the second open to look at the pane");
  assert.equal(world.herdrState().typed.length, 1, "typed once");
  const pane = world.orchPane();
  world.changeHerdr(state => { state.loading = false; });
  await new Promise(resolve => spawn(join(world.home, "bin", "herdr"), ["pane", "run", pane, "claude"], { env: world.env, stdio: "ignore" }).once("exit", resolve));
  const ran = await second;
  assert.equal(ran.code, 0, ran.stderr);
  assert.match(ran.stderr, /reattached/);
  assert.equal(started(), 1);
});

test("a launch that never came up is started again, but only after a good look", async () => {
  await begin({ helpers: false });
  await noLeader();
  world.changeHerdr(state => { state.loading = true; });
  await open();
  world.changeHerdr(state => { state.loading = false; });
  const ran = await open({ TRANTOR_OPEN_LAUNCH_MS: "300", TRANTOR_OPEN_LOOK_MS: "300" });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 1);
});

test("an agent that was quit or crashed, of any vendor, is started again without a wait", async () => {
  await begin({ helpers: false });
  await noLeader();
  await open();
  const pane = world.orchPane(), note = join(world.bus, "open-locks", `${PROJECT}.launch`), brief = join(world.home, "brief");
  // The stub starts its own process. Here the pane's shell runs what was typed, with an agent that has no start hook and ends at once.
  mkdirSync(brief);
  writeFileSync(join(brief, "claude"), `#!/bin/sh\ncp "${note}" "${world.home}/seen"\nexit 3\n`, { mode: 0o755 });
  process.kill(world.herdr()[pane].pid, "SIGKILL");
  const shell = spawn("bash", ["-c", world.herdr()[pane].command], { env: { ...world.env, PATH: `${brief}:${world.env.PATH}` }, stdio: "ignore" });
  await new Promise(resolve => shell.once("exit", resolve));
  assert.ok(existsSync(join(world.home, "seen")), "the note stands while the agent runs");
  const ran = await open({ TRANTOR_OPEN_LAUNCH_MS: "300", TRANTOR_OPEN_LOOK_MS: "300" });
  assert.equal(ran.code, 0, ran.stderr);
  assert.doesNotMatch(ran.stderr, /does not show yet/);
  assert.equal(started(), 2);
});

test("a launch broken off with Ctrl+C is not waited for once the pane's shell has read it", async () => {
  await begin({ helpers: false });
  await noLeader();
  await open();
  process.kill(world.herdr()[world.orchPane()].pid, "SIGKILL");
  assert.ok(existsSync(join(world.bus, "open-locks", `${PROJECT}.launch`)), "nothing cleared the note");
  const began = Date.now();
  const ran = await open({ TRANTOR_OPEN_LAUNCH_MS: "25000", TRANTOR_OPEN_LOOK_MS: "1000" });
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 2);
  assert.ok(Date.now() - began < 20_000, "long before the limit");
});

test("the typed line stays short, its file is private and is gone once a shell read it", async () => {
  await begin({ helpers: false });
  await noLeader();
  world.changeHerdr(state => { state.loading = true; });
  await open();
  const typed = JSON.parse(world.read("herdr.log").split("\n").findLast(line => line.includes('"run"')))[3];
  assert.ok(typed.length < 500, `${typed.length} characters`);
  const script = typed.slice(2);
  assert.equal(statSync(script).mode & 0o777, 0o600);
  assert.match(readFileSync(script, "utf8"), /claude --permission-mode/);
  const { typedCommand } = await import("../../lib/typed-command.mjs");
  const deep = join(world.home, "h".repeat(110), "o".repeat(110), ".agent-bus"), out = join(world.home, "out");
  const line = typedCommand("p".repeat(200), deep, `echo ran >> ${out}`);
  assert.ok(line.length < 500, `${line.length} characters`);
  const shell = spawn("bash", ["-c", `${line}; ${line}`], { stdio: "ignore" });
  await new Promise(resolve => shell.once("exit", resolve));
  assert.equal(readFileSync(out, "utf8"), "ran\n", "a line typed twice runs once");
  assert.deepEqual(readdirSync(join(deep, "typed")), []);
});

test("a living parent of a leader nobody could name does not stop an open, and nobody is told to end it", async () => {
  await begin({ helpers: false });
  await noLeader();
  const server = { pid: process.pid, start: processFamily(process.pid).start };
  recordLeader(PROJECT, world.bus, { own: null, parents: () => [{ pid: 999999, start: "Mon Jan  1 00:00:00 2024" }, server] });
  const ran = await open();
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 1);
  assert.doesNotMatch(ran.stderr, /End that process/);
});

test("a leader Trantor named itself still stops an open when no pane shows it", async () => {
  await begin({ helpers: false });
  await world.hook("sessionstart", OLD, { source: "startup" });
  emptyPane();
  const ran = await open();
  assert.equal(ran.code, 1);
  assert.match(ran.stderr, new RegExp(`process ${world.claude.pid}.*End that process`));
  assert.equal(started(), 0);
});

test("beside a parent that lives on, a leader is still found by its session", async () => {
  await begin({ helpers: false });
  recordLeader(PROJECT, world.bus, { own: null, parents: () => [{ pid: process.pid, start: processFamily(process.pid).start }] });
  renumber("W1:p1", "W1:p9");
  world.changeHerdr(state => { state.panes["W1:p5"] = { cwd: world.project, agent: false }; });
  await open();
  assert.equal(started(), 0);
  assert.equal(world.orchPane(), "W1:p9");
});

test("a login shell among the parents is not taken for the leader, whatever its name", () => {
  const herdr = rows => args => args[1] === "list" ? { result: { panes: [{ pane_id: "W1:p1" }] } } : { result: { process_info: { shell_pid: 40, foreground_processes: rows } } };
  assert.equal(paneOfProcess([{ pid: 40 }], herdr([{ name: "xonsh", pid: 40 }])), "");
  assert.equal(paneOfProcess([{ pid: 40 }, { pid: 50 }], herdr([{ name: "codex", pid: 50 }])), "W1:p1");
  assert.equal(paneOfProcess([{ pid: 40, named: true }], herdr([{ name: "claude", pid: 40 }])), "W1:p1", "an agent herdr started without a shell");
});

for (const [name, procStart, extra] of [["whose file is older than the process", "Mon Jan  1 00:00:00 2024", {}], ["that is a crew seat", "", { TRANTOR_SEAT: PROJECT, RELAY_AGENT: "glm" }]]) {
  test(`a session file does not make a process the leader ${name}`, async () => {
    await begin({ helpers: false });
    await noLeader();
    const seat = spawn(join(world.home, "bin", "claude"), [], { env: { ...world.env, ...extra }, cwd: world.project, stdio: ["ignore", "pipe", "ignore"] });
    try {
      await new Promise(resolve => seat.stdout.once("data", resolve));
      world.changeHerdr(state => { state.panes["W1:p8"] = { cwd: world.project, name: "glm", agent: true, pid: seat.pid }; });
      writeFileSync(join(world.home, ".claude", "sessions", `${seat.pid}.json`), JSON.stringify({ pid: seat.pid, sessionId: OLD, procStart: procStart || processFamily(seat.pid).start }));
      const ran = await open();
      assert.equal(ran.code, 0, ran.stderr);
      assert.equal(started(), 1);
      assert.notEqual(world.orchPane(), "W1:p8");
    } finally { seat.kill("SIGKILL"); await ended(seat); }
  });
}

test("a dead holder is taken over, a living one is waited for up to a limit and nothing is started", async () => {
  await begin({ helpers: false });
  await noLeader();
  mkdirSync(join(world.bus, "open-locks"), { recursive: true });
  writeFileSync(lockFile(), JSON.stringify({ pid: 999999, start: "", id: "dead" }));
  assert.equal((await open()).code, 0);
  assert.equal(started(), 1);
  writeFileSync(lockFile(), JSON.stringify({ pid: process.pid, start: processFamily(process.pid).start, id: "living" }));
  const ran = await open({ TRANTOR_OPEN_WAIT_MS: "700" });
  assert.equal(ran.code, 1);
  assert.match(ran.stderr, new RegExp(`another open of ${PROJECT} \\(process ${process.pid}\\).*Nothing was started`));
  assert.equal(started(), 1);
});

test("our own open fails while another one is still at work: the lead is not taken back", async () => {
  await begin();
  const slow = join(world.home, "slow");
  mkdirSync(slow);
  const go = join(world.home, "go");
  writeFileSync(join(slow, "herdr"), `#!/bin/sh\nif [ "$1 $2" = "pane split" ]; then while [ ! -e ${go} ]; do sleep 0.1; done; fi\nexec "${join(world.home, "bin", "herdr")}" "$@"\n`, { mode: 0o755 });
  const failing = join(world.home, "failing");
  const handoff = world.baton([], { extra: { TRANTOR_BATON_REOPEN: `while [ ! -e ${failing} ]; do sleep 0.1; done; exit 7` } });
  await eventually(() => marker()?.watcher, "the watcher");
  const other = open({ PATH: `${slow}:${world.env.PATH}` });
  await eventually(() => existsSync(lockFile()), "the other open to begin");
  writeFileSync(failing, "");
  await eventually(() => /reopen FAILED/.test(world.log()), "our open to fail");
  await eventually(() => /another open/.test(world.log()) || !marker(), "the handoff to decide");
  assert.equal(marker()?.state, "opening", world.log());
  writeFileSync(go, "");
  await Promise.all([handoff, other]);
  await world.hook("sessionstart", NEW, { source: "startup" });
  await eventually(() => marker()?.state === "hosting", "the successor to lead");
  assert.equal(world.orchPane(), "W1:p2");
  assert.equal(await guarded(), true);
});

test("an open that ends well but whose row is gone stays opening, and its session leads", async () => {
  await begin({ pollMs: 5000 });
  const rows = join(world.bus, "crew-windows.txt");
  copyFileSync(rows, `${rows}.old`);
  await world.baton([], { extra: { TRANTOR_BATON_REOPEN: `${world.env.TRANTOR_BATON_REOPEN} && cp "${rows}.old" "${rows}"` } });
  assert.equal(marker()?.state, "opening", world.log());
  await world.hook("sessionstart", NEW, { source: "startup" });
  await eventually(() => marker()?.state === "hosting", "the successor to lead");
  await eventually(() => world.orchPane() === "W1:p2", "its row");
  assert.equal(await guarded(), true);
});

for (const [name, content] of [["held by a stopped process", () => JSON.stringify({ pid: process.pid, start: processFamily(process.pid).start, id: "held" })], ["empty", () => ""]]) {
  test(`with the marker lock ${name} the successor still gets its handoff, and leads`, async () => {
    await begin();
    await world.baton();
    const lock = join(world.bus, "helper-hosts.lock");
    writeFileSync(lock, content());
    const said = await world.hook("sessionstart", NEW, { source: "startup" });
    assert.match(said.stdout, /TASK: go on/);
    assert.match(said.stdout, /alpha/);
    if (content()) rmSync(lock);
    await eventually(() => marker()?.state === "hosting", "the successor to lead");
  });
}

test("a leader whose pane got another id is found by its process, and no second one starts", async () => {
  await begin({ helpers: false });
  await world.hook("sessionstart", OLD, { source: "startup" });
  renumber("W1:p1", "W2:p9");
  world.changeHerdr(state => { state.panes["W1:p5"] = { cwd: world.project, agent: false }; });
  const ran = await open();
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 0);
  assert.equal(world.orchPane(), "W2:p9");
});

test("a leader from before this version is found by its session", async () => {
  await begin({ helpers: false });
  renumber("W1:p1", "W1:p9");
  world.changeHerdr(state => { state.panes["W1:p5"] = { cwd: world.project, agent: false }; });
  await open();
  assert.equal(started(), 0);
  assert.equal(world.orchPane(), "W1:p9");
});

test("beside a helper host the moved successor is found, never the host", async () => {
  await begin();
  await world.baton();
  await world.hook("sessionstart", NEW, { source: "startup" });
  await eventually(() => marker()?.state === "hosting", "the successor to lead");
  renumber("W1:p2", "W1:p9");
  writeFileSync(join(world.bus, "crew-windows.txt"), `${PROJECT}\therdrws\t__ws__\tW1\n`);
  const ran = await open();
  assert.equal(ran.code, 0, ran.stderr);
  assert.equal(started(), 1);
  assert.equal(world.orchPane(), "W1:p9");
});

test("down keeps a workspace with a living leader or helper host in it, and says so", async () => {
  await begin();
  await world.baton();
  await world.hook("sessionstart", NEW, { source: "startup" });
  await eventually(() => marker()?.state === "hosting", "the successor to lead");
  process.kill(marker().watcher.pid, "SIGSTOP");
  renumber("W1:p2", "W1:p9");
  writeFileSync(join(world.bus, "crew-windows.txt"), `${PROJECT}\therdrws\t__ws__\tW1\n`);
  const down = await world.run("bin/crew.mjs", ["down", "--all", "--yes"]);
  assert.match(down.stdout, /W1:p9.*stays open/);
  assert.ok(world.herdr()["W1:p1"] && world.herdr()["W1:p9"]);
  process.kill(world.processOf(NEW), "SIGKILL");
  writeFileSync(join(world.bus, "crew-windows.txt"), `${PROJECT}\therdrws\t__ws__\tW1\n`);
  assert.match((await world.run("bin/crew.mjs", ["down", "--all", "--yes"])).stdout, /W1:p1.*stays open/, "the helper host alone is reason enough");
  assert.ok(world.herdr()["W1:p1"]);
});
