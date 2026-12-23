#!/usr/bin/env node
// #6888: the per-project Graft index build (bin/crew/open.mjs maybeBuildGraft) runs detached. A graft that
// cannot parse (npm v12 skips the native builds) once failed in silence behind "indexing this project…".
// Runs against a fake graft on PATH in a temp dir.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { eventually } from "../lib/waits.mjs";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
  cond ? pass++ : fail++;
};

const scratch = mkdtempSync(join(tmpdir(), "graft-index-test-"));
const cleanup = [scratch];

/** A project dir with one source file and no graft index. */
function project(name) {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.mjs"), "export const a = 1;\n");
  return dir;
}

/** A fake `graft` on PATH. `body` is the shell script after the shebang. */
function fakeGraft(name, body) {
  const bin = join(scratch, `bin-${name}`);
  mkdirSync(bin, { recursive: true });
  const p = join(bin, "graft");
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return bin;
}

/** Runs maybeBuildGraft(dir) in a child with `bin` first on PATH. The build it starts outlives that child. */
function runOpen(dir, bin) {
  const script = `
    import { maybeBuildGraft } from ${JSON.stringify(join(ROOT, "bin/crew/open.mjs"))};
    maybeBuildGraft(${JSON.stringify(dir)});
  `;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    env: { ...process.env, PATH: bin ? `${bin}:${process.env.PATH}` : "/usr/bin:/bin" },
  });
  return { stderr: r.stderr || "", status: r.status };
}

const logFor = (dir) => join(tmpdir(), `trantor-graft-build-${basename(dir)}.log`);

/** The grandchild is detached: its log is there once it has run. */
const waitForLog = (path) => eventually(() => readFileSync(path, "utf8"), `the build log ${path}`);

console.log("\nno graft on PATH — a clean no-op, not a crash");
{
  const dir = project("no-graft");
  const { stderr, status } = runOpen(dir, "");
  ok("exits 0", status === 0, `status=${status}`);
  ok("says nothing about indexing", !/indexing this project/.test(stderr));
  ok("writes no .gitignore", !existsSync(join(dir, ".gitignore")));
}

console.log("\nan index already exists — no second build");
{
  const dir = project("already-indexed");
  mkdirSync(join(dir, "graft"), { recursive: true });
  writeFileSync(join(dir, "graft", ".graph"), "{}");
  const bin = fakeGraft("marker", `touch "${join(scratch, "SHOULD-NOT-EXIST")}"; exit 0`);
  const { stderr } = runOpen(dir, bin);
  ok("does not spawn a build", !existsSync(join(scratch, "SHOULD-NOT-EXIST")));
  ok("and says nothing", !/indexing this project/.test(stderr));
}

console.log("\na healthy graft — builds, excludes locally, announces");
{
  const dir = project("healthy");
  spawnSync("git", ["init", "-q", dir]);
  rmSync(logFor(dir), { force: true });
  const bin = fakeGraft("healthy", 'exit 0');
  const { stderr } = runOpen(dir, bin);
  ok("announces the background build", /indexing this project/.test(stderr));
  ok("names the log path so a failure is findable", stderr.includes(logFor(dir)), stderr.trim());
  ok("hides graft/ in .git/info/exclude (#14322)", /^graft\/$/m.test(readFileSync(join(dir, ".git", "info", "exclude"), "utf8")));
  ok("and leaves the project's .gitignore alone", !existsSync(join(dir, ".gitignore")));
}

console.log("\nTHE CASE THAT MATTERS: graft is on PATH but cannot parse");
{
  const dir = project("broken");
  const log = logFor(dir);
  rmSync(log, { force: true });
  // What an unbuilt native binding actually looks like from the outside.
  const bin = fakeGraft("broken", 'echo "Error: Cannot find module \'tree-sitter\'" >&2; exit 1');
  runOpen(dir, bin);
  const body = await waitForLog(log);
  ok("the failure is written down instead of vanishing", body.length > 0, `log=${log}`);
  ok("and it carries the real reason", /tree-sitter/.test(body), JSON.stringify(body.slice(0, 120)));
  ok("no index was produced", !existsSync(join(dir, "graft", ".graph")));
  rmSync(log, { force: true });
}

for (const d of cleanup) rmSync(d, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
