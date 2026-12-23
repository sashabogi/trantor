#!/usr/bin/env node
// #17851: a check runs on a clean copy of one commit, away from the live hub, and leaves nothing behind.
import { drillEnv } from "../drill-env.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { baseOf, seatCommit, workRoot } from "../../lib/seat-checks/checkout.mjs";
import { checkCommit } from "../../lib/seat-checks/run.mjs";
import { takeLock } from "../../lib/seat-checks/lock.mjs";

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
  const sha = f.commit("value", "good\n");
  const tag = `orphan-${process.pid}`;
  // The configuration travels by environment, so ps shows the tag for the check alone.
  const script = `import { checkCommit } from ${JSON.stringify(new URL("../../lib/seat-checks/run.mjs", import.meta.url).href)};
    await checkCommit(JSON.parse(process.env.JOB))`;
  const gate = `node -e 'setInterval(()=>{},1000)//${tag}'`;
  const JOB = JSON.stringify({ busDir: f.busDir, source: f.repo, seatDir: f.seat, sha, base: f.base, gate, limitMs: 60_000, tickMs: 100 });
  const runner = spawn(process.execPath, ["--input-type=module", "-e", script],
    { env: drillEnv({ TRANTOR_CHECKS_ROOT: tmpdir(), JOB }), stdio: "ignore" });
  for (let i = 0; i < 200 && !running(tag).length; i++) await sleep(100);
  assert.ok(running(tag).length, "the check runs");
  runner.kill("SIGKILL");
  for (let i = 0; i < 100 && running(tag).length; i++) await sleep(100);
  assert.deepEqual(running(tag), [], "the guard stopped it without any runner");
  assert.equal(readdirSync(workRoot(f.busDir)).length, 1, "its folder is still there");
  assert.equal((await f.check("grep -q good value")).outcome, "green");
  assert.ok(f.empty());
});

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

test("packages are linked when the lockfile matches, and a new lockfile is not the seat's failure", async () => {
  const f = fixture();
  f.commit(".gitignore", "node_modules\n");
  for (const dir of [f.repo, f.seat]) writeFileSync(join(dir, "package-lock.json"), "{}");
  f.git(f.seat, "add", "-A"); f.git(f.seat, "commit", "-qm", "lock");
  mkdirSync(join(f.repo, "node_modules", "dep"), { recursive: true });
  symlinkSync(join(f.repo, "node_modules"), join(f.seat, "node_modules"));
  assert.equal((await f.check("test -d node_modules/dep && test -z \"$(git status --porcelain)\"")).outcome, "green");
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
