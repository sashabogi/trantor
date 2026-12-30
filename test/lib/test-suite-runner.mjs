// test/run.mjs itself, run over a throwaway tree of made-up suites.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ended, eventually } from "./waits.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const waits = JSON.stringify(join(repo, "test/lib/waits.mjs"));

function tree(t, suites) {
  const dir = mkdtempSync(join(tmpdir(), "suite-runner-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const part of ["bin", "lib", "test/lib", "test/run.mjs", "test/drill-env.mjs", "test/isolate-bus.mjs"]) {
    cpSync(join(repo, part), join(dir, part), { recursive: true });
  }
  // The real suites stay out: this file among them would start itself again.
  for (const name of readdirSync(join(dir, "test/lib"))) if (name.startsWith("test-")) rmSync(join(dir, "test/lib", name));
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "lib/case-gate.mjs"), "export const caseGate = () => [];\n");
  writeFileSync(join(dir, "bin/slop-gate.mjs"), "");
  mkdirSync(join(dir, "test/fix"));
  for (const [name, body] of Object.entries(suites)) writeFileSync(join(dir, "test/fix", `test-${name}.mjs`), body);
  return dir;
}

function start(dir, args, extra = {}) {
  const env = { ...process.env, ...extra, TRANTOR_HEAVY_GATE_HELD: "1", RUN_SUITE_STOP_GRACE_MS: "1000" };
  const child = spawn(process.execPath, [join(dir, "test/run.mjs"), ...args], { cwd: dir, env });
  let out = "";
  child.stdout.on("data", d => (out += d));
  child.stderr.on("data", d => (out += d));
  const closed = new Promise(resolve => child.once("close", code => resolve({ code, out })));
  return { child, closed };
}
const runner = (dir, ...args) => start(dir, args).closed;

// Appends one line per run to <dir>/<name>.count, then runs `then` with n = the number of this run.
const counting = (name, then = "") => `import { appendFileSync, readFileSync } from "node:fs";
const path = new URL("../../${name}.count", import.meta.url);
appendFileSync(path, "x\\n");
const n = readFileSync(path, "utf8").split("\\n").length - 1;
${then}`;
const count = (dir, name) => readFileSync(join(dir, `${name}.count`), "utf8").split("\n").length - 1;
const forever = "setInterval(() => {}, 1000);";

test("unknown suites start first, then the longest; green times are kept", async t => {
  const dir = tree(t, { a: "", b: "", c: "" });
  const times = join(dir, ".agent-bus-out/suite-times.json");
  mkdirSync(join(dir, ".agent-bus-out"));
  writeFileSync(times, JSON.stringify({ "test/fix/test-a.mjs": 10, "test/fix/test-b.mjs": 90_000 }));
  const { code, out } = await runner(dir, "--only", "test/fix/", "--concurrency", "1");
  assert.equal(code, 0, out);
  assert.deepEqual([...out.matchAll(/… test\/fix\/test-(\w)\.mjs/g)].map(m => m[1]), ["c", "b", "a"]);
  const saved = JSON.parse(readFileSync(times, "utf8"));
  assert.ok(saved["test/fix/test-b.mjs"] < 90_000 && saved["test/fix/test-c.mjs"] > 0);
});

// #18936: the guard ran in the suite's empty home, found no private list there and was green.
test("the leak guard gets this machine's private list, and a run without one says so", async t => {
  const dir = tree(t, {});
  const word = "zanzibarproject", list = join(dir, "deny.txt");
  writeFileSync(list, `${word}\n`);
  writeFileSync(join(dir, "notes.txt"), `for ${word}\n`);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  spawnSync("git", ["add", "notes.txt"], { cwd: dir });
  const guard = file => start(dir, ["--only", "release/leak-guard"], { TRANTOR_LEAK_DENY: file }).closed;
  const [withList, without] = await Promise.all([guard(list), guard(join(dir, "missing.txt"))]);
  assert.equal(withList.code, 1, withList.out);
  assert.match(withList.out, /notes\.txt:1: \[private-deny\]/);
  assert.equal(without.code, 0, without.out);
  assert.match(without.out, /⚠ release\/leak-guard: leak-guard: NOT CHECKED for private names/);
});

test("a suite that passed on the second try is named on the last line", async t => {
  const dir = tree(t, { flaky: counting("flaky", "process.exit(n === 1 ? 1 : 0);"), steady: "" });
  const { code, out } = await runner(dir, "--only", "test/fix/");
  assert.equal(code, 0, out);
  assert.equal(out.trimEnd().split("\n").at(-1), "passed on the second try (1): test/fix/test-flaky.mjs");
});

test("a red suite gets its second try after all others and alone, and a real red stays red", async t => {
  const say = (name, body) => `import { appendFileSync as add } from "node:fs";
const log = new URL("../../order.log", import.meta.url);
add(log, "start ${name}\\n");
process.on("exit", () => add(log, "end ${name}\\n"));
${body}`;
  // Stays a moment after both ended, so that a second try that comes too early shows up.
  const slow = `import { readFileSync } from "node:fs";
import { eventually } from ${waits};
const times = text => readFileSync(new URL("../../order.log", import.meta.url), "utf8").split(text).length - 1;
await eventually(() => times("end one") && times("end two"), "both red suites to end");
const until = Date.now() + 1500;
await eventually(() => Date.now() > until || times("start one") > 1 || times("start two") > 1, "an early second try or its absence");`;
  const dir = tree(t, { one: say("one", "process.exit(1);"), two: say("two", counting("two", "process.exit(n === 1 ? 1 : 0);")), slow: say("slow", slow) });
  const { code, out } = await runner(dir, "--only", "test/fix/", "--concurrency", "3");
  assert.equal(code, 1, out);
  assert.match(out, /3 suites: 2 green, 1 red/);
  assert.match(out, /passed on the second try \(1\): test\/fix\/test-two\.mjs/);
  const order = readFileSync(join(dir, "order.log"), "utf8").trim().split("\n");
  const after = order.slice(order.indexOf("end slow") + 1);
  assert.equal(after.length, 4, order.join(", "));
  for (const i of [0, 2]) assert.equal(after[i + 1], after[i].replace("start", "end"), order.join(", "));
});

test("a late suite gets SIGTERM and can say what it waits for, and stays red", async t => {
  const dir = tree(t, {
    waits: `import { eventually } from ${waits};\nawait eventually(() => false, "a file that never comes");`,
    polite: `process.on("SIGTERM", () => { console.log("told to stop"); process.exit(0); });\n${forever}`,
    deaf: `process.on("SIGTERM", () => console.log("not listening"));\n${forever}`,
  });
  const { code, out } = await runner(dir, "--only", "test/fix/", "--timeout", "8000");
  assert.equal(code, 1, out);
  assert.match(out, /stopped while waiting for a file that never comes/);
  assert.match(out, /told to stop/);
  assert.match(out, /not listening/);
  assert.match(out, /3 suites: 0 green, 3 red/);
});

test("stopping the runner stops its suites", async t => {
  const dir = tree(t, { held: `import { writeFileSync } from "node:fs";
writeFileSync(new URL("../../held.pid", import.meta.url), String(process.pid));\n${forever}` });
  const { child, closed } = start(dir, ["--only", "test/fix/"]);
  t.after(() => child.kill("SIGKILL"));
  const pidFile = join(dir, "held.pid");
  const pid = await eventually(() => existsSync(pidFile) && Number(readFileSync(pidFile, "utf8")), "the suite to start");
  child.kill("SIGTERM");
  assert.equal(await ended(child), 143, (await closed).out);
  await eventually(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, "the suite to end");
});

test("--stress runs one suite several times and does not retry a red run", async t => {
  const dir = tree(t, { good: counting("good"), bad: counting("bad", "process.exit(n === 2 ? 1 : 0);") });
  const good = await runner(dir, "--stress", "test/fix/test-good.mjs", "--runs", "3", "--busy", "1");
  assert.equal(good.code, 0, good.out);
  assert.equal(count(dir, "good"), 3);
  assert.match(good.out, /3 green, 0 red, 3 of 3 runs/);
  const bad = await runner(dir, "--stress", "test-bad", "--runs", "3", "--busy", "1");
  assert.equal(bad.code, 1, bad.out);
  assert.equal(count(dir, "bad"), 3);
  assert.match(bad.out, /2 green, 1 red, 3 of 3 runs/);
});

test("--stress stops at its time limit and wants exactly one suite", async t => {
  const dir = tree(t, { hang: forever, other: "" });
  const late = await runner(dir, "--stress", "test-hang", "--busy", "1", "--stress-limit", "3000");
  assert.equal(late.code, 1, late.out);
  assert.match(late.out, /run 1 was cut by the time limit/);
  assert.match(late.out, /0 green, 0 red, 0 of 5 runs finished/);
  const two = await runner(dir, "--stress", "test/fix/");
  assert.equal(two.code, 1);
  assert.match(two.out, /needs one suite/);
});

test("red TAP output names failing top-level and indented subtest checks, not quoted not ok lines", async t => {
  const dir = tree(t, {});
  writeFileSync(join(dir, "tap-case.mjs"), `import test from "node:test";
import assert from "node:assert/strict";
test("green prints quoted not ok", () => { console.log("not ok 77 - printed by a green check"); });
test("outer check", async (t) => {
  await t.test("failing inner check", () => { assert.ok(false, "boom\\nnot ok 88 - quoted in error yaml"); });
});
`);
  const tapFile = JSON.stringify(join(dir, "tap-case.mjs"));
  writeFileSync(join(dir, "test/fix/test-tap.mjs"), `import { spawnSync } from "node:child_process";
const r = spawnSync(process.execPath, [${tapFile}], { encoding: "utf8" });
process.stdout.write(r.stdout);
process.exit(r.status || 1);
`);
  const { code, out } = await runner(dir, "--only", "test/fix/");
  assert.equal(code, 1, out);
  const flagged = out.split("\n").filter(l => l.startsWith("    | ")).map(l => l.slice(6));
  assert.ok(flagged.some(l => /^\s+not ok 1 - failing inner check$/.test(l)), out);
  assert.ok(flagged.some(l => /^not ok \d+ - outer check$/.test(l)), out);
  assert.ok(!flagged.some(l => l.includes("77 - printed by a green check") || l.includes("88 - quoted in error yaml")), out);
});

test("a desktop suite without its packages says so in one sentence", async t => {
  const dir = tree(t, {});
  const { code, out } = await runner(dir, "--only", "desktop-vitest");
  assert.equal(code, 1, out);
  assert.match(out, /desktop packages are not installed \(desktop\/node_modules\/vitest is missing\), run pnpm -C desktop install first\./);
  assert.doesNotMatch(out, /\n\s+at |retry/);
});
