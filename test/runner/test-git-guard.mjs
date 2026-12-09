import "../isolate-bus.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { loadOrCreate } from "../../lib/identity.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cacheGitPolicy, cachedGitPolicy, checkoutRole, GIT_POLICY_CACHE_MS, gitPolicy, installGitGuard, referenceVerdict } from "../../lib/git-guard.mjs";

const output = fileURLToPath(new URL("../../.agent-bus-out/", import.meta.url));
const operatorEnv = { ...process.env, TRANTOR_AGENT_IDENTITY: "", RELAY_SESSION: "",
  RELAY_URL: "http://127.0.0.1:1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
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
  return { repo, seat, before, run: (args, agent = "seat:test", extraEnv = {}) => spawnSync("git", args, { cwd: repo,
    encoding: "utf8", env: { ...operatorEnv, TRANTOR_AGENT_IDENTITY: agent, ...extraEnv } }) };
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

test("Orchestrator cache permits agent merges; cached reads stay strict when stale", t => {
  const f = fixture(t);
  installGitGuard(f.repo, "p");
  const missing = f.run(["merge", "--ff-only", "seat/test"]);
  assert.notEqual(missing.status, 0);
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

async function policyHub(t, response, hang = false, ownerPubkey = null, delays = []) {
  const worker = new Worker(`
    const { parentPort, workerData } = require("node:worker_threads");
    let requests = 0;
    const server = require("node:http").createServer((req, res) => {
      parentPort.postMessage(req.url);
      if (workerData.hang) return;
      if (workerData.ownerPubkey && req.headers["x-trantor-pubkey"] !== workerData.ownerPubkey) {
        res.writeHead(403); res.end(); return;
      }
      res.setHeader("content-type", "application/json");
      const delay = workerData.delays[requests++] || 0;
      setTimeout(() => res.end(JSON.stringify(workerData.response)), delay);
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true, workerData: { response, hang, ownerPubkey, delays } });
  t.after(() => worker.terminate());
  const [port] = await once(worker, "message");
  return `http://127.0.0.1:${port}`;
}

test("stale cache refreshes from a reachable Orchestrator hub before landing", async t => {
  const f = fixture(t);
  const owner = loadOrCreate("guard-owner", "human");
  const hub = await policyHub(t, policy("orchestrator"), false, owner.pubkey);
  installGitGuard(f.repo, "p");
  cacheGitPolicy(f.repo, "p", policy("developer"), Date.now() - GIT_POLICY_CACHE_MS - 1);
  const result = f.run(["merge", "--ff-only", "seat/test"], "orchestrator:p", { RELAY_URL: hub, RELAY_OWNER_IDENTITY: owner.name });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), git(f.seat, ["rev-parse", "HEAD"]));
  assert.equal(cachedGitPolicy(f.repo).mode, "orchestrator");
});

test("stale permissive cache stays strict when the hub is down or stalls", async t => {
  const f = fixture(t);
  const hangingHub = await policyHub(t, null, true);
  const invalidHub = await policyHub(t, { mode: "orchestrator" });
  installGitGuard(f.repo, "p");
  for (const hub of ["http://127.0.0.1:1", hangingHub, invalidHub]) {
    cacheGitPolicy(f.repo, "p", policy("orchestrator"), Date.now() - GIT_POLICY_CACHE_MS - 1);
    const started = Date.now();
    const result = f.run(["merge", "--ff-only", "seat/test"], "orchestrator:p", { RELAY_URL: hub });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Couldn't confirm the git policy with the hub: .*; retry/);
    assert.doesNotMatch(result.stderr, /Developer mode/);
    if (hub === hangingHub) assert.match(result.stderr, /timeout after 5s/);
    if (hub === invalidHub) assert.match(result.stderr, /invalid git policy/);
    assert.ok(Date.now() - started < 14000, "refresh must be bounded");
    assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
    const cache = JSON.parse(readFileSync(join(f.repo, ".git", "trantor-git-policy.json"), "utf8"));
    assert.equal(cache.policy.mode, "orchestrator", "failed refresh does not cache a fabricated mode");
  }
});

for (const delays of [[2500], [6000, 50]]) {
  test(`agent commit refreshes from a slow hub (${delays.join(", ")}ms)`, async t => {
    const f = fixture(t);
    const hub = await policyHub(t, policy("orchestrator"), false, null, delays);
    installGitGuard(f.repo, "p");
    cacheGitPolicy(f.repo, "p", policy("developer"), Date.now() - GIT_POLICY_CACHE_MS - 1);
    writeFileSync(join(f.repo, "file"), "slow hub commit\n");
    const result = f.run(["commit", "-qam", "slow hub"], "orchestrator:p", { RELAY_URL: hub });
    assert.equal(result.status, 0, result.stderr);
    assert.notEqual(git(f.repo, ["rev-parse", "HEAD"]), f.before);
    assert.equal(cachedGitPolicy(f.repo).mode, "orchestrator");
  });
}

test("fetch updating only remote-tracking refs passes strict policy and preserves hook input", t => {
  const f = fixture(t);
  const hook = join(f.repo, ".git", "hooks", "reference-transaction");
  const input = join(f.repo, ".git", "original-input");
  writeFileSync(hook, `#!/bin/sh\nif [ "$1" = prepared ]; then cat >> '${input}'; fi\n`, { mode: 0o755 });
  installGitGuard(f.repo, "p");
  cacheGitPolicy(f.repo, "p", policy("developer"));
  const result = f.run(["fetch", "--no-tags", f.seat, "refs/heads/seat/test:refs/remotes/origin/test"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(git(f.repo, ["rev-parse", "refs/remotes/origin/test"]), git(f.seat, ["rev-parse", "HEAD"]));
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  assert.match(readFileSync(input, "utf8"), /refs\/remotes\/origin\/test/);
  const tip = git(f.seat, ["rev-parse", "HEAD"]);
  const mixed = spawnSync("git", ["update-ref", "--stdin"], { cwd: f.repo, encoding: "utf8",
    env: { ...operatorEnv, TRANTOR_AGENT_IDENTITY: "orchestrator:p" },
    input: `update refs/remotes/origin/mixed ${tip}\nupdate refs/heads/forbidden ${tip}\n` });
  assert.notEqual(mixed.status, 0, "a transaction also changing local branches remains guarded");
});
