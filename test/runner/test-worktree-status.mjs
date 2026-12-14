#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createWorktreeStatusReporter, WORKTREE_SCAN_MS, worktreeSnapshot } from "../../lib/worktree-status.mjs";

const execFileAsync = promisify(execFile);

const outputDir = new URL("../../.agent-bus-out/", import.meta.url).pathname;
fs.mkdirSync(outputDir, { recursive: true });

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

async function waitFor(condition, message) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail(message);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

async function gitAsync(cwd, args) {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout;
}

test("background snapshots never refresh the index beside an agent commit (#16072)", async t => {
  const cwd = fs.mkdtempSync(join(outputDir, "worktree-status-readonly-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  const path = join(cwd, "tracked.txt");
  fs.writeFileSync(path, "unchanged contents\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-m", "initial");
  const index = join(cwd, ".git", "index");
  const before = fs.readFileSync(index);
  // A stat-only change makes ordinary git status refresh (and lock) the index.
  fs.utimesSync(path, new Date(0), new Date(0));
  const status = await worktreeSnapshot({ cwd, seat: "codex", project: "fixture", machine: "fixture-host", sequence: 1 });
  assert.equal(status.fileCount, 0);
  assert.deepEqual(fs.readFileSync(index), before, "a background snapshot must leave the index untouched");
});

test("an edit burst produces one debounced worktree report", async t => {
  assert.equal(WORKTREE_SCAN_MS, 3000);
  const cwd = fs.mkdtempSync(join(outputDir, "worktree-status-"));
  const reports = [];
  let numstatRuns = 0;
  const reporter = createWorktreeStatusReporter({
    cwd, seat: "kimi-9", project: "trantor", machine: "remotehost",
    scanMs: 20, debounceMs: 150,
    collect: options => worktreeSnapshot({ ...options, runGit: async (dir, args) => {
      if (args[0] === "diff" && args.includes("--numstat")) numstatRuns++;
      return gitAsync(dir, args);
    } }),
    post: async status => { reports.push(status); },
  });
  t.after(() => {
    reporter.stop();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  git(cwd, "init", "-b", "seat/kimi-9");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  fs.writeFileSync(join(cwd, "alpha.txt"), "one\n");
  git(cwd, "add", "alpha.txt");
  git(cwd, "commit", "-m", "initial");
  const head = git(cwd, "rev-parse", "HEAD");

  reporter.start();
  await waitFor(() => reports.length === 1, "initial clean snapshot was not reported");
  assert.equal(reports[0].fileCount, 0);
  assert.equal(reports[0].branch, "seat/kimi-9");
  assert.equal(reports[0].ahead, null);
  assert.equal(numstatRuns, 1);
  await new Promise(resolve => setTimeout(resolve, 120));
  assert.equal(numstatRuns, 1, "unchanged porcelain scans must not run numstat");

  fs.writeFileSync(join(cwd, "alpha.txt"), "one\ntwo\n");
  await new Promise(resolve => setTimeout(resolve, 50));
  fs.writeFileSync(join(cwd, "beta.txt"), "new\nfile\n");
  await waitFor(() => reports.length === 2, "edit burst was not reported");
  const numstatAfterEdit = numstatRuns;
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(reports.length, 2, "the edit burst must not produce duplicate reports");
  assert.equal(numstatRuns, numstatAfterEdit, "unchanged scans after an edit must not run numstat");

  const status = reports[1];
  assert.equal(status.head, head);
  assert.equal(status.fileCount, 2);
  assert.deepEqual(status.files, [
    { path: "alpha.txt", status: " M", added: 1, removed: 0 },
    { path: "beta.txt", status: "??", added: 2, removed: 0 },
  ]);
  assert.ok(status.observedAt > 0);
  assert.ok(status.sequence > reports[0].sequence);

  await reporter.heartbeat();
  assert.equal(reports.length, 3, "a heartbeat sends the current snapshot even without a new edit");
  assert.deepEqual(reports[2].files, status.files);
  assert.ok(reports[2].sequence > status.sequence);
  assert.equal(numstatRuns, numstatAfterEdit, "an unchanged heartbeat reuses diffstats");
});
