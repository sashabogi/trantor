// #16319: new seats must resolve dependencies and local env without modifying existing seat files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureSeatWorktree } from "../../lib/seat-worktree.mjs";

mkdirSync(join(process.cwd(), ".agent-bus-out"), { recursive: true });
const base = mkdtempSync(join(process.cwd(), ".agent-bus-out/shared-files-"));
let passed = 0;
function git(dir, ...args) {
  const r = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function put(root, path, body) {
  const file = join(root, path);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, body);
}
function check(name, fn) { fn(); passed++; console.log(`PASS ${name}`); }
try {
  for (const mode of [undefined, "link", "clone", "off", "invalid"]) {
    const name = mode || "default";
    const root = join(base, name);
    mkdirSync(root);
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.test");
    put(root, "desktop/package.json", '{}');
    put(root, ".env.tracked", "tracked\n");
    if (mode) put(root, ".trantor/worktree.json", JSON.stringify({ sharedFiles: mode }));
    git(root, "add", "desktop/package.json", ".env.tracked", ...(mode ? [".trantor/worktree.json"] : []));
    git(root, "-c", "commit.gpgsign=false", "commit", "-qm", "fixture");
    put(root, ".env", "SECRET=local\n");
    put(root, "desktop/.env.local", "DESKTOP=local\n");
    put(root, "node_modules/shared/index.js", 'module.exports = 42;');
    put(root, "desktop/node_modules/ui/index.js", 'module.exports = 17;');
    put(root, "node_modules/.pnpm/linked/node_modules/linked/index.js", 'module.exports = 23;');
    symlinkSync(".pnpm/linked/node_modules/linked", join(root, "node_modules/linked"));
    symlinkSync(".", join(root, "node_modules/.pnpm/linked/node_modules/linked/cycle"));
    const opts = { sourceDir: root, project: name, agent: "seat", home: join(base, "home"), env: {}, log: () => {} };
    const seat = ensureSeatWorktree(opts).dir;
    if (mode === "off" || mode === "invalid") {
      check(`${name} disables sharing`, () => assert.equal(existsSync(join(seat, ".env")), false));
      continue;
    }
    check(`${name} shares root and desktop env`, () => {
      assert.equal(readFileSync(join(seat, ".env"), "utf8"), "SECRET=local\n");
      assert.equal(readFileSync(join(seat, "desktop/.env.local"), "utf8"), "DESKTOP=local\n");
      assert.equal(lstatSync(join(seat, ".env")).isSymbolicLink(), mode !== "clone");
    });
    check(`${name} resolves root and desktop dependencies`, () => {
      const result = spawnSync(process.execPath, ["-e", 'if(require("shared")!==42 || require("linked")!==23 || require("./desktop/node_modules/ui")!==17) process.exit(1)'], { cwd: seat });
      assert.equal(result.status, 0, String(result.stderr));
    });
    check(`${name} leaves tracked env untouched and shared files ignored`, () => {
      assert.equal(lstatSync(join(seat, ".env.tracked")).isSymbolicLink(), false);
      assert.equal(git(seat, "status", "--porcelain"), "");
      git(seat, "add", ".");
      assert.equal(git(seat, "diff", "--cached", "--name-only"), "");
    });
    if (mode === "clone") check("clone contents are independent and preserve dependency links", () => {
      put(root, "node_modules/shared/index.js", "module.exports = 99;");
      assert.equal(readFileSync(join(seat, "node_modules/shared/index.js"), "utf8"), "module.exports = 42;");
      assert.equal(lstatSync(join(seat, "node_modules/linked")).isSymbolicLink(), true);
    });
    rmSync(join(seat, ".env"));
    put(seat, ".env", "SEAT=changed\n");
    rmSync(join(seat, "desktop/.env.local"));
    symlinkSync(join(base, "missing"), join(seat, "desktop/.env.local"));
    ensureSeatWorktree(opts);
    check(`${name} preserves local edits and dangling links on reuse`, () => {
      assert.equal(readFileSync(join(seat, ".env"), "utf8"), "SEAT=changed\n");
      assert.equal(lstatSync(join(seat, "desktop/.env.local")).isSymbolicLink(), true);
      assert.equal(readFileSync(join(root, ".env"), "utf8"), "SECRET=local\n");
    });
  }
} finally { rmSync(base, { recursive: true, force: true }); }
console.log(`${passed} passed`);
