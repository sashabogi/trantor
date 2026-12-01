import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";

export function reviewHunkId(path, body) {
  return createHash("sha256").update(`${path}\n${body}`).digest("hex");
}

export function reviewHunks(path, diff) {
  const hunks = [];
  let lines = null;
  const finish = () => {
    if (!lines) return;
    const body = lines.join("\n") + "\n";
    hunks.push({ id: reviewHunkId(path, body), path, body });
  };
  for (const line of diff.split("\n")) {
    if (line.startsWith("@@ ")) { finish(); lines = []; }
    else if (lines && /^[ +-]/.test(line)) lines.push(line);
  }
  finish();
  if (diff && !hunks.length) throw new Error(`Cannot review non-text change: ${path}`);
  return hunks;
}

// Resolve refs before reading files so a moving branch cannot mix commits in one snapshot.
export function gitReviewSnapshot(repo, { project, seat, base, tip = "HEAD" }) {
  const git = args => execFileSync("git", ["--literal-pathspecs", ...args], {
    cwd: repo, encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
    timeout: 30000, stdio: ["ignore", "pipe", "pipe"],
  });
  const tipSha = git(["rev-parse", "--verify", "--end-of-options", `${tip}^{commit}`]).trim();
  const baseSha = git(["rev-parse", "--verify", "--end-of-options", `${base}^{commit}`]).trim();
  const mergeBase = git(["merge-base", baseSha, tipSha]).trim();
  const range = `${mergeBase}...${tipSha}`;
  const paths = git(["diff", "--no-renames", "--name-only", "-z", range, "--"]).split("\0").filter(Boolean);
  const hunks = paths.flatMap(path => reviewHunks(path, git([
    "diff", "--no-ext-diff", "--no-textconv", "--no-color", "--no-renames",
    "--unified=3", "--inter-hunk-context=0", "--diff-algorithm=myers", "--no-indent-heuristic", range, "--", path,
  ])));
  return { project, seat, tip: tipSha, base: mergeBase, hunks };
}
