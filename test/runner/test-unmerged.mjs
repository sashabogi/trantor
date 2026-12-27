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

test("a fleet scan reports local and origin-only seat branches, including empty lists", async t => {
  const { scanSeatBranches } = await import("../../lib/unmerged.mjs");
  const cwd = fs.mkdtempSync(join(outputDir, "unmerged-fleet-work-"));
  const remote = fs.mkdtempSync(join(outputDir, "unmerged-fleet-remote-"));
  t.after(() => { fs.rmSync(cwd, { recursive: true, force: true }); fs.rmSync(remote, { recursive: true, force: true }); });
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  const base = commit(cwd, "base.txt", "base\n", "base");
  git(cwd, "checkout", "-b", "seat/kimi-9");
  commit(cwd, "kimi.txt", "waiting\n", "feat: waiting #17952");
  git(cwd, "checkout", "main");
  git(cwd, "checkout", "-b", "seat/codex-19");
  const merged = commit(cwd, "codex.txt", "merged\n", "feat: merged #17952");
  git(cwd, "checkout", "main");
  git(cwd, "cherry-pick", merged);
  git(remote, "init", "--bare");
  git(cwd, "remote", "add", "origin", remote);
  git(cwd, "push", "origin", "main", "seat/codex-19");
  git(cwd, "branch", "-D", "seat/codex-19");
  git(cwd, "update-ref", "refs/remotes/origin/main", base);

  const reports = [];
  const scanned = await scanSeatBranches({ cwd, project: "trantor", post: async report => { reports.push(report); } });
  assert.deepEqual(scanned.map(report => report.seat), ["codex-19", "kimi-9"]);
  assert.deepEqual(reports, scanned);
  assert.deepEqual(scanned[0].commits, []);
  assert.equal(scanned[0].branch, "origin/seat/codex-19");
  assert.equal(scanned[1].commits.length, 1);
  assert.equal(scanned[1].branch, "seat/kimi-9");
  assert(scanned.every(report => report.session === `${report.seat}:trantor`));
});

test("a fleet scan leaves out branches from another history, and one refused seat doesn't end it", async t => {
  const { scanSeatBranches } = await import("../../lib/unmerged.mjs");
  const cwd = fs.mkdtempSync(join(outputDir, "unmerged-fleet-old-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  const base = commit(cwd, "base.txt", "base\n", "base");
  git(cwd, "update-ref", "refs/remotes/origin/main", base);
  for (const seat of ["codex-1", "codex-2"]) {
    git(cwd, "checkout", "-b", `seat/${seat}`, "main");
    commit(cwd, `${seat}.txt`, "work\n", "feat: work #17952");
  }
  git(cwd, "checkout", "--orphan", "seat/ancient");
  commit(cwd, "old.txt", "old\n", "feat: before the fresh start #1");
  const reports = [];
  const scanned = await scanSeatBranches({ cwd, project: "trantor", fetch: async () => {}, post: async report => {
    if (report.seat === "codex-1") throw new Error("register the seat before reporting");
    reports.push(report.seat);
  } });
  assert.deepEqual(scanned.map(r => [r.seat, r.commits.length]), [["ancient", 0], ["codex-1", 1], ["codex-2", 1]]);
  assert.deepEqual(reports, ["ancient", "codex-2"]);
  assert.match(scanned[1].refused, /register the seat/);
});

test("the CLI and successful maintenance paths run fleet scans, and orchestrator startup is bounded", () => {
  const cli = fs.readFileSync(join(ROOT, "bin/cli.mjs"), "utf8");
  const harvest = fs.readFileSync(join(ROOT, "bin/harvest.mjs"), "utf8");
  const sync = fs.readFileSync(join(ROOT, "bin/sync.mjs"), "utf8");
  const runner = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
  assert.match(cli, /unmerged:\s*"trantor unmerged \[--project P\] \[--json\]"/);
  assert.match(cli, /case "unmerged":\s*run\("bin\/unmerged.mjs"\)/);
  assert.match(harvest, /await runUnmerged\(/);
  assert.match(sync, /await runUnmerged\(/);
  assert.match(runner, /ROLE === "orchestrator"[\s\S]*?unmerged\.mjs[\s\S]*?timeout: 30_000[\s\S]*?\.unref\(\)/);
});

test("a branch containing another integration branch counts only this seat's own commits", async t => {
  const { scanSeatBranches, unmergedCommits } = await import("../../lib/unmerged.mjs");
  const cwd = fs.mkdtempSync(join(outputDir, "unmerged-own-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  git(cwd, "init", "-b", "main");
  git(cwd, "config", "user.email", "seat@example.test");
  git(cwd, "config", "user.name", "Seat Test");
  const base = commit(cwd, "base.txt", "base\n", "base");
  git(cwd, "update-ref", "refs/remotes/origin/main", base);

  git(cwd, "checkout", "-b", "seat/other-1");
  const foreignPlain = commit(cwd, "other.txt", "other\n", "feat: other lane work #16846");
  git(cwd, "checkout", "main");
  git(cwd, "checkout", "-b", "seat/glm-5");
  commit(cwd, "glm.txt", "glm\n", "feat: glm lane work #17933\n\nTrantor-Seat: glm-5:trantor");
  git(cwd, "checkout", "main");
  git(cwd, "checkout", "-b", "swarm/merge");
  git(cwd, "merge", "--no-ff", "seat/other-1", "-m", "merge other lane");
  const integratedOwn = commit(cwd, "integrated.txt", "integrated\n", "feat: own commit on another branch #18001\n\nTrantor-Seat: kimi-9:trantor");

  git(cwd, "checkout", "-b", "seat/kimi-9", "main");
  git(cwd, "merge", "--no-ff", "swarm/merge", "-m", "merge integration branch into seat");
  git(cwd, "merge", "--no-ff", "seat/glm-5", "-m", "merge glm lane into seat");
  const ownPlain = commit(cwd, "own.txt", "own\n", "feat: own untrailered fix #18033");
  const ownTrailer = commit(cwd, "own2.txt", "own2\n", "feat: own trailer fix #18033\n\nTrantor-Seat: kimi-9:trantor");

  const result = await unmergedCommits({ cwd, branch: "seat/kimi-9", main: "origin/main" });
  assert(result.commits.some(c => c.sha === integratedOwn), "an own commit merged into another branch but not main is named");
  assert.deepEqual(new Set(result.commits.map(c => c.sha)), new Set([integratedOwn, ownPlain, ownTrailer]));
  assert.equal(result.commits.length, 3);

  const reports = await scanSeatBranches({ cwd, project: "trantor", fetch: async () => {} });
  const kimi = reports.find(report => report.seat === "kimi-9");
  assert.equal(kimi.commits.length, 3);
  const other = reports.find(report => report.seat === "other-1");
  assert.deepEqual(other.commits.map(c => c.sha), [foreignPlain], "another seat still sees its own commit that never reached main");

  git(cwd, "checkout", "main");
  git(cwd, "branch", "-D", "seat/glm-5");
  const gone = await unmergedCommits({ cwd, branch: "seat/glm-5", main: "origin/main" });
  assert.deepEqual(gone.commits, [], "a deleted branch reports an empty commit list so reminders can end");
});

test("the production runner wires turn-end and idle reporting", () => {
  const source = fs.readFileSync(join(ROOT, "bin/crew-runner.mjs"), "utf8");
  assert.match(source, /createUnmergedReporter/);
  assert.match(source, /unmerged\?\.turnEnded\(\)/);
  assert.match(source, /unmerged\.start\(\)/);
});
