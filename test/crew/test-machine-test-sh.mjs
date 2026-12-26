// #18303: the remote scripts of lib/machine-test/run.mjs and the abort behaviour of the io in
// lib/machine-test/real.mjs, run for real: the scripts in /bin/sh against a real git repository
// with a real worktree under a HOME of its own (with a space), the io against a slow fake
// ssh/cli. Cases: no commit · one · two · uncommitted · second after a first · aborts.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupScript, commitProbe, locateScript, mergeBaseScript, seatWorktree } from "../../lib/machine-test/run.mjs";

let checks = 0;
const ok = label => console.log(`ok ${++checks} - ${label}`);

const scratch = mkdtempSync(join(tmpdir(), "machine-test-sh "));
const home = join(scratch, "home with space"); // the space is the point
// macOS hands out the temp folder through a link (/var → /private/var); compare real paths.
const real = path => realpathSync(path);
const env = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
const sh = script => {
  const r = spawnSync("/bin/sh", ["-c", script], { env, encoding: "utf8" });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, `sh -c failed: ${script}\n${r.stderr}`);
  return r.stdout;
};
const git = (args, cwd) => {
  const r = spawnSync("git", args, { env, cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};

try {
  // A real checkout the way lib/project.mjs derives it: $HOME/development/<project> with its marker.
  const devRoot = join(home, "development");
  const repo = join(devRoot, "trantor");
  mkdirSync(repo, { recursive: true });
  git(["init", "-q"], repo);
  git(["config", "user.email", "machine-test@example.invalid"], repo);
  git(["config", "user.name", "Machine Test"], repo);
  writeFileSync(join(repo, "file.txt"), "base\n");
  git(["add", "."], repo);
  git(["commit", "-qm", "base"], repo);
  mkdirSync(join(repo, ".trantor"), { recursive: true });
  writeFileSync(join(repo, ".trantor", "project.json"), JSON.stringify({ id: "trantor" }));
  const base = git(["rev-parse", "HEAD"], repo);

  // Case 1+2: first test — no commit yet, then one commit.
  const branch1 = "seat/codex-7";
  const wt1 = join(devRoot, "seat one"); // a worktree path with a space, like an odd HOME would give
  git(["worktree", "add", "-q", wt1, "-b", branch1], repo);
  const start1 = sh(mergeBaseScript(wt1, branch1)).trim();
  assert.equal(start1, base, "the merge base with the checkout's HEAD is the start commit");

  assert.equal(real(seatWorktree(sh(locateScript("trantor")), branch1)), real(wt1));
  ok("locate finds the seat worktree by branch, space in path and all");

  const probeNone = sh(commitProbe(wt1, branch1, start1)).split("\n").map(line => line.trim());
  assert.equal(probeNone[0], "0", "no commit beyond the start");
  ok("no commit yet: count 0, no commit accepted");

  mkdirSync(join(wt1, ".agent-bus-out"), { recursive: true });
  writeFileSync(join(wt1, ".agent-bus-out", "machine-test.md"), "ran\n");
  git(["add", "."], wt1);
  git(["commit", "-qm", "machine test commit"], wt1);
  const tip1 = git(["rev-parse", "HEAD"], wt1);

  const probeOne = sh(commitProbe(wt1, branch1, start1)).split("\n").map(line => line.trim());
  assert.equal(probeOne[0], "1");
  assert.equal(probeOne[1], tip1, "the tip is the test commit, not the start");
  ok("one commit: count 1 and the tip is the test commit");

  const out1 = sh(cleanupScript(wt1, branch1, start1));
  assert.match(out1, /TRANTOR_CLEANED/);
  assert.ok(!existsSync(wt1), "worktree removed");
  const branchStillThere = spawnSync("git", ["rev-parse", "--verify", "--quiet", branch1], { env, cwd: repo, encoding: "utf8" });
  assert.notEqual(branchStillThere.status, 0, "branch gone");
  ok("cleanup removes worktree and branch when only the test commit is on them");

  // Case 3+5: a second test after the first — fresh seat, two commits this time.
  const branch2 = "seat/kimi-3";
  const wt2 = join(devRoot, "seat two");
  git(["worktree", "add", "-q", wt2, "-b", branch2], repo);
  const start2 = sh(mergeBaseScript(wt2, branch2)).trim();
  assert.equal(start2, base, "a fresh seat starts from the same base");

  assert.equal(real(seatWorktree(sh(locateScript("trantor")), branch2)), real(wt2));
  ok("a second test after a first locates its own fresh worktree");

  writeFileSync(join(wt2, "one.txt"), "1\n");
  git(["add", "."], wt2);
  git(["commit", "-qm", "first of two"], wt2);
  writeFileSync(join(wt2, "two.txt"), "2\n");
  git(["add", "."], wt2);
  git(["commit", "-qm", "second of two"], wt2);

  const probeTwo = sh(commitProbe(wt2, branch2, start2)).split("\n").map(line => line.trim());
  assert.equal(probeTwo[0], "2");
  const out2 = sh(cleanupScript(wt2, branch2, start2));
  assert.match(out2, /TRANTOR_KEPT count=2/);
  assert.ok(existsSync(wt2), "worktree kept");
  git(["worktree", "remove", wt2], repo);
  git(["branch", "-D", branch2], repo);
  ok("two commits: branch and worktree are kept and named");

  // Case 4: one commit plus uncommitted changes — kept, and the dirt is named.
  const branch3 = "seat/claude-9";
  const wt3 = join(devRoot, "seat three");
  git(["worktree", "add", "-q", wt3, "-b", branch3], repo);
  const start3 = sh(mergeBaseScript(wt3, branch3)).trim();
  writeFileSync(join(wt3, "done.txt"), "x\n");
  git(["add", "."], wt3);
  git(["commit", "-qm", "the one commit"], wt3);
  writeFileSync(join(wt3, "dirty.txt"), "uncommitted\n");

  const probeDirty = sh(commitProbe(wt3, branch3, start3)).split("\n").map(line => line.trim());
  assert.equal(probeDirty[0], "1");
  const out3 = sh(cleanupScript(wt3, branch3, start3));
  assert.match(out3, /TRANTOR_KEPT count=1 dirty=[1-9]/);
  assert.ok(existsSync(wt3), "worktree kept while dirty");
  git(["worktree", "remove", "--force", wt3], repo);
  git(["branch", "-D", branch3], repo);
  ok("uncommitted changes: branch and worktree are kept and the dirt is named");

  // Case 6: a cancel ends a slow stand-in promptly and leaves no orphan behind; a stop started
  // after the cancel is still attempted, bounded. This is the io layer the run logic stands on.
  const { createMachineTestIo } = await import("../../lib/machine-test/real.mjs");
  const fakebin = join(scratch, "bin dir"); // even the fake binary lives under a path with a space
  mkdirSync(fakebin, { recursive: true });
  writeFileSync(join(fakebin, "ssh"), "#!/bin/sh\nsleep 4711\n");
  chmodSync(join(fakebin, "ssh"), 0o755);
  const ioEnv = { ...env, PATH: `${fakebin}:${env.PATH}` };
  const noOrphan = () => (spawnSync("pgrep", ["-f", "sleep 4711"], { encoding: "utf8" }).stdout.trim() === "");
  {
    const controller = new AbortController();
    const io = createMachineTestIo({ signal: controller.signal, env: ioEnv });
    const t0 = Date.now();
    setTimeout(() => controller.abort(), 150);
    await assert.rejects(io.ssh("agents@machine.example", "sleep 55"), /interrupted/);
    assert.ok(Date.now() - t0 < 5_000, `abort mid-ssh landed in ${Date.now() - t0}ms`);
    assert.ok(noOrphan(), "the whole process group is gone, grandchildren included");
    ok("abort mid-ssh: prompt rejection, no orphan");
  }
  {
    // The stop runs the local cli; this stand-in hangs, so only the abort budget can end it.
    const fakeCli = join(fakebin, "fake-cli.mjs");
    writeFileSync(fakeCli, "await new Promise(() => {});\n");
    const controller = new AbortController();
    controller.abort(); // the cancel arrived before the stop began
    const io = createMachineTestIo({ signal: controller.signal, env: ioEnv, cli: fakeCli });
    const t0 = Date.now();
    const r = await io.down("trantor", "codex-7", { timeoutMs: 2_000 });
    assert.ok(Date.now() - t0 < 5_000, `post-abort stop bounded: ${Date.now() - t0}ms`);
    assert.equal(r.ok, false);
    assert.ok(noOrphan(), "the attempted stop left nothing behind");
    ok("stop after abort: still attempted, bounded, no orphan");
  }
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`1..${checks}`);
