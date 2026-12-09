import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { generate, signRequest } from "../../lib/identity.mjs";
import { mergeSeat } from "../../lib/integrate.mjs";
import { cacheGitPolicy, checkoutRole, gitPolicy, installGitGuard } from "../../lib/git-guard.mjs";
import { startTestHub } from "../lib/test-hub.mjs";
import { drillEnv } from "../drill-env.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const output = join(ROOT, ".agent-bus-out");
const cleanEnv = { ...drillEnv(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
  TRANTOR_AGENT_IDENTITY: "", RELAY_SESSION: "", GIT_AUTHOR_NAME: "fixture", GIT_AUTHOR_EMAIL: "fixture@example.test",
  GIT_COMMITTER_NAME: "fixture", GIT_COMMITTER_EMAIL: "fixture@example.test" };
const git = (repo, args) => execFileSync("git", args, { cwd: repo, env: cleanEnv,
  encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const policy = mode => gitPolicy({ mode, revision: 1, overrides: {}, updatedBy: "operator", updatedAtMs: Date.now() });

function fixture(t) {
  mkdirSync(output, { recursive: true });
  const dir = mkdtempSync(join(output, "git-policy-integrate-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const repo = join(dir, "p");
  const bus = join(dir, "bus");
  const seat = join(bus, "worktrees", "p", "worker");
  mkdirSync(repo); mkdirSync(join(bus, "keys"), { recursive: true });
  git(repo, ["init", "-qb", "main"]);
  writeFileSync(join(repo, "file"), "base\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: "true" } }));
  git(repo, ["add", "file", "package.json"]); git(repo, ["commit", "-qm", "base"]);
  git(repo, ["worktree", "add", "-qb", "seat/worker", seat]);
  writeFileSync(join(seat, "file"), "seat\n"); git(seat, ["commit", "-qam", "seat"]);
  return { dir, repo, bus, seat, before: git(repo, ["rev-parse", "HEAD"]) };
}

function integrate(f, hub, owner, args = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(ROOT, "bin/integrate.mjs"), ...args], { cwd: f.repo,
      env: { ...cleanEnv, AGENT_BUS_DIR: f.bus, RELAY_DATA_DIR: f.bus, RELAY_PROJECT: "p", RELAY_URL: hub,
        RELAY_OWNER_IDENTITY: owner.name, TRANTOR_NO_KEYCHAIN: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let text = "";
    child.stdout.on("data", chunk => { text += chunk; }); child.stderr.on("data", chunk => { text += chunk; });
    child.on("error", reject); child.on("close", code => resolve({ code, text }));
  });
}

function registerOperator(repo) {
  mkdirSync(join(repo, ".trantor"));
  writeFileSync(join(repo, ".trantor", "project.json"), JSON.stringify({ id: "p", operatorCheckout: repo }));
}

test("mergeSeat refuses unknown/Developer and stale review, while registered integration work stays free", t => {
  const f = fixture(t);
  const branch = "seat/worker";
  assert.equal(mergeSeat(f.repo, branch).refused, true);
  assert.equal(mergeSeat(f.repo, branch, { policy: policy("developer") }).refused, true);
  const strictOverride = { ...policy("orchestrator"), overrides: { orchestrator: { integrate: "click" } } };
  assert.equal(mergeSeat(f.repo, branch, { policy: strictOverride, action: "integrate" }).refused, true);
  assert.equal(mergeSeat(f.repo, branch, { policy: policy("mixed"),
    review: { reviewed: true, merge: true, tip: f.before } }).refused, true);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  assert.equal(git(f.repo, ["status", "--porcelain"]), "");
  registerOperator(f.repo);
  installGitGuard(f.repo, "p");
  const integration = join(f.dir, "integration");
  git(f.repo, ["worktree", "add", "-qb", "integration", integration]);
  assert.equal(mergeSeat(integration, branch).merged, true);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  cacheGitPolicy(f.repo, "p", policy("orchestrator"));
  assert.equal(mergeSeat(f.repo, branch, { policy: policy("orchestrator") }).merged, true);
});

test("integrate refuses Developer/offline, requires Mixed tip approval, and lands in Orchestrator", async t => {
  const f = fixture(t);
  const owner = { ...generate(), name: "operator", kind: "human" };
  writeFileSync(join(f.bus, "keys", "operator.json"), JSON.stringify(owner));
  const hubDir = join(f.dir, "hub");
  const hub = await startTestHub({ dir: hubDir, env: { RELAY_AUTH: "enforce", RELAY_STORE: "json", RELAY_ENROLL: "tofu",
    RELAY_HOST: "127.0.0.1", RELAY_BOOTSTRAP_TOKEN: "", AGENT_BUS_DIR: hubDir, RELAY_STATE: join(hubDir, "bus.json") } });
  t.after(() => hub.stop());
  const api = async (method, path, input) => {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const response = await fetch(hub.base + path, { method, body,
      headers: { "content-type": "application/json", ...signRequest(owner, { method, path, body }) } });
    const value = await response.json(); assert.equal(response.status, 200, JSON.stringify(value)); return value;
  };
  await api("POST", "/enroll", { name: "operator", kind: "human" });
  let saved = await api("PUT", "/projects/p/git-policy", { mode: "developer", revision: 0, overrides: {} });
  assert.equal(existsSync(join(f.repo, ".trantor", "project.json")), false);
  assert.equal(existsSync(join(f.repo, ".git", "trantor-git-guard.json")), false);
  assert.equal(checkoutRole(f.repo), "unknown");
  const dry = await integrate(f, hub.base, owner, ["--dry-run"]);
  assert.equal(dry.code, 1, dry.text);
  assert.match(dry.text, /Developer mode: land from the sidebar/);
  assert.doesNotMatch(dry.text, /would merge/);
  assert.equal(existsSync(join(f.repo, ".git", "trantor-git-guard.json")), false);
  const developer = await integrate(f, hub.base, owner);
  assert.equal(developer.code, 1, developer.text);
  assert.match(developer.text, /Developer mode: land from the sidebar/);
  assert.equal(git(f.repo, ["status", "--porcelain"]), "");
  const offline = await integrate(f, "http://127.0.0.1:1", owner);
  assert.equal(offline.code, 1); assert.match(offline.text, /Developer mode/);
  registerOperator(f.repo);
  const integration = join(f.dir, "integration");
  git(f.repo, ["worktree", "add", "-qb", "integration", integration]);
  const free = await integrate({ ...f, repo: integration }, hub.base, owner);
  assert.equal(free.code, 0, free.text);
  assert.match(free.text, /merged seat\/worker/);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  saved = await api("PUT", "/projects/p/git-policy", { mode: "mixed", revision: saved.revision, overrides: {} });
  const pending = await integrate(f, hub.base, owner);
  assert.match(pending.text, /pending/);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  let review = await api("GET", "/review?project=p&seat=worker");
  for (const hunk of review.hunks) await api("POST", "/review/decision", { project: "p", seat: "worker", tip: review.tip, id: hunk.id, decision: "approve" });
  writeFileSync(join(f.seat, "file"), "changed after approval\n"); git(f.seat, ["commit", "-qam", "changed"]);
  const stale = await integrate(f, hub.base, owner);
  assert.match(stale.text, /pending/);
  assert.equal(git(f.repo, ["rev-parse", "HEAD"]), f.before);
  review = await api("GET", "/review?project=p&seat=worker");
  for (const hunk of review.hunks) await api("POST", "/review/decision", { project: "p", seat: "worker", tip: review.tip, id: hunk.id, decision: "approve" });
  const mixed = await integrate(f, hub.base, owner);
  assert.equal(mixed.code, 0, mixed.text); assert.match(mixed.text, /merged seat\/worker/);
  saved = await api("PUT", "/projects/p/git-policy", { mode: "orchestrator", revision: saved.revision, overrides: {} });
  const secondSeat = join(f.bus, "worktrees", "p", "second");
  git(f.repo, ["worktree", "add", "-qb", "seat/second", secondSeat]);
  writeFileSync(join(secondSeat, "other"), "auto\n"); git(secondSeat, ["add", "other"]); git(secondSeat, ["commit", "-qm", "auto"]);
  const auto = await integrate(f, hub.base, owner);
  assert.equal(auto.code, 0, auto.text); assert.match(auto.text, /merged seat\/second/);
  assert.equal(git(f.repo, ["show", "HEAD:other"]), "auto");
  await api("PUT", "/projects/p/git-policy", { mode: "orchestrator", revision: saved.revision,
    overrides: { orchestrator: { push: "click" } } });
  writeFileSync(join(f.bus, "autonomy.json"), JSON.stringify({ defaults: { push: true, commit: true }, projects: {} }));
  writeFileSync(join(secondSeat, "other"), "do not push\n"); git(secondSeat, ["commit", "-qam", "push gate"]);
  const push = await integrate(f, hub.base, owner);
  assert.equal(push.code, 1, push.text);
  assert.match(push.text, /orchestrator mode: push from the sidebar/);
  assert.equal(git(f.repo, ["show", "HEAD:other"]), "do not push");
});
