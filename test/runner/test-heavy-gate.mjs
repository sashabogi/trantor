import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { drillEnv } from "../drill-env.mjs";
import { eventually } from "../lib/waits.mjs";
import { agentCliFromCommandLine, chainVerdict, cliNameOf, parseDarwinTable, tableCache } from "../../lib/heavy-gate.mjs";

const ROOT = new URL("../../", import.meta.url).pathname.replace(/\/$/, "");
const OUT = join(ROOT, ".agent-bus-out");
const WRAPPER = join(ROOT, "bin", "heavy-gate.mjs");
mkdirSync(OUT, { recursive: true });

function workspace(t, slots) {
  const dir = mkdtempSync(join(OUT, "heavy-gate-test-"));
  const bus = join(dir, "bus");
  mkdirSync(bus, { recursive: true });
  const pathBin = join(dir, "path-bin");
  mkdirSync(pathBin);
  symlinkSync(process.execPath, join(pathBin, "node"));
  symlinkSync("/usr/bin/dirname", join(pathBin, "dirname"));
  writeFileSync(join(bus, "config.json"), JSON.stringify({ heavyGateSlots: slots }));
  const fixture = join(dir, "fixture.mjs");
  writeFileSync(fixture, `import { writeFileSync, existsSync } from "node:fs";
const [id, duration] = process.argv.slice(2);
writeFileSync(new URL(id + ".start", import.meta.url), JSON.stringify({ pid: process.pid, at: Date.now() }));
const finish = () => { writeFileSync(new URL(id + ".end", import.meta.url), JSON.stringify({ at: Date.now() })); process.exit(0); };
if (duration === "hold") setInterval(() => { if (existsSync(new URL(id + ".release", import.meta.url))) finish(); }, 20);
else if (duration === "forever") setTimeout(() => {}, 1e9);
else setTimeout(finish, Number(duration));
`);
  t.after(() => {
    for (const name of readdirSync(dir).filter(name => name.endsWith(".start"))) {
      try { process.kill(JSON.parse(readFileSync(join(dir, name), "utf8")).pid, "SIGKILL"); } catch {}
    }
    rmSync(dir, { recursive: true, force: true });
  });
  const env = drillEnv({ AGENT_BUS_DIR: bus, TRANTOR_HEAVY_GATE_BUS_DIR: bus, PATH: pathBin });
  delete env.TRANTOR_HEAVY_GATE_HELD;
  delete env.TRANTOR_HEAVY_GATE_WAIT_DIR;
  return { dir, bus, fixture, env };
}

function gated(workspace, id, duration, extra = {}) {
  const child = spawn(process.execPath, [WRAPPER, "--", process.execPath, workspace.fixture, id, String(duration)], {
    env: { ...workspace.env, ...extra.env }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const done = new Promise(resolve => child.on("close", (code, signal) => resolve({ code, signal, output })));
  return { child, done, output: () => output };
}

const waitFor = path => eventually(() => existsSync(path), path);

function timing(dir, id, kind) {
  return JSON.parse(readFileSync(join(dir, `${id}.${kind}`), "utf8"));
}

const release = (dir, id) => writeFileSync(join(dir, `${id}.release`), "");

test("two slots run three commands at most two at once and queue the third", async t => {
  const w = workspace(t, 2);
  const a = gated(w, "a", "hold"), b = gated(w, "b", "hold");
  await Promise.all([waitFor(join(w.dir, "a.start")), waitFor(join(w.dir, "b.start"))]);
  const c = gated(w, "c", 50);
  await eventually(() => c.output().includes("waiting for a heavy-gate slot (2 in use)"), "the third command to queue behind two held slots");
  assert.equal(existsSync(join(w.dir, "c.start")), false, "the third command starts only once a holder releases its slot");
  release(w.dir, "a");
  await waitFor(join(w.dir, "c.start"));
  release(w.dir, "b");
  const results = await Promise.all([a, b, c].map(run => run.done));
  assert.ok(results.every(result => result.code === 0), JSON.stringify(results));
  const events = ["a", "b", "c"].flatMap(id => [
    { at: timing(w.dir, id, "start").at, delta: 1 },
    { at: timing(w.dir, id, "end").at, delta: -1 },
  ]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0, peak = 0;
  for (const event of events) {
    active += event.delta;
    peak = Math.max(peak, active);
  }
  assert.equal(peak, 2);
  const ends = ["a", "b", "c"].map(id => timing(w.dir, id, "end").at);
  const starts = ["a", "b", "c"].map(id => timing(w.dir, id, "start").at);
  assert.ok(Math.max(...starts) >= Math.min(...ends), "the third command starts only after a holder finishes");
  assert.equal(results.filter(result => result.output.includes("waiting for a heavy-gate slot (2 in use)")).length, 1);
});

test("a SIGKILLed holder's stale slot is reclaimed", async t => {
  const w = workspace(t, 1);
  const holder = gated(w, "holder", 30000);
  await waitFor(join(w.dir, "holder.start"));
  process.kill(holder.child.pid, "SIGKILL");
  process.kill(timing(w.dir, "holder", "start").pid, "SIGKILL");
  const stopped = await holder.done;
  assert.notEqual(stopped.code, 0);
  const next = gated(w, "next", 100);
  await waitFor(join(w.dir, "next.start"));
  assert.equal((await next.done).code, 0);
});

test("a nested gate inherits its parent's slot instead of deadlocking", async t => {
  const w = workspace(t, 1);
  const holder = gated(w, "outer", 1200);
  await waitFor(join(w.dir, "outer.start"));
  const nested = gated(w, "nested", 100, { env: { TRANTOR_HEAVY_GATE_HELD: "1" } });
  await waitFor(join(w.dir, "nested.start"));
  assert.equal((await nested.done).code, 0);
  assert.equal((await holder.done).code, 0);
});

test("the cargo shim gates build but lets light cargo subcommands through", async t => {
  const w = workspace(t, 1);
  const fakeBin = join(w.dir, "fake-bin");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "cargo"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
const id = "cargo-" + (process.argv.includes("build") ? "build" : "check");
writeFileSync(new URL("../" + id + ".start", import.meta.url), JSON.stringify({ pid: process.pid, at: Date.now() }));
setTimeout(() => writeFileSync(new URL("../" + id + ".end", import.meta.url), JSON.stringify({ at: Date.now() })), 100);
`, { mode: 0o755 });
  const holder = gated(w, "cargo-holder", "hold");
  await waitFor(join(w.dir, "cargo-holder.start"));
  const env = { ...w.env, PATH: `${join(ROOT, "bin", "heavy-gate-shim")}:${fakeBin}:${w.env.PATH}` };
  const cargo = (...args) => {
    const child = spawn(join(ROOT, "bin", "heavy-gate-shim", "cargo"), args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    return { done: new Promise(resolve => child.on("close", code => resolve({ code, output }))), output: () => output };
  };
  const check = cargo("check");
  const build = cargo("--manifest-path", "ignored", "build");
  await waitFor(join(w.dir, "cargo-check.start"));
  await eventually(() => build.output().includes("waiting for a heavy-gate slot (1 in use)"), "cargo build to queue behind the heavy holder");
  assert.equal(existsSync(join(w.dir, "cargo-build.start")), false, "cargo build waits for the heavy holder");
  release(w.dir, "cargo-holder");
  assert.equal((await check.done).code, 0);
  assert.equal((await holder.done).code, 0);
  assert.equal((await build.done).code, 0);
  assert.ok(timing(w.dir, "cargo-build", "start").at >= timing(w.dir, "cargo-holder", "end").at);
  assert.match(build.output(), /waiting for a heavy-gate slot \(1 in use\)/);
});

test("npx vitest run is gated by the seat shim", async t => {
  const w = workspace(t, 1);
  const fakeBin = join(w.dir, "fake-npx");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "npx"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(new URL("../npx-vitest.start", import.meta.url), JSON.stringify({ pid: process.pid, at: Date.now() }));
setTimeout(() => writeFileSync(new URL("../npx-vitest.end", import.meta.url), JSON.stringify({ at: Date.now() })), 100);
`, { mode: 0o755 });
  const holder = gated(w, "npx-holder", "hold");
  await waitFor(join(w.dir, "npx-holder.start"));
  const env = { ...w.env, PATH: `${join(ROOT, "bin", "heavy-gate-shim")}:${fakeBin}:${w.env.PATH}` };
  const child = spawn(join(ROOT, "bin", "heavy-gate-shim", "npx"), ["vitest", "run"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", chunk => { output += chunk; });
  child.stderr.on("data", chunk => { output += chunk; });
  const done = new Promise(resolve => child.on("close", code => resolve(code)));
  await eventually(() => output.includes("waiting for a heavy-gate slot (1 in use)"), "npx vitest to queue behind the held slot");
  assert.equal(existsSync(join(w.dir, "npx-vitest.start")), false);
  release(w.dir, "npx-holder");
  assert.equal((await holder.done).code, 0);
  assert.equal(await done, 0);
  assert.ok(timing(w.dir, "npx-vitest", "start").at >= timing(w.dir, "npx-holder", "end").at);
  assert.match(output, /waiting for a heavy-gate slot \(1 in use\)/);
});

test("queued gates move the watchdog deadline and do not count as silence", async t => {
  const w = workspace(t, 1);
  const stamp = join(w.dir, "stamp.json");
  const err = join(w.dir, "err.txt");
  const stall = join(w.dir, "stall");
  const turnState = join(w.dir, "turnstate.json");
  const waitDir = join(w.dir, "wait");
  const workDir = join(w.dir, "work");
  const deadlineFile = join(workDir, ".agent-bus", "deadline");
  mkdirSync(waitDir);
  mkdirSync(join(workDir, ".agent-bus"), { recursive: true });
  writeFileSync(err, "");
  const startedAt = Date.now();
  writeFileSync(stamp, JSON.stringify({
    turn: 1, startedAt, runner: `${process.pid}.1`,
    box: { maxMs: 1000, extendMs: 500, ceilingMs: 1000, extensionsMax: 0, deadlineFile, extFile: join(w.dir, "extensions") },
  }));
  const watchdog = spawn(process.execPath, [join(ROOT, "bin", "turn-watchdog.mjs"), stamp, err, "400", "seat:proj", "proj", "http://127.0.0.1:1", "", workDir, stall, turnState, waitDir], {
    env: drillEnv(), stdio: "ignore",
  });
  t.after(() => { try { watchdog.kill("SIGKILL"); } catch {} });
  const record = join(waitDir, "wait.json");
  const waitStart = Date.now();
  const beat = () => writeFileSync(record, JSON.stringify({ pid: process.pid, waiting: true, updatedAt: Date.now(), totalMs: Date.now() - waitStart }));
  beat();
  const heartbeat = setInterval(beat, 100);
  try {
    await eventually(() => {
      let deadline = 0;
      try { deadline = Number(readFileSync(deadlineFile, "utf8")) * 1000; } catch { return false; }
      return !existsSync(stall) && deadline >= startedAt + 1000 + 1400;
    }, "the heavy wait to move the box deadline past the box without a stall");
  } finally { clearInterval(heartbeat); }
  assert.equal(existsSync(stall), false, "a queued gate must not trip the stall watchdog");
  writeFileSync(record, JSON.stringify({ pid: process.pid, waiting: false, updatedAt: Date.now(), totalMs: Date.now() - waitStart }));
  await waitFor(stall);
});


test("ten seats with different project buses share the four machine slots", async t => {
  const w = workspace(t, 4);
  const ids = Array.from({ length: 10 }, (_, i) => `seat-${i}`);
  const results = await Promise.all(ids.map(id => gated(w, id, 350, { env: {
    HOME: join(w.dir, id), AGENT_BUS_DIR: join(w.dir, id, "bus"), RELAY_DATA_DIR: join(w.dir, id, "relay"),
  } }).done));
  assert.ok(results.every(r => r.code === 0));
  const events = ids.flatMap(id => [
    { at: timing(w.dir, id, "start").at, delta: 1 },
    { at: timing(w.dir, id, "end").at, delta: -1 },
  ]).sort((a, b) => a.at - b.at || a.delta - b.delta);
  let active = 0, peak = 0;
  for (const e of events) { active += e.delta; peak = Math.max(peak, active); }
  assert.equal(peak, 4);
  assert.ok(results.some(r => r.output.includes("waiting for a heavy-gate slot")));
});

for (const [tool, args] of [["npm", ["--prefix", "desktop", "run", "build"]], ["pnpm", ["--filter", "app", "test"]], ["pnpm", ["run", "custom-gate"]]]) {
  test(`${tool} ${args.join(" ")} queues behind a held machine slot`, async t => {
    const w = workspace(t, 1);
    const fakeBin = join(w.dir, "fake-package");
    mkdirSync(fakeBin);
    writeFileSync(join(fakeBin, tool), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(join(w.dir, "package.start"))}, JSON.stringify({ at: Date.now() }));
`, { mode: 0o755 });
    const holder = gated(w, "package-holder", "hold");
    await waitFor(join(w.dir, "package-holder.start"));
    const child = spawn(join(ROOT, "bin", "heavy-gate-shim", tool), args, {
      env: { ...w.env, PATH: `${join(ROOT, "bin", "heavy-gate-shim")}:${fakeBin}:${w.env.PATH}` }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { output += chunk; });
    const done = new Promise(resolve => child.on("close", resolve));
    t.after(() => child.kill("SIGKILL"));
    await eventually(() => output.includes("waiting for a heavy-gate slot (1 in use)"), `${tool} to queue behind the held slot`);
    assert.equal(existsSync(join(w.dir, "package.start")), false, `${tool} does not start before the holder releases`);
    release(w.dir, "package-holder");
    assert.equal((await holder.done).code, 0);
    assert.equal(await done, 0);
    assert.ok(timing(w.dir, "package", "start").at >= timing(w.dir, "package-holder", "end").at);
  });
}

// #18930: an agent CLI spawns its long-lived MCP servers itself (stdio pipe pair, CLI as the direct
// parent); such a server runs through the real npx shim here and must NOT take a build slot.
test("an npx server spawned by an agent CLI never takes a slot", async t => {
  const w = workspace(t, 1);
  const fakeBin = join(w.dir, "fake-npx-mcp");
  mkdirSync(fakeBin);
  writeFileSync(join(fakeBin, "npx"), `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(new URL("../mcp-server.start", import.meta.url), JSON.stringify({ pid: process.pid, at: Date.now() }));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  // A fake Antigravity CLI: a node binary named agy that spawns npx directly, like an MCP spawn.
  const cliBin = join(w.dir, "fake-cli");
  mkdirSync(cliBin);
  symlinkSync(process.execPath, join(cliBin, "agy"));
  const cliScript = join(w.dir, "fake-agy.mjs");
  writeFileSync(cliScript, `import { spawn } from "node:child_process";
const child = spawn("npx", ["fake-mcp-server"], { stdio: ["pipe", "pipe", "pipe"] });
child.stdout.resume();
child.stderr.resume();
setInterval(() => {}, 1000);
`);
  const holder = gated(w, "mcp-holder", "hold");
  await waitFor(join(w.dir, "mcp-holder.start"));
  const env = { ...w.env, PATH: `${join(ROOT, "bin", "heavy-gate-shim")}:${fakeBin}:${w.env.PATH}` };
  const cli = spawn(join(cliBin, "agy"), [cliScript], { env, stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { try { process.kill(cli.pid, "SIGKILL"); } catch {} });
  // The single slot stays with the holder; the server still starts at once.
  await waitFor(join(w.dir, "mcp-server.start"));
  const serverPid = timing(w.dir, "mcp-server", "start").pid;
  t.after(() => { try { process.kill(serverPid, "SIGKILL"); } catch {} });
  process.kill(serverPid, "SIGKILL");
  process.kill(cli.pid, "SIGKILL");
  release(w.dir, "mcp-holder");
  assert.equal((await holder.done).code, 0);
});

// #18930: a slot whose holder's whole process tree has been idle past the timeout comes free,
// even though the holder process itself is still alive.
test("an idle holder's slot is reclaimed after the idle timeout", async t => {
  const w = workspace(t, 1);
  const env = { TRANTOR_HEAVY_GATE_IDLE_MS: "300" };
  gated(w, "idle-holder", "forever", { env });
  await waitFor(join(w.dir, "idle-holder.start"));
  const next = gated(w, "idle-next", 50, { env });
  await waitFor(join(w.dir, "idle-next.start"));
  assert.ok(!existsSync(join(w.dir, "idle-holder.release")), "the idle holder is never released");
  assert.ok(next.output().includes("waiting for a heavy-gate slot"), "the second command queued before the reclaim");
  assert.ok(timing(w.dir, "idle-next", "start").at > timing(w.dir, "idle-holder", "start").at);
  assert.equal((await next.done).code, 0);
});

// #18930: when a waiter reclaims an idled-out slot, the freed holder says so in its own output
// once its command ends — the overlap is visible where the holder's output is read.
test("a holder whose slot was reclaimed says so in its own output", async t => {
  const w = workspace(t, 1);
  const env = { TRANTOR_HEAVY_GATE_IDLE_MS: "300" };
  const holder = gated(w, "stolen", 1500, { env });
  await waitFor(join(w.dir, "stolen.start"));
  const next = gated(w, "thief", 50, { env });
  await waitFor(join(w.dir, "thief.start"));
  assert.equal((await next.done).code, 0);
  const result = await holder.done;
  assert.equal(result.code, 0);
  assert.ok(result.output.includes("slot was given away"), "the freed holder's own output says its slot was given away");
});

// #18930, the macOS table: feed ps text — claude.exe, agy, a version-named binary, node parents —
// and run the same checks the live gate runs. Columns: lstart pid ppid time stat comm.
const DARWIN_PS = `
Mon Dec 29 12:00:00 2026      1      0   0:10.00 Ss   launchd
Mon Dec 29 12:01:00 2026    101      1   0:05.00 S    zsh
Mon Dec 29 12:02:00 2026    201    101   1:23.45 S    claude.exe
Mon Dec 29 12:03:00 2026    301    101   0:00.10 S    node
Mon Dec 29 12:03:30 2026    302    101   0:00.10 S    node
Mon Dec 29 12:04:00 2026    401    101   0:00.00 S    agy
Mon Dec 29 12:05:00 2026    501    101   0:00.00 S    kimi-1.28.0
Mon Dec 29 12:06:00 2026    601    201   0:02.00 S    bash
Mon Dec 29 12:07:00 2026    701    401   0:00.01 S    npx
Mon Dec 29 12:07:10 2026    702    201   0:00.01 S    npx
Mon Dec 29 12:07:20 2026    703    501   0:00.01 S    npx
Mon Dec 29 12:07:30 2026    704    601   0:00.01 S    npx
Mon Dec 29 12:07:40 2026    705    301   0:00.01 S    npx
Mon Dec 29 12:07:50 2026    706    302   0:00.01 S    npx
`;

test("the macOS ps table parses and names each agent CLI", t => {
  const table = parseDarwinTable(DARWIN_PS);
  assert.equal(table.size, 14);
  assert.equal(table.get(201).comm, "claude.exe");
  assert.equal(table.get(401).comm, "agy");
  assert.equal(table.get(501).comm, "kimi-1.28.0");
  assert.equal(table.get(301).comm, "node");
  assert.equal(table.get(201).startTick, "Mon Dec 29 12:02:00 2026");
  assert.ok(table.get(201).cpuTicks > 0);
  assert.equal(cliNameOf("claude.exe"), "claude");
  assert.equal(cliNameOf("agy"), "agy");
  assert.equal(cliNameOf("opencode.exe"), "opencode");
  assert.equal(cliNameOf("kimi-1.28.0"), "kimi");
  assert.equal(cliNameOf("codex-0.44.0"), "codex");
  assert.equal(cliNameOf("node"), "runtime");
  assert.equal(cliNameOf("node22"), "runtime");
  assert.equal(cliNameOf("bash"), "");
  // A node parent is named by the package of the script it runs; the line is matched, not printed.
  assert.equal(agentCliFromCommandLine("node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"), "claude");
  assert.equal(agentCliFromCommandLine("node /home/alice/.local/lib/node_modules/@openai/codex/bin/codex"), "codex");
  assert.equal(agentCliFromCommandLine("node /usr/lib/node_modules/kimi-code/bin/kimi"), "kimi");
  assert.equal(agentCliFromCommandLine("node scripts/plain.js"), "");
});

test("the macOS table walks the parent chain like the live gate", t => {
  const table = parseDarwinTable(DARWIN_PS);
  const argsOf = pid => pid === 301
    ? "node /opt/homebrew/lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe"
    : pid === 302 ? "node scripts/plain.js" : "";
  const rowOf = pid => table.get(pid) ?? null;
  const verdict = startAt => chainVerdict({ rowOf, argsOf, startAt });
  assert.equal(verdict(701), "agent", "npx whose parent is agy itself");
  assert.equal(verdict(702), "agent", "npx whose parent is claude.exe");
  assert.equal(verdict(703), "agent", "npx under a version-named kimi binary");
  assert.equal(verdict(704), "shell", "a shell between the server and the CLI means a build");
  assert.equal(verdict(705), "agent", "node running the Claude Code package is Claude");
  assert.equal(verdict(706), "shell", "node with an unrelated script, zsh above it");
  assert.equal(verdict(999), "unknown", "a pid missing from the table is inconclusive");
});

test("a waiter's process-table cache snapshots at most once per 10 s", t => {
  let calls = 0, clock = 1000;
  const cached = tableCache(() => { calls += 1; return new Map([[calls, {}]]); }, 10_000, () => clock);
  const first = cached();
  assert.equal(cached(), first, "a second look inside the window reuses the snapshot");
  assert.equal(calls, 1);
  clock += 9_999;
  assert.equal(cached(), first, "the window is 10 s");
  assert.equal(calls, 1);
  clock += 2;
  assert.notEqual(cached(), first, "a look past the window takes a fresh snapshot");
  assert.equal(calls, 2);
});
