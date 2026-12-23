#!/usr/bin/env node
// #17851: a check runs on a clean copy of one commit, away from the live hub, and leaves nothing behind.
import { drillEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseOf, RECORD, remove, seatCommit, workRoot } from "../../lib/seat-checks/checkout.mjs";
import { checkCommit } from "../../lib/seat-checks/run.mjs";
import { takeLock } from "../../lib/seat-checks/lock.mjs";
import * as processes from "../../lib/seat-checks/process.mjs";
import { ended, eventually } from "../lib/waits.mjs";

const { owner, procTable, runCommand, stopRecorded, strays } = processes;
Object.assign(process.env, { TRANTOR_CHECKS_ROOT: tmpdir() });
const sleep = ms => new Promise(done => setTimeout(done, ms));

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "chk-")));
  const repo = join(root, "repo"), seat = join(root, "seat"), busDir = join(root, "bus");
  mkdirSync(repo); mkdirSync(busDir);
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=d", "-c", "user.email=d@d", ...args],
    { cwd, encoding: "utf8" }).trim();
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "value"), "bad\n");
  git(repo, "add", "-A"); git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "-b", "seat/codex", seat);
  const commit = (name, text) => {
    writeFileSync(join(seat, name), text); git(seat, "add", "-A"); git(seat, "commit", "-qm", name);
    return git(seat, "rev-parse", "HEAD");
  };
  const base = git(repo, "rev-parse", "HEAD");
  const check = (gate, more = {}) => checkCommit({ busDir, source: repo, seatDir: seat, sha: git(seat, "rev-parse", "HEAD"), base, gate,
    askBase: true, limitMs: 30_000, tickMs: 100, ...more });
  const empty = () => readdirSync(workRoot(busDir)).length === 0 && !existsSync(join(busDir, "seat-checks", "lock"));
  return { root, repo, seat, busDir, git, commit, base, check, empty };
}
const running = text => spawnSync("ps", ["axww", "-o", "command="], { encoding: "utf8" }).stdout.split("\n").filter(l => l.includes(text));

test("G1: checks the commit, not the worktree, and names what was left out", async () => {
  const f = fixture();
  f.commit("value", "good\n");
  writeFileSync(join(f.seat, "value"), "dirty\n");
  writeFileSync(join(f.seat, "new.txt"), "x");
  const r = await f.check("grep -q good value && test ! -e new.txt && echo 1 passed");
  assert.equal(r.outcome, "green", r.output);
  assert.equal(r.counts, "1 passed");
  assert.deepEqual(r.uncommitted.sort(), ["new.txt", "value"]);
  assert.equal(readFileSync(join(f.seat, "value"), "utf8"), "dirty\n", "the seat's work is untouched");
  assert.ok(f.empty(), "copy and lock are gone");
});

test("a red run tells once whether the base was red too, and remembers it", async () => {
  const f = fixture();
  f.commit("other", "1");
  const count = join(f.root, "count");
  const gate = `echo x >> ${count}; grep -q good value`;
  const first = await f.check(gate);
  assert.equal(first.outcome, "red");
  assert.equal(first.baseRed, true);
  assert.equal((await f.check(gate)).baseRed, true);
  assert.equal(readFileSync(count, "utf8").length, 6, "two checks and one look at the base");
  const mine = await f.check("test ! -e other");
  assert.equal(mine.outcome, "red");
  assert.equal(mine.baseRed, false);
});

test("a base that cannot start the check leaves the fact out", async () => {
  const f = fixture();
  f.commit("run.sh", "echo ran; exit 1\n");
  const r = await f.check("test -e run.sh || exit 127; sh run.sh");
  assert.equal(r.outcome, "red");
  assert.equal(r.baseRed, false);
});

test("G7 and G11: own HOME, TMPDIR and bus, no keys, no live hub, nowhere to push", async () => {
  const f = fixture();
  const before = f.git(f.repo, "for-each-ref");
  process.env.OPENAI_API_KEY = "secret-of-the-seat"; process.env.RELAY_SESSION = "codex:p";
  try {
    const r = await f.check("env; git remote; git commit -q --allow-empty -m x && git branch -f seat/codex; "
      + "git push origin HEAD:main; exit 1", { askBase: false });
    const env = Object.fromEntries([...r.output.matchAll(/^(\w+)=(.*)$/gm)].map(m => [m[1], m[2]]));
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.RELAY_SESSION, undefined);
    assert.equal(env.RELAY_URL, "http://127.0.0.1:9");
    for (const key of ["HOME", "TMPDIR", "AGENT_BUS_DIR"]) assert.match(env[key], /tchk-/);
    assert.match(r.output, /'origin' does not appear to be a git repository/);
    assert.equal(f.git(f.repo, "for-each-ref"), before, "no branch of the project moved");
  } finally { delete process.env.OPENAI_API_KEY; delete process.env.RELAY_SESSION; }
});

test("G8: the time limit stops the whole tree, also a child in its own process group", async () => {
  const f = fixture();
  const tag = `stray-${process.pid}`;
  const stray = `require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)//${tag}"],`
    + `{detached:true,stdio:"ignore"}).unref()`;
  writeFileSync(join(f.seat, "s.js"), stray + ";setInterval(()=>{},1000)");
  f.git(f.seat, "add", "-A"); f.git(f.seat, "commit", "-qm", "s");
  let seen = 0;
  const watch = setInterval(() => { seen = Math.max(seen, running(tag).length); }, 200);
  const r = await f.check("node s.js", { limitMs: 3000 });
  clearInterval(watch);
  assert.equal(r.outcome, "unclear");
  assert.match(r.reason, /did not finish in 3 seconds/);
  assert.ok(seen > 0, "the stray did run");
  assert.deepEqual(running(tag), []);
  assert.ok(f.empty());
});

test("G8: what a finished check leaves running is stopped too, and a stop request ends a run", async () => {
  const f = fixture();
  const tag = `left-${process.pid}`;
  const r = await f.check(`node -e 'setInterval(()=>{},1000)//${tag}' >/dev/null 2>&1 & sleep 1; exit 0`);
  assert.equal(r.outcome, "green");
  assert.deepEqual(running(tag), []);
  const stopped = await f.check(`node -e 'setInterval(()=>{},1000)//${tag}'`, { stopReason: async () => "a message arrived" });
  assert.equal(stopped.outcome, "stopped");
  assert.deepEqual(running(tag), []);
  assert.ok(f.empty());
});

test("G8: a killed runner leaves no check without a time limit, and the next check sweeps its folder", async () => {
  const f = fixture();
  f.commit("value", "good\n");
  const tag = `orphan-${process.pid}`;
  // The configuration travels by environment, so ps shows the tag for the check alone.
  const script = `import { checkCommit } from ${JSON.stringify(new URL("../../lib/seat-checks/run.mjs", import.meta.url).href)};
    await checkCommit(JSON.parse(process.env.JOB))`;
  const own = `own-${process.pid}`;
  f.commit("o.js", `require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)//${own}"],`
    + `{detached:true,stdio:"ignore"}).unref();setInterval(()=>{},1000)`);
  const gate = `node o.js ${tag}`;
  const sha = f.git(f.seat, "rev-parse", "HEAD");
  const JOB = JSON.stringify({ busDir: f.busDir, source: f.repo, seatDir: f.seat, sha, base: f.base, gate, limitMs: 60_000, tickMs: 100 });
  const runner = spawn(process.execPath, ["--input-type=module", "-e", script],
    { env: drillEnv({ TRANTOR_CHECKS_ROOT: tmpdir(), JOB }), stdio: "ignore" });
  for (let i = 0; i < 200 && !running(tag).length; i++) await sleep(100);
  assert.ok(running(tag).length, "the check runs");
  for (let i = 0; i < 100 && !running(own).length; i++) await sleep(100);
  await sleep(1000);
  runner.kill("SIGKILL");
  for (let i = 0; i < 100 && running(tag).length; i++) await sleep(100);
  assert.deepEqual(running(tag), [], "the guard stopped it without any runner");
  assert.equal(readdirSync(workRoot(f.busDir)).length, 1, "its folder is still there");
  assert.equal(running(own).length, 1, "a child in its own group is out of the guard's reach");
  assert.equal((await f.check("grep -q good value")).outcome, "green");
  assert.deepEqual(running(own), [], "the record of the killed runner is enough to stop it");
  assert.ok(f.empty());
});

test("stops nothing it cannot prove: a viewer is not even named, a likely stray is named and left alone", async () => {
  const f = fixture();
  const marker = "tchk-" + process.pid, idle = "setInterval(()=>{},1000)";
  const env = { ...drillEnv(), TRANTOR_CHECK_ID: marker };
  const viewer = spawn(process.execPath, ["-e", idle, "log=/tmp/" + marker + "/TRANTOR_CHECK_ID=" + marker],
    { env: drillEnv(), stdio: "ignore" });
  const stray = spawn(process.execPath, ["-e", idle], { env, stdio: "ignore" });
  const alive = kid => kid.exitCode === null && kid.signalCode === null;
  try {
    await sleep(300);
    const r = await runCommand({ command: "exit 0", cwd: f.root, env: { PATH: process.env.PATH }, marker, outFile: join(f.root, "out"),
      limitMs: 10_000, tickMs: 100 });
    assert.deepEqual(r.left.map(p => p.pid), [stray.pid]);
    assert.ok(alive(viewer) && alive(stray));
    assert.deepEqual((await strays(marker)).map(p => p.pid), [stray.pid]);
    // A record with the right number and another start time is somebody else's process by now.
    writeFileSync(join(f.root, RECORD), JSON.stringify({ known: [[stray.pid, "another time"]] }));
    await stopRecorded(join(f.root, RECORD));
    assert.ok(alive(stray));
  } finally { viewer.kill("SIGKILL"); stray.kill("SIGKILL"); }
});

test("#17871: names only what is still alive once the check is over", async () => {
  const f = fixture();
  const go = join(f.root, "go"), folder = join(workRoot(f.busDir), "tchk-gone");
  mkdirSync(folder);
  writeFileSync(join(folder, "owner.json"), JSON.stringify({ pid: 999999999 }));
  const env = { ...drillEnv(), TRANTOR_CHECK_ID: "tchk-gone" };
  const start = code => spawn(process.execPath, ["-e", code], { env, stdio: "ignore" });
  const stays = start("setInterval(()=>{},1000)");
  const ends = start(`setInterval(()=>{if(require("fs").existsSync(${JSON.stringify(go)}))process.exit()},50)`);
  try {
    await eventually(async () => (await strays("tchk-gone")).length === 2, "both processes in the process table");
    const r = await f.check(`touch ${go}; while kill -0 ${ends.pid} 2>/dev/null; do sleep 0.1; done`);
    assert.equal(r.outcome, "green");
    assert.deepEqual(r.left.map(p => p.pid), [stays.pid]);
    const left = r.left;
    assert.deepEqual(await processes.stillAlive(left, { graceMs: 0, table: async () => [] }), left, "an unread table proves nothing");
    assert.deepEqual(await processes.stillAlive([{ ...left[0], start: "another time" }], { graceMs: 0 }), [], "the id was given away");
    const waiting = processes.stillAlive(left, { graceMs: 60_000 });
    stays.kill("SIGKILL");
    await ended(stays);
    assert.deepEqual(await waiting, [], "one that is only slow to end is not named");
  } finally { stays.kill("SIGKILL"); ends.kill("SIGKILL"); }
});

test("Linux: reads the process table from /proc, with names that hold brackets", () => {
  const root = mkdtempSync(join(tmpdir(), "proc-"));
  const put = (pid, text) => { mkdirSync(join(root, String(pid))); writeFileSync(join(root, String(pid), "stat"), text); };
  const rest = n => Array.from({ length: 15 }, () => 0).join(" ") + " " + n + " 0 0";
  put(12, "12 (a) b (c)) S 1 12 12 " + rest(777));
  put(13, "13 (gone) Z 12 12 12 " + rest(778));
  mkdirSync(join(root, "self"));
  assert.deepEqual(procTable(root), [{ pid: 12, ppid: 1, pgid: 12, start: "777" }]);
});

for (const guardShell of ["/bin/sh", "/bin/dash"].filter(p => existsSync(p))) {
  test("G8: the guard stops the check of a killed runner, with " + guardShell, async () => {
    const f = fixture();
    const tag = "guard-" + process.pid;
    const script = `import { runCommand } from ${JSON.stringify(new URL("../../lib/seat-checks/process.mjs", import.meta.url).href)};
      await runCommand(JSON.parse(process.env.JOB))`;
    const JOB = JSON.stringify({ command: `node -e 'setInterval(()=>{},1000)//${tag}'`, cwd: f.root, env: { PATH: process.env.PATH },
      marker: tag, outFile: join(f.root, "out"), limitMs: 60_000, tickMs: 100, guardShell });
    const runner = spawn(process.execPath, ["--input-type=module", "-e", script], { env: drillEnv({ JOB }), stdio: "ignore" });
    for (let i = 0; i < 200 && !running(tag).length; i++) await sleep(100);
    assert.ok(running(tag).length);
    await sleep(500);
    runner.kill("SIGKILL");
    for (let i = 0; i < 80 && running(tag).length; i++) await sleep(100);
    const left = running(tag);
    spawnSync("pkill", ["-9", "-f", tag]);
    assert.deepEqual(left, []);
  });
}

test("G8: one at a time, and a waiting check can be called off", async () => {
  const f = fixture();
  const path = join(f.busDir, "l");
  const first = await takeLock(path, { tickMs: 50 });
  assert.deepEqual(await takeLock(path, { tickMs: 50, stopReason: async () => "moved" }), { stopped: "moved" });
  assert.deepEqual(await takeLock(path, { tickMs: 50, waitMs: 1 }), { busy: true });
  const next = takeLock(path, { tickMs: 50 });
  first.release();
  (await next).release();
  writeFileSync(path, "999999999 gone");
  const both = await Promise.all([1, 2].map(async () => {
    const lock = await takeLock(path, { tickMs: 20 });
    const alone = readFileSync(path, "utf8"); await sleep(60);
    const same = readFileSync(path, "utf8") === alone; lock.release(); return same;
  }));
  assert.deepEqual(both, [true, true]);
});

test("a machine that slept: a living holder keeps the lock and its folder, however old they are", async () => {
  const f = fixture();
  const holder = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
  const start = execFileSync("ps", ["-o", "lstart=", "-p", String(holder.pid)],
    { encoding: "utf8", env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
  // On Linux the start time is read another way; without one, being alive is enough.
  const who = process.platform === "linux" ? { pid: holder.pid } : { pid: holder.pid, start: start.trim() };
  const lock = join(f.busDir, "seat-checks", "lock"), folder = join(workRoot(f.busDir), "tchk-other");
  mkdirSync(join(f.busDir, "seat-checks"), { recursive: true }); mkdirSync(folder);
  const old = new Date(Date.now() - 3 * 3600_000);
  const put = (path, value) => { writeFileSync(path, JSON.stringify(value)); utimesSync(path, old, old); };
  put(lock, { ...who, id: "x" }); put(join(folder, "owner.json"), who); utimesSync(folder, old, old);
  try {
    assert.deepEqual(await takeLock(lock, { tickMs: 20, waitMs: 300 }), { busy: true });
    rmSync(lock);
    assert.equal((await f.check("true")).outcome, "green");
    assert.ok(existsSync(folder), "a folder with a living owner stays, even under a free lock");
    put(lock, { ...who, start: "another time", id: "x" });
    put(join(folder, "owner.json"), { ...who, start: "another time" });
    assert.equal((await f.check("true")).outcome, "green", "the id belongs to another process by now");
    assert.equal(existsSync(folder), false);
  } finally { holder.kill("SIGKILL"); }
  assert.ok(owner().start, "this system tells when a process started");
});

test("removing a big copy does not hold up the runner", async () => {
  const f = fixture();
  let worst = 0, last = Date.now();
  const beat = setInterval(() => { worst = Math.max(worst, Date.now() - last); last = Date.now(); }, 10);
  await remove(join(f.root, "none"));
  const big = join(f.root, "big");
  for (let i = 0; i < 40; i++) {
    mkdirSync(join(big, String(i)), { recursive: true });
    for (let j = 0; j < 100; j++) writeFileSync(join(big, String(i), String(j)), "");
  }
  await sleep(20); worst = 0;
  const started = Date.now();
  await remove(big);
  clearInterval(beat);
  assert.equal(existsSync(big), false);
  assert.ok(worst < Math.max(100, (Date.now() - started) / 2), `blocked for ${worst} ms`);
});

test("packages are linked when the lockfile matches, and a new lockfile is not the seat's failure", async () => {
  const f = fixture();
  f.commit(".gitignore", "node_modules\n");
  for (const dir of [f.repo, f.seat]) writeFileSync(join(dir, "package-lock.json"), "{}");
  f.git(f.seat, "add", "-A"); f.git(f.seat, "commit", "-qm", "lock");
  mkdirSync(join(f.repo, "node_modules", "dep"), { recursive: true });
  symlinkSync(join(f.repo, "node_modules"), join(f.seat, "node_modules"));
  assert.equal((await f.check("test -d node_modules/dep && test -z \"$(git status --porcelain)\"")).outcome, "green");
  writeFileSync(join(f.repo, "node_modules", "dep", "index.js"), "ORIGINAL");
  symlinkSync(join(f.repo, "node_modules", "dep"), join(f.repo, "node_modules", "absolute"));
  symlinkSync("dep", join(f.repo, "node_modules", "near"));
  const write = await f.check("for d in dep absolute near; do echo CHANGED > node_modules/$d/index.js; echo x > node_modules/$d/new; done; "
    + "cat node_modules/dep/index.js; exit 1", { askBase: false });
  assert.match(write.output, /CHANGED/);
  const shared = readFileSync(join(f.repo, "node_modules", "dep", "index.js"), "utf8");
  assert.equal(shared, "ORIGINAL", "a check cannot write into shared packages");
  assert.deepEqual(readdirSync(join(f.repo, "node_modules", "dep")), ["index.js"]);
  symlinkSync(f.busDir, join(f.repo, "node_modules", "outside"));
  assert.match((await f.check("true")).reason, /lead outside the project/);
  rmSync(join(f.repo, "node_modules", "outside"));
  await f.check("rm -rf node_modules/* && rm -rf node_modules");
  assert.ok(existsSync(join(f.repo, "node_modules", "dep")), "cleaning up in the copy leaves the shared packages alone");
  writeFileSync(join(f.repo, "package-lock.json"), "old");
  f.commit("package-lock.json", "{\"new\":1}");
  writeFileSync(join(f.seat, "package-lock.json"), "other");
  const r = await f.check("true");
  assert.equal(r.outcome, "unclear");
  assert.match(r.reason, /packages for this commit are not installed/);
});

test("the seat's commit is its own branch, and the base falls back to the main line", () => {
  const f = fixture();
  const sha = f.commit("a", "1");
  assert.equal(seatCommit(f.seat, "codex"), sha);
  assert.equal(seatCommit(f.repo, "codex"), "");
  assert.equal(baseOf(f.seat, f.base.slice(0, 9), sha), f.base);
  assert.equal(baseOf(f.seat, "", sha), f.base);
});
