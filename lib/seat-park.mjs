import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

// A stash commit has the index and untracked trees as parents. Pin that exact commit on a
// durable branch, so git stash apply --index <branch> recovers all three kinds of change.
export function parkSeatWork({ worktree, project, persona, home = homedir(), run = spawnSync, pending, remember = () => {} }) {
  const expected = join(home, ".agent-bus", "worktrees", project, persona);
  if (![project, persona].every(s => /^[\w-][\w.-]*$/.test(s)) || worktree !== expected || realpathSync(worktree) !== expected)
    throw new Error("refusing to park outside the seat worktree");
  function git(...args) {
    const result = run("git", ["-C", worktree, ...args], { encoding: "utf8", timeout: 30000, maxBuffer: 16 * 1024 ** 2 });
    if (result.status !== 0) throw new Error("retirement git " + args[0] + " failed: " + (result.stderr || result.error?.message));
    return result.stdout.trim();
  }
  if (git("branch", "--show-current") !== "seat/" + persona || git("rev-parse", "--show-toplevel") !== expected)
    throw new Error("seat branch or worktree mismatch");
  const status = () => git("status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none");
  const sha = git("rev-parse", "HEAD");
  const dirty = status();
  if (!dirty && !pending) return { sha };
  const prefix = "park/" + project + "/" + persona + "-";
  const branch = pending || prefix + randomUUID();
  if (!branch.startsWith(prefix) || !/^[a-f0-9-]{36}$/.test(branch.slice(prefix.length))) throw new Error("invalid park ref");
  if (!pending) remember(branch);
  // Stash is shared across worktrees. Another seat can change its tip before this lookup.
  const find = () => git("stash", "list", "--format=%H %gs").split("\n").find(line => line.endsWith(": " + branch));
  let entry = pending && find();
  if (!entry && dirty) {
    git("stash", "push", "--include-untracked", "--message", branch);
    entry = find();
  }
  if (!entry) throw new Error("cannot identify saved changes for " + branch);
  const saved = entry.split(" ")[0];
  if (git("rev-parse", saved + "^1") !== sha) throw new Error("seat changed while saving " + branch);
  const ref = "refs/heads/" + branch;
  if (git("for-each-ref", "--format=%(objectname)", ref) !== saved) git("update-ref", ref, saved, "");
  if (git("rev-parse", ref) !== saved || status()) throw new Error("check saved seat changes at " + branch);
  return { sha, branch, saved };
}
