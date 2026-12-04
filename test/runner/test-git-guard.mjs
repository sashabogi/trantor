import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheGitPolicy, cachedGitPolicy, checkoutRole, GIT_POLICY_CACHE_MS, gitPolicy, installGitGuard, referenceVerdict } from "../../lib/git-guard.mjs";

const output = fileURLToPath(new URL("../../.agent-bus-out/", import.meta.url));
const operatorEnv = { ...process.env, TRANTOR_AGENT_IDENTITY: "", RELAY_SESSION: "",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
const policy = mode => gitPolicy({ mode, overrides: {}, revision: 1, updatedBy: "operator", updatedAtMs: Date.now() });
const git = (repo, args, env = operatorEnv) => execFileSync("git", args, {
  cwd: repo, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
}).trim();
function fixture(t, register = true) {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, "git-guard-"));
  const repo = join(dir, "repo");
  const seat = join(dir, "seat");
  mkdirSync(repo);
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  git(repo, ["init", "-qb", "main"]);
  if (register) {
    mkdirSync(join(repo, ".trantor"));
    writeFileSync(join(repo, ".trantor", "project.json"), JSON.stringify({ id: "p", operatorCheckout: repo }));
  }
  git(repo, ["config", "user.name", "fixture"]);
  git(repo, ["config", "user.email", "fixture@example.test"]);
  writeFileSync(join(repo, "file"), "base\n");
  git(repo, ["add", "file"]); git(repo, ["commit", "-qm", "base"]);
  git(repo, ["worktree", "add", "-qb", "seat/test", seat]);
  writeFileSync(join(seat, "file"), "seat\n");
  git(seat, ["commit", "-qam", "seat"]);
  const before = git(repo, ["rev-parse", "HEAD"]);
  return { repo, seat, before, run: (args, agent = "seat:test") => spawnSync("git", args, { cwd: repo,
    encoding: "utf8", env: { ...operatorEnv, TRANTOR_AGENT_IDENTITY: agent } }) };
}

test("missing registration leaves the reference hook off even with a strict cached policy", t => {
  const f = fixture(t, false);
  installGitGuard(f.repo, "p"); cacheGitPolicy(f.repo, "p", policy("developer"));
  assert.equal(checkoutRole(f.repo), "unknown");
  assert.equal(referenceVerdict(f.repo, "prepared", { RELAY_SESSION: "agent:p" }).allowed, true);
  const result = f.run(["merge", "--ff-only", "seat/test"]);
  assert.equal(result.status, 0, result.stderr);
});

test("reference hook refuses agent fast-forward in Developer and permits operator commands", t => {
  const f = fixture(t);
  installGitGuard(f.repo, "p"); cacheGitPolicy(f.repo, "p", policy("developer"));
  const refused = f.run(["merge", "--ff-only", "seat/test"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Developer mode: land from the sidebar/);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  assert.equal(readFileSync(join(f.repo, "file"), "utf8"), "base\n", "refusal preserves working tree");
  const human = f.run(["merge", "--ff-only", "seat/test"], "");
  assert.equal(human.status, 0, human.stderr);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), git(f.seat, ["rev-parse", "HEAD"]));
});

test("Orchestrator cache permits agent merges; stale or missing cache is strict only for agents", t => {
  const f = fixture(t);
  installGitGuard(f.repo, "p");
  assert.equal(referenceVerdict(f.repo, "prepared", { RELAY_SESSION: "agent:p" }).allowed, false);
  assert.equal(referenceVerdict(f.repo, "prepared", {}).allowed, true);
  assert.equal(referenceVerdict(f.repo, "committed", { RELAY_SESSION: "agent:p" }).allowed, true);
  cacheGitPolicy(f.repo, "p", policy("orchestrator"), Date.now() - GIT_POLICY_CACHE_MS - 1);
  assert.equal(cachedGitPolicy(f.repo).mode, "developer");
  cacheGitPolicy(f.repo, "p", policy("orchestrator"));
  const result = f.run(["merge", "--ff-only", "seat/test"]);
  assert.equal(result.status, 0, result.stderr);
});

test("shared hook leaves seat/integration commits free and preserves an existing hook", t => {
  const f = fixture(t);
  const hook = join(f.repo, ".git", "hooks", "reference-transaction");
  const marker = join(f.repo, ".git", "original-called");
  writeFileSync(hook, `#!/bin/sh\nprintf '%s\\n' "$1" >> '${marker}'\n`, { mode: 0o755 });
  installGitGuard(f.repo, "p"); installGitGuard(f.repo, "p");
  cacheGitPolicy(f.repo, "p", policy("developer"));
  writeFileSync(join(f.seat, "file"), "seat change\n");
  git(f.seat, ["commit", "-qam", "seat again"], { ...operatorEnv, RELAY_SESSION: "seat:p" });
  assert.ok(readFileSync(marker, "utf8").includes("prepared"));
  assert.ok(existsSync(`${hook}.trantor-original`));
  assert.throws(() => installGitGuard(f.seat, "p"), /another operator checkout|not a seat worktree/);
});

test("agent commits and resets abort their ref transaction; operator checkout remains unrestricted", t => {
  const f = fixture(t);
  installGitGuard(f.repo, "p"); cacheGitPolicy(f.repo, "p", policy("developer"));
  writeFileSync(join(f.repo, "file"), "agent edit\n");
  const commit = f.run(["commit", "-qam", "agent"]);
  assert.notEqual(commit.status, 0);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  const reset = f.run(["reset", "--hard", "seat/test"]);
  assert.notEqual(reset.status, 0);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
});

test("agent branch checkout is refused before HEAD changes", t => {
  const f = fixture(t);
  git(f.repo, ["branch", "other", "seat/test"]);
  git(f.repo, ["branch", "same-tip", "HEAD"]);
  installGitGuard(f.repo, "p"); cacheGitPolicy(f.repo, "p", policy("developer"));
  for (const target of ["other", "same-tip"]) {
    const result = f.run(["checkout", target]);
    assert.notEqual(result.status, 0, result.stderr);
    assert.equal(git(f.repo, ["symbolic-ref", "HEAD"]), "refs/heads/main");
  }
});
