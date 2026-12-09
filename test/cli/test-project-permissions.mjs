#!/usr/bin/env node
// #14563: `trantor project permissions <name> [ask|bypass]` — get prints the current permission
// mode, set writes the same harness dial `trantor new` pins and `trantor open` launches with.
// Runs the real CLI against a throwaway bus dir — never the operator's ~/.agent-bus.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { orchestratorResumeArgv } from "../../bin/crew/open.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url)).replace(/\/$/, "");
const W = mkdtempSync(join(tmpdir(), "trantor-proj-perms-"));
const BUS = join(W, ".agent-bus");
mkdirSync(BUS, { recursive: true });
const autonomyPath = join(BUS, "autonomy.json");
const autonomy = () => JSON.parse(readFileSync(autonomyPath, "utf8"));
const run = (...args) => spawnSync(process.execPath, [join(ROOT, "bin", "cli.mjs"), "project", "permissions", ...args], {
  encoding: "utf8",
  env: { ...process.env, HOME: W, AGENT_BUS_DIR: BUS },
});

test("get with no dial prints the safe default", () => {
  const r = run("delete-me");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^delete-me: agents ask before acting\n$/);
});

test("set ask writes the prompt dial and says so", () => {
  const r = run("delete-me", "ask");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^delete-me: agents ask before acting\n$/);
  assert.equal(autonomy().projects?.["delete-me"]?.harness, "prompt");
});

test("set bypass writes the bypass dial and says so", () => {
  const r = run("delete-me", "bypass");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^delete-me: agents act without asking\n$/);
  assert.equal(autonomy().projects?.["delete-me"]?.harness, "bypass");
});

test("get reads back what set wrote", () => {
  const r = run("delete-me");
  assert.match(r.stdout, /^delete-me: agents act without asking\n$/);
});

test("setting one project never touches another's dial", () => {
  writeFileSync(autonomyPath, JSON.stringify({
    version: 1,
    defaults: { harness: "bypass" },
    projects: { existing: { harness: "bypass" } },
  }));
  const r = run("other-proj", "ask");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(autonomy().projects?.existing?.harness, "bypass");
  assert.equal(autonomy().projects?.["other-proj"]?.harness, "prompt");
});

test("a phone-originated open forces ask without reading the saved bypass dial", () => {
  const argv = orchestratorResumeArgv({ project: "existing", permissions: "ask" }, "session-id");
  assert.ok(argv.includes("--permission-mode"));
  assert.ok(argv.includes("default"));
  assert.equal(argv.includes("--dangerously-skip-permissions"), false);
});

test("a bad value is refused and changes nothing", () => {
  const before = autonomy();
  const r = run("delete-me", "nope");
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /value must be ask or bypass/);
  assert.deepEqual(autonomy(), before);
});

test("a missing name is refused with the usage line", () => {
  const r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /usage: trantor project permissions <name> \[ask\|bypass\]/);
});

after(() => {
  try { rmSync(W, { recursive: true, force: true }); } catch {}
});
