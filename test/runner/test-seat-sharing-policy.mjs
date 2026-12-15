// #16319: machine defaults, project overrides, and lockfile checks govern new dependency links.
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ensureSeatWorktree } from "../../lib/seat-worktree.mjs";

const repo = fileURLToPath(new URL("../..", import.meta.url));
const scratch = join(repo, ".agent-bus-out");
mkdirSync(scratch, { recursive: true });
function put(root, path, body) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, body);
}
function fixture(t, machineMode, override) {
  const base = mkdtempSync(join(scratch, "sharing-policy-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, "repo"), home = join(base, "home");
  mkdirSync(root);
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  for (const dir of [".", "desktop"]) {
    put(root, join(dir, "package.json"), "{}");
    for (const lock of ["pnpm-lock.yaml", "package-lock.json"]) put(root, join(dir, lock), "base\n");
  }
  if (override !== undefined) put(root, ".trantor/worktree.json", JSON.stringify({ sharedFiles: override }));
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
  if (machineMode) put(home, ".agent-bus/config.json", JSON.stringify({ sharedFiles: machineMode }));
  put(root, ".env", "LOCAL=1\n");
  const logs = [];
  const opts = { sourceDir: root, project: "fixture", agent: "seat", home, env: {}, log: line => logs.push(line) };
  const seat = ensureSeatWorktree(opts).dir;
  const deps = () => {
    for (const dir of [".", "desktop"]) put(root, join(dir, "node_modules/pkg/index.js"), "module.exports=42;");
  };
  return { root, home, seat, logs, deps, refresh: () => ensureSeatWorktree(opts) };
}

test("machine mode is registered in config CLI and controls worktrees", t => {
  const f = fixture(t, "off");
  const result = spawnSync(process.execPath, [join(repo, "bin/cli.mjs"), "config", "set", "sharedFiles", "clone", "--json"], {
    env: { ...process.env, AGENT_BUS_DIR: join(f.home, ".agent-bus") }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(join(f.seat, ".env")), false);
  f.refresh();
  assert.equal(readFileSync(join(f.seat, ".env"), "utf8"), "LOCAL=1\n");
  assert.equal(lstatSync(join(f.seat, ".env")).isSymbolicLink(), false);
});
for (const [machine, override] of [["clone", "off"], ["off", "link"], ["link", "clone"]]) {
  test(`project ${override} wins over machine ${machine}`, t => {
    const f = fixture(t, machine, override);
    f.deps(); f.refresh();
    for (const path of [".env", "node_modules"]) {
      assert.equal(existsSync(join(f.seat, path)), override !== "off");
      if (override !== "off") assert.equal(lstatSync(join(f.seat, path)).isSymbolicLink(), override === "link");
    }
  });
}
for (const dir of [".", "desktop"]) {
  for (const lock of ["pnpm-lock.yaml", "package-lock.json"]) {
    test(`${dir}: changed ${lock} prevents link but keeps env and other directory`, t => {
      const f = fixture(t);
      put(f.seat, join(dir, lock), "seat\n");
      f.deps(); f.refresh();
      assert.equal(existsSync(join(f.seat, dir, "node_modules")), false);
      assert.ok(f.logs.some(line => line.includes("node_modules") && line.includes(lock) && line.includes("skip")));
      assert.equal(readFileSync(join(f.seat, ".env"), "utf8"), "LOCAL=1\n");
      assert.equal(lstatSync(join(f.seat, dir === "." ? "desktop" : ".", "node_modules")).isSymbolicLink(), true);
    });
  }
}
for (const missing of ["source", "seat", "both"]) {
  test(`${missing} lockfiles missing prevents dependency link`, t => {
    const f = fixture(t);
    for (const root of missing === "both" ? [f.root, f.seat] : [missing === "source" ? f.root : f.seat]) {
      for (const lock of ["pnpm-lock.yaml", "package-lock.json"]) rmSync(join(root, lock));
    }
    f.deps(); f.refresh();
    assert.equal(existsSync(join(f.seat, "node_modules")), false);
    assert.ok(f.logs.some(line => line.includes("node_modules") && /lock|pnpm|package-lock/.test(line) && line.includes("skip")));
  });
}
test("equal bytes permit links and clones do not require matching locks", t => {
  for (const mode of ["link", "clone"]) {
    const f = fixture(t, mode);
    if (mode === "clone") put(f.seat, "pnpm-lock.yaml", "different\n");
    f.deps(); f.refresh();
    assert.equal(lstatSync(join(f.seat, "node_modules")).isSymbolicLink(), mode === "link");
  }
});
