#!/usr/bin/env node
// #15773 drill: seats share one git author, so the runner stamps a Trantor-Seat trailer on every
// commit a seat worktree makes. Hermetic: a throwaway repo, REAL git, the REAL ensureSeatWorktree.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { ensureSeatWorktree } from "../../lib/seat-worktree.mjs";
import { PREPARE_COMMIT_MSG, SEAT_MARKER, stampSeatTrailer } from "../../lib/seat-trailer.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`);
  cond ? pass++ : fail++;
};
const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
delete env.GIT_DIR;
delete env.GIT_INDEX_FILE;
function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return String(r.stdout || "").trim();
}
const trailers = (cwd, rev = "HEAD") => git(["log", "-1", "--format=%(trailers:key=Trantor-Seat,valueonly)", rev], cwd);
function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(["add", file], cwd);
  git(["commit", "-qm", message], cwd);
}
function repo(base, name) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  git(["config", "user.email", "trantor@example.test"], dir);
  git(["config", "user.name", "Trantor Test"], dir);
  git(["config", "commit.gpgsign", "false"], dir);
  commit(dir, "README.md", "init");
  return dir;
}

console.log("# trantor seat trailer drill (#15773)");
const base = mkdtempSync(join(tmpdir(), "trantor-seat-trailer-"));
const home = join(base, "home");
const quiet = () => {};
try {
  console.log("\n## default hooks dir: the runner installs the hook and stamps the seat");
  {
    const src = repo(base, "proj");
    const wt = ensureSeatWorktree({ sourceDir: src, project: "proj", agent: "claude-5", home, env: {}, log: quiet });
    ok("the seat worktree was created", wt.created && wt.dir !== src, JSON.stringify(wt));
    const marker = join(git(["rev-parse", "--path-format=absolute", "--git-dir"], wt.dir), SEAT_MARKER);
    ok("the seat's name sits in its private git dir", readFileSync(marker, "utf8") === "claude-5:proj\n");
    commit(wt.dir, "a.txt", "seat work\n\nCo-Authored-By: Claude <noreply@example.test>");
    ok("a seat commit carries its trailer", trailers(wt.dir) === "claude-5:proj", trailers(wt.dir));
    ok("the author stays as configured", git(["log", "-1", "--format=%an"], wt.dir) === "Trantor Test");
    ok("the trailer joins the existing trailer block",
      /Co-Authored-By: Claude <noreply@example.test>\nTrantor-Seat: claude-5:proj$/.test(git(["log", "-1", "--format=%B"], wt.dir)));
    git(["commit", "-q", "--amend", "-m", git(["log", "-1", "--format=%B"], wt.dir)], wt.dir);
    ok("an amend does not stamp twice", git(["log", "-1", "--format=%B"], wt.dir).split("Trantor-Seat:").length === 2);

    commit(src, "main.txt", "operator commit");
    ok("the operator's checkout commits untouched", trailers(src) === "");
    git(["merge", "-q", "--no-ff", "-m", "Merge seat/claude-5", "seat/claude-5"], src);
    ok("the orchestrator's merge keeps the seat commit as its merged parent", trailers(src, "HEAD^2") === "claude-5:proj");
    ok("and the merge itself is not claimed for any seat", trailers(src) === "");

    const again = ensureSeatWorktree({ sourceDir: src, project: "proj", agent: "claude-5", home, env: {}, log: quiet });
    ok("a re-up of the same seat keeps one hook and one marker", !again.created && readFileSync(marker, "utf8") === "claude-5:proj\n");
    const other = ensureSeatWorktree({ sourceDir: src, project: "proj", agent: "codex-16", home, env: {}, log: quiet });
    commit(other.dir, "b.txt", "codex work");
    ok("another seat on the same repo stamps its own name", trailers(other.dir) === "codex-16:proj", trailers(other.dir));
  }

  console.log("\n## an existing prepare-commit-msg hook is chained, not lost");
  {
    const src = repo(base, "chained");
    const hooks = join(git(["rev-parse", "--path-format=absolute", "--git-common-dir"], src), "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "prepare-commit-msg"), "#!/bin/sh\nprintf 'Ticket: T-1\\n' >> \"$1\"\n");
    chmodSync(join(hooks, "prepare-commit-msg"), 0o755);
    const wt = ensureSeatWorktree({ sourceDir: src, project: "chained", agent: "glm-7", home, env: {}, log: quiet });
    ok("the original hook was kept beside ours", existsSync(join(hooks, "prepare-commit-msg.trantor-original")));
    commit(wt.dir, "c.txt", "glm work");
    const body = git(["log", "-1", "--format=%B"], wt.dir);
    ok("both the seat trailer and the original hook's line land", body.includes("Trantor-Seat: glm-7:chained") && body.includes("Ticket: T-1"), body);
  }

  console.log("\n## core.hooksPath into the project's own folder");
  {
    const src = repo(base, "tracked");
    mkdirSync(join(src, "hooks"), { recursive: true });
    git(["config", "core.hooksPath", join(src, "hooks")], src);
    const wt = ensureSeatWorktree({ sourceDir: src, project: "tracked", agent: "kimi-2", home, env: {}, log: quiet });
    const bare = stampSeatTrailer(wt.dir, { agent: "kimi-2", project: "tracked" });
    ok("a folder without the hook is reported, never written into", !bare.ok && !existsSync(join(src, "hooks", "prepare-commit-msg")), JSON.stringify(bare));
    writeFileSync(join(src, "hooks", "prepare-commit-msg"), PREPARE_COMMIT_MSG, { mode: 0o755 });
    const shipped = stampSeatTrailer(wt.dir, { agent: "kimi-2", project: "tracked" });
    ok("a folder that ships the hook is accepted as is", shipped.ok && !shipped.installed, JSON.stringify(shipped));
    commit(wt.dir, "d.txt", "kimi work");
    ok("and the seat's commits carry the trailer", trailers(wt.dir) === "kimi-2:tracked");
  }

  console.log("\n## this repo ships the same hook in hooks/githooks");
  {
    const shipped = readFileSync(new URL("../../hooks/githooks/prepare-commit-msg", import.meta.url), "utf8");
    ok("hooks/githooks/prepare-commit-msg is the runner's hook, byte for byte", shipped === PREPARE_COMMIT_MSG);
  }

  console.log("\n## refusals");
  {
    const src = repo(base, "refuse");
    ok("the main checkout is not a seat", !stampSeatTrailer(src, { agent: "claude-5", project: "refuse" }).ok);
    ok("no marker lands in the main checkout's git dir", !existsSync(join(src, ".git", SEAT_MARKER)));
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
