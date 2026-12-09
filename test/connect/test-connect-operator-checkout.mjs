import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

test("connect records the operator checkout, preserves marker fields, and leaves linked worktrees alone", t => {
  const output = join(ROOT, ".agent-bus-out");
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, "connect-operator-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, "project");
  const home = join(dir, "home");
  mkdirSync(repo); mkdirSync(home);
  const env = drillEnv({ HOME: home, AGENT_BUS_DIR: join(dir, "bus"), PATH: "/usr/bin:/bin",
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", TRANTOR_AGENT_IDENTITY: "",
    GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
    GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" });
  const git = (args) => execFileSync("git", ["-C", repo, ...args], { env, stdio: "pipe" });
  git(["init", "-qb", "main"]);
  const connect = (cwd, args = []) => {
    const result = spawnSync(process.execPath, [join(ROOT, "bin/connect.mjs"), ...args], { cwd, env, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const markerPath = join(repo, ".trantor", "project.json");
  connect(repo, ["--dry-run"]);
  assert.equal(existsSync(markerPath), false);
  connect(repo);
  const marker = JSON.parse(readFileSync(markerPath, "utf8"));
  assert.equal(marker.operatorCheckout, realpathSync(repo));
  assert.equal(marker.id, "project");
  writeFileSync(markerPath, JSON.stringify({ ...marker, custom: "keep", operatorCheckout: "/old/checkout" }));
  connect(repo);
  assert.deepEqual(JSON.parse(readFileSync(markerPath, "utf8")), { ...marker, custom: "keep" });
  const before = readFileSync(markerPath, "utf8");
  connect(repo); connect(repo, ["--dry-run"]);
  assert.equal(readFileSync(markerPath, "utf8"), before);
  git(["add", ".trantor/project.json"]); git(["commit", "-qm", "marker"]);
  const integration = join(dir, "integration");
  git(["worktree", "add", "-qb", "integration", integration]);
  connect(integration);
  assert.equal(readFileSync(join(integration, ".trantor", "project.json"), "utf8"), before);
  assert.equal(readFileSync(markerPath, "utf8"), before);
});
