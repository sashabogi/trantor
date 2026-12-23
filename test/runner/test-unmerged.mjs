#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createUnmergedReporter, unmergedCommits } from "../../lib/unmerged.mjs";
import { eventually } from "../lib/waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const outputDir = join(ROOT, ".agent-bus-out");
fs.mkdirSync(outputDir, { recursive: true });

function git(cwd, ...args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

function commit(cwd, path, text, subject) {
  fs.writeFileSync(join(cwd, path), text);
  git(cwd, "add", "--", path);
  git(cwd, "commit", "-m", subject);
  return git(cwd, "rev-parse", "HEAD");
}

test("git cherry removes patch-equivalent commits and labels WIP and docs-only work", async t => {
  const cwd = fs.mkdtempSync(join(outputDir, "unmerged-git-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  commit(cwd, "base.txt", "base\n", "base");
  git(cwd, "checkout", "-b", "seat/kimi-9");
  const finished = commit(cwd, "feature.txt", "finished\n", "feat: finished fix #17952");
  const wip = commit(cwd, "wip.txt", "wip\n", "WIP: unfinished fix #17952");
  const docs = commit(cwd, "README.md", "docs\n", "docs: explain the fix #17952");
  const picked = commit(cwd, "picked.txt", "same patch\n", "feat: cherry-picked fix");
  git(cwd, "checkout", "main");
  git(cwd, "cherry-pick", picked);
  git(cwd, "update-ref", "refs/remotes/origin/main", "main");

  const result = await unmergedCommits({ cwd, branch: "seat/kimi-9", main: "origin/main" });
  assert.equal(result.branch, "seat/kimi-9");
  assert.equal(result.main, "origin/main");
  assert.deepEqual(result.commits.map(c => c.sha), [finished, wip, docs]);
  assert.deepEqual(result.commits.map(c => [c.wip, c.docsOnly, c.finished]), [
    [false, false, true], [true, false, false], [false, true, true],
  ]);
  assert.deepEqual(result.commits[0].cards, [17952]);
  assert(result.commits.every(c => Number.isInteger(c.committedAt) && c.committedAt > 0));
});

test("a scan fetches the current main before trusting cherry", async t => {
  const cwd = fs.mkdtempSync(join(outputDir, "unmerged-fetch-work-"));
  const remote = fs.mkdtempSync(join(outputDir, "unmerged-fetch-remote-"));
  t.after(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }); });
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  const base = commit(cwd, "base.txt", "base\n", "base");
  git(cwd, "checkout", "-b", "seat/kimi-9");
  const finished = commit(cwd, "feature.txt", "finished\n", "feat: finished fix #17952");
  git(cwd, "checkout", "main");
  git(remote, "init", "--bare");
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "push", "origin", "main");
  git(cwd, "cherry-pick", finished);
  git(cwd, "push", "origin", "main");
  git(cwd, "update-ref", "refs/remotes/origin/main", base);

  let result;
  const reporter = createUnmergedReporter({ cwd, branch: "seat/kimi-9", post: async report => { result = report; } });
  t.after(() => reporter.stop());
  await reporter.turnEnded();
  assert.deepEqual(result.commits, [], "the scan sees the merge that only the remote knew about");
});

test("a failed main fetch collects and reports nothing new", async () => {
  let scans = 0, posts = 0;
  const reporter = createUnmergedReporter({
    fetchMain: async () => { throw new Error("origin unavailable"); },
    collect: async () => { scans++; return { branch: "seat/kimi-9", main: "origin/main", commits: [] }; },
    post: async () => { posts++; },
  });
  await reporter.turnEnded();
  assert.equal(scans, 0);
  assert.equal(posts, 0);
});

test("the seat reports on turn end and hourly, at most once for the same change", async t => {
  let scans = 0, fetches = 0;
  const reports = [];
  const snapshot = { branch: "seat/kimi-9", main: "origin/main", commits: [] };
  const reporter = createUnmergedReporter({
    idleMs: 20,
    fetchMain: async () => { fetches++; },
    collect: async () => { scans++; return structuredClone(snapshot); },
    post: async report => { reports.push(report); },
  });
  t.after(() => reporter.stop());
  reporter.start();
  await eventually(() => reports.length === 1, "the initial unmerged report");
  assert.equal(reports[0].seat, undefined);

  await reporter.turnEnded();
  assert.equal(reports.length, 1, "an unchanged branch is not reported again");
  snapshot.commits.push({ sha: "a".repeat(40), subject: "feat: done #17952" });
  await reporter.turnEnded();
  assert.equal(reports.length, 2, "a turn end reports the new commit set");
  const scansAfterTurn = scans;
  await eventually(() => scans > scansAfterTurn, "an idle hourly scan");
  assert.equal(reports.length, 2, "the idle scan does not duplicate an unchanged report");
  assert.equal(fetches, scans, "every scan fetches before it collects");
});

test("the production runner wires turn-end and idle reporting", () => {
  const source = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
  assert.match(source, /createUnmergedReporter/);
  assert.match(source, /unmerged\.turnEnded\(\)/);
  assert.match(source, /unmerged\.start\(\)/);
});
