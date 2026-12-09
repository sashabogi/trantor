import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";
import { cacheGitPolicy, gitPolicy, installGitGuard } from "../../lib/git-guard.mjs";

const hookPath = fileURLToPath(new URL("../../hooks/sessionstart.mjs", import.meta.url));

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "session-identity-"));
  const repo = join(dir, "project");
  mkdirSync(repo);
  const envFile = join(dir, "claude.env");
  writeFileSync(envFile, "export EXISTING_VALUE=preserved\n");
  const env = drillEnv({ RELAY_URL: "http://127.0.0.1:1", TRANTOR_AGENT_IDENTITY: "",
    CLAUDE_ENV_FILE: envFile, TRANTOR_NO_UPDATE_CHECK: "1", TRANTOR_NO_BALANCE_CHECK: "1",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
  const hook = (overrides = {}, cwd = repo) => spawnSync(process.execPath, [hookPath], {
    input: JSON.stringify({ source: "startup", session_id: "conversation-id", cwd }),
    env: { ...env, ...overrides }, encoding: "utf8", timeout: 20000,
  });
  const git = args => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  const shell = command => spawnSync("bash", ["-c", '. "$CLAUDE_ENV_FILE"; ' + command], {
    cwd: repo, env, encoding: "utf8", timeout: 20000,
  });
  return { repo, envFile, env, hook, git, shell };
}

test("orchestrator SessionStart exports identity to Bash and enforces the checkout policy", () => {
  const f = fixture();
  f.git(["init", "-qb", "main"]);
  f.git(["config", "user.name", "fixture"]);
  f.git(["config", "user.email", "fixture@example.test"]);
  f.git(["commit", "--allow-empty", "-qm", "base"]);
  mkdirSync(join(f.repo, ".trantor"));
  writeFileSync(join(f.repo, ".trantor/project.json"), JSON.stringify({ id: "project", operatorCheckout: f.repo }));
  const started = f.hook({ TRANTOR_ORCH: "project" });
  assert.equal(started.status, 0, started.stderr);
  const content = readFileSync(f.envFile, "utf8");
  assert.match(content, /export TRANTOR_AGENT_IDENTITY='[^']+:project'/);
  assert.match(content, /export EXISTING_VALUE=preserved/);
  assert.equal(f.shell('test -n "$TRANTOR_AGENT_IDENTITY" && test "$EXISTING_VALUE" = preserved').status, 0);
  installGitGuard(f.repo, "project");
  const cache = mode => cacheGitPolicy(f.repo, "project", gitPolicy({ mode, overrides: {}, revision: 1,
    updatedBy: "operator", updatedAtMs: Date.now() }));
  cache("developer");
  const before = f.git(["rev-parse", "HEAD"]);
  const refused = f.shell('git commit --allow-empty -qm refused');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /Developer mode: land from the sidebar/);
  assert.equal(f.git(["rev-parse", "HEAD"]), before);
  cache("orchestrator");
  const allowed = f.shell('git commit --allow-empty -qm allowed');
  assert.equal(allowed.status, 0, allowed.stderr);
  assert.notEqual(f.git(["rev-parse", "HEAD"]), before);
});

test("plain and foreign-badged sessions leave the shell env untouched", () => {
  const f = fixture();
  for (const overrides of [{}, { TRANTOR_ORCH: "another-project" }]) {
    const result = f.hook(overrides);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(f.envFile, "utf8"), "export EXISTING_VALUE=preserved\n");
  }
  const result = f.hook({}, f.env.HOME);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(f.envFile, "utf8"), "export EXISTING_VALUE=preserved\n");
});

test("explicit bus identity is shell quoted and does not execute substitutions", () => {
  const f = fixture();
  const session = "host'$(exit 17):project";
  const result = f.hook({ TRANTOR_ORCH: "project", RELAY_SESSION: session });
  assert.equal(result.status, 0, result.stderr);
  const sourced = f.shell('printf %s "$TRANTOR_AGENT_IDENTITY"');
  assert.equal(sourced.status, 0, sourced.stderr);
  assert.equal(sourced.stdout, session);
});
