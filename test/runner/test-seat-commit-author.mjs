#!/usr/bin/env node
// #15885 drill: per-project commitAuthor in ~/.agent-bus/config.json applies only to that
// project's seat worktrees, keeping the Trantor-Seat trailer and leaving main/other projects alone.
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { drillEnv, reapOnExit } from "../drill-env.mjs";
import { whileRunning, stopRunner } from "../lib/drill-waits.mjs";
import { projectCommitAuthor } from "../../lib/project.mjs";
import { applySeatCommitAuthor, ensureSeatWorktree } from "../../lib/seat-worktree.mjs";

let pass = 0, fail = 0;
const ok = (name, cond, extra = "") => {
  console.log(`  ${cond ? "PASS" : "FAIL"}  ${name}${cond || !extra ? "" : `\n          ${extra}`}`);
  cond ? pass++ : fail++;
};
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };
const quiet = () => {};

const base = mkdtempSync(join(tmpdir(), "trantor-seat-author-"));
const globalGitConfig = join(base, "gitconfig");
writeFileSync(globalGitConfig, [
  "[user]",
  "\tname = Global Author",
  "\temail = global@example.test",
  "[commit]",
  "\tgpgsign = false",
  "",
].join("\n"));

const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: globalGitConfig, GIT_CONFIG_NOSYSTEM: "1" };
delete gitEnv.GIT_DIR;
delete gitEnv.GIT_INDEX_FILE;
delete gitEnv.GIT_AUTHOR_NAME;
delete gitEnv.GIT_AUTHOR_EMAIL;
delete gitEnv.GIT_COMMITTER_NAME;
delete gitEnv.GIT_COMMITTER_EMAIL;

function git(args, cwd) {
  const r = spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr || r.stdout}`);
  return String(r.stdout || "").trim();
}
const authorOf = (cwd, rev = "HEAD") => git(["log", "-1", "--format=%an <%ae>", rev], cwd);
const committerOf = (cwd, rev = "HEAD") => git(["log", "-1", "--format=%cn <%ce>", rev], cwd);
const trailerOf = (cwd, rev = "HEAD") => git(["log", "-1", "--format=%(trailers:key=Trantor-Seat,valueonly)", rev], cwd);

function commit(cwd, file, message) {
  writeFileSync(join(cwd, file), `${file}\n`);
  git(["add", file], cwd);
  git(["commit", "-qm", message], cwd);
}

function makeRepo(name) {
  const dir = join(base, name);
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "main"], dir);
  commit(dir, "README.md", "init");
  return dir;
}

function writeBusConfig(home, cfg) {
  const bus = join(home, ".agent-bus");
  mkdirSync(bus, { recursive: true });
  writeFileSync(join(bus, "config.json"), JSON.stringify(cfg, null, 2));
  return bus;
}

console.log("# trantor per-project seat commit author drill (#15885)");

try {
  console.log("\n## set author in ~/.agent-bus/config.json: seat uses it + trailer; main and other project unaffected");
  {
    const home = join(base, "home-main");
    writeBusConfig(home, {
      projects: {
        "deploy-app": {
          commitAuthor: { name: "Deploy Bot", email: "deploy@example.test" },
        },
      },
    });
    const deployRepo = makeRepo("deploy-app");
    const otherRepo = makeRepo("other-app");

    const wt1 = ensureSeatWorktree({ sourceDir: deployRepo, project: "deploy-app", agent: "glm-1", home, env: {}, log: quiet });
    ok("deploy-app seat worktree created", wt1.created && wt1.dir !== deployRepo);
    commit(wt1.dir, "feature.txt", "seat change");
    ok("seat commit carries configured author", authorOf(wt1.dir) === "Deploy Bot <deploy@example.test>", authorOf(wt1.dir));
    ok("seat commit carries configured committer", committerOf(wt1.dir) === "Deploy Bot <deploy@example.test>", committerOf(wt1.dir));
    ok("seat commit still carries Trantor-Seat trailer", trailerOf(wt1.dir) === "glm-1:deploy-app", trailerOf(wt1.dir));

    const wt2 = ensureSeatWorktree({ sourceDir: deployRepo, project: "deploy-app", agent: "codex-2", home, env: {}, log: quiet });
    commit(wt2.dir, "second.txt", "second seat change");
    ok("second seat on same project also gets configured author", authorOf(wt2.dir) === "Deploy Bot <deploy@example.test>", authorOf(wt2.dir));
    ok("second seat stamps its own Trantor-Seat trailer", trailerOf(wt2.dir) === "codex-2:deploy-app", trailerOf(wt2.dir));

    commit(deployRepo, "main.txt", "operator commit on main");
    ok("main checkout keeps global author", authorOf(deployRepo) === "Global Author <global@example.test>", authorOf(deployRepo));
    ok("main checkout carries no seat trailer", trailerOf(deployRepo) === "", trailerOf(deployRepo));

    const otherWt = ensureSeatWorktree({ sourceDir: otherRepo, project: "other-app", agent: "glm-1", home, env: {}, log: quiet });
    commit(otherWt.dir, "other.txt", "other project seat work");
    ok("another project keeps global author", authorOf(otherWt.dir) === "Global Author <global@example.test>", authorOf(otherWt.dir));
    ok("another project still carries its Trantor-Seat trailer", trailerOf(otherWt.dir) === "glm-1:other-app", trailerOf(otherWt.dir));
    const otherGitDir = git(["rev-parse", "--path-format=absolute", "--git-dir"], otherWt.dir);
    ok("unset project creates no config.worktree", !existsSync(join(otherGitDir, "config.worktree")));
    const otherExt = spawnSync("git", ["config", "--get", "extensions.worktreeConfig"], { cwd: otherRepo, env: gitEnv, encoding: "utf8" });
    ok("unset project does not enable extensions.worktreeConfig", otherExt.status !== 0);

    // Removing commitAuthor from config.json and re-running ensureSeatWorktree clears the override.
    writeBusConfig(home, { projects: {} });
    ensureSeatWorktree({ sourceDir: deployRepo, project: "deploy-app", agent: "glm-1", home, env: {}, log: quiet });
    commit(wt1.dir, "reverted.txt", "after unsetting author");
    ok("unsetting commitAuthor reverts seat to global author", authorOf(wt1.dir) === "Global Author <global@example.test>", authorOf(wt1.dir));
    ok("reverted seat commit still carries Trantor-Seat trailer", trailerOf(wt1.dir) === "glm-1:deploy-app", trailerOf(wt1.dir));
  }

  console.log("\n## repo-local files are never trusted for commitAuthor");
  {
    const home = join(base, "home-repo-ignored");
    writeBusConfig(home, {});
    const repo = makeRepo("untrusted-repo");
    mkdirSync(join(repo, ".trantor"), { recursive: true });
    writeFileSync(join(repo, ".trantor", "project.json"), JSON.stringify({
      id: "untrusted-repo",
      commitAuthor: { name: "Repo Spoof", email: "spoof@example.test" },
    }));
    writeFileSync(join(repo, ".trantor", "worktree.json"), JSON.stringify({
      commitAuthor: { name: "Repo Spoof", email: "spoof@example.test" },
    }));
    git(["add", ".trantor"], repo);
    git(["commit", "-qm", "add repo metadata"], repo);

    const wt = ensureSeatWorktree({ sourceDir: repo, project: "untrusted-repo", agent: "claude-3", home, env: {}, log: quiet });
    commit(wt.dir, "x.txt", "commit with repo metadata present");
    ok("repo-side commitAuthor is ignored", authorOf(wt.dir) === "Global Author <global@example.test>", authorOf(wt.dir));
    ok("trailer still present when author is unset", trailerOf(wt.dir) === "claude-3:untrusted-repo", trailerOf(wt.dir));
  }

  console.log("\n## validation and main-checkout refusal");
  {
    const home = join(base, "home-validate");
    writeBusConfig(home, {
      projects: {
        "missing-email": { commitAuthor: { name: "Only Name" } },
        "missing-name": { commitAuthor: { email: "only@example.test" } },
        "blank": { commitAuthor: { name: "   ", email: "a@example.test" } },
        "newline": { commitAuthor: { name: "Bad\nName", email: "a@example.test" } },
        "non-object": { commitAuthor: "Bad <bad@example.test>" },
        "valid": { commitAuthor: { name: "  Trimmed Name ", email: " trimmed@example.test " } },
      },
    });
    ok("missing email returns null", projectCommitAuthor("missing-email", {}, home) === null);
    ok("missing name returns null", projectCommitAuthor("missing-name", {}, home) === null);
    ok("blank name returns null", projectCommitAuthor("blank", {}, home) === null);
    ok("newline in name returns null", projectCommitAuthor("newline", {}, home) === null);
    ok("non-object commitAuthor returns null", projectCommitAuthor("non-object", {}, home) === null);
    const valid = projectCommitAuthor("valid", {}, home);
    ok("valid commitAuthor trims name and email", valid?.name === "Trimmed Name" && valid?.email === "trimmed@example.test", JSON.stringify(valid));

    const mainRepo = makeRepo("refuse-main");
    const refused = applySeatCommitAuthor(mainRepo, { name: "Should Refuse", email: "nope@example.test" });
    ok("applySeatCommitAuthor refuses the main checkout", !refused.ok, JSON.stringify(refused));
    commit(mainRepo, "m.txt", "main commit after refusal");
    ok("main checkout author untouched after refusal", authorOf(mainRepo) === "Global Author <global@example.test>", authorOf(mainRepo));
  }

  console.log("\n## end-to-end crew-runner: configured project vs unset project");
  {
    const hub = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const u = new URL(req.url, "http://x");
        const reply = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
        if (u.pathname === "/inbox") return reply({ messages: [], cursor: 0 });
        if (u.pathname === "/lessons") return reply({ lessons: [] });
        if (u.pathname === "/poll") return setTimeout(() => reply({ messages: [], cursor: 0 }), 150);
        return reply({ ok: true, peers: [], messages: [], cursor: 0 });
      });
    });
    await new Promise((r) => hub.listen(0, "127.0.0.1", r));
    const HUB = `http://127.0.0.1:${hub.address().port}`;

    try {
      const home = join(base, "home-runner");
      writeBusConfig(home, {
        projects: {
          "runner-deploy": {
            commitAuthor: { name: "Vercel Deployer", email: "vercel@example.test" },
          },
        },
      });
      const fakebin = join(home, "bin");
      mkdirSync(fakebin, { recursive: true });
      writeFileSync(join(fakebin, "codex"), [
        "#!/bin/sh",
        "set -e",
        'printf "from-seat\\n" > seat-change.txt',
        "git add seat-change.txt",
        'git commit -qm "runner seat commit"',
        'git rev-parse HEAD >> "$RUNNER_COMMIT_LOG"',
      ].join("\n"));
      chmodSync(join(fakebin, "codex"), 0o755);

      const runOne = async (project, sourceDir) => {
        const doneLog = join(home, `${project}.done`);
        const env = drillEnv({
          HOME: home,
          PATH: `${fakebin}:${process.env.PATH}`,
          RELAY_URL: HUB,
          RELAY_PROJECT: project,
          CREW_KICKOFF: "make a seat commit",
          RUNNER_COMMIT_LOG: doneLog,
          GIT_CONFIG_GLOBAL: globalGitConfig,
          GIT_CONFIG_NOSYSTEM: "1",
        });
        delete env.GIT_AUTHOR_NAME;
        delete env.GIT_AUTHOR_EMAIL;
        delete env.GIT_COMMITTER_NAME;
        delete env.GIT_COMMITTER_EMAIL;
        const child = reapOnExit(spawn(process.execPath, ["bin/crew-runner.mjs", "codex", sourceDir], {
          cwd: process.cwd(), stdio: "ignore", env,
        }));
        await whileRunning(child, () => read(doneLog).endsWith("\n"), `the seat commit in ${project}`);
        await stopRunner(child);
        return read(doneLog).trim().split("\n").filter(Boolean)[0] || "";
      };

      const deployRepo = makeRepo("runner-deploy");
      const deploySha = await runOne("runner-deploy", deployRepo);
      const deployWt = join(home, ".agent-bus", "worktrees", "runner-deploy", "codex");
      ok("runner produced a commit in runner-deploy seat worktree", Boolean(deploySha));
      ok("runner seat commit carries configured author", authorOf(deployWt, deploySha) === "Vercel Deployer <vercel@example.test>", authorOf(deployWt, deploySha));
      ok("runner seat commit carries Trantor-Seat trailer", trailerOf(deployWt, deploySha) === "codex:runner-deploy", trailerOf(deployWt, deploySha));
      commit(deployRepo, "main-after.txt", "main commit");
      ok("runner-deploy main checkout still uses global author", authorOf(deployRepo) === "Global Author <global@example.test>", authorOf(deployRepo));

      const plainRepo = makeRepo("runner-plain");
      const plainSha = await runOne("runner-plain", plainRepo);
      const plainWt = join(home, ".agent-bus", "worktrees", "runner-plain", "codex");
      ok("runner produced a commit in runner-plain seat worktree", Boolean(plainSha));
      ok("runner-plain seat commit uses global author", authorOf(plainWt, plainSha) === "Global Author <global@example.test>", authorOf(plainWt, plainSha));
      ok("runner-plain seat commit still carries Trantor-Seat trailer", trailerOf(plainWt, plainSha) === "codex:runner-plain", trailerOf(plainWt, plainSha));
    } finally {
      hub.close();
    }
  }
} finally {
  rmSync(base, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
