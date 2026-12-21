// The orchestrator's integration pass: collect seat/<agent> work, check for collisions, prove it,
// then push — automated, the steps unchanged. Every stage can refuse and reports WHY.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { deploymentVerdict } from "./deploy-verification.mjs";
import { cachedGitPolicy, checkoutRole, landingVerdict } from "./git-guard.mjs";

const busDir = () => process.env.AGENT_BUS_DIR || join(homedir(), ".agent-bus");

export function git(cwd, args, { allowFail = false } = {}) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  } catch (e) {
    if (allowFail) return null;
    throw new Error(`git ${args.join(" ")} failed: ${(e.stderr || e.message || "").toString().trim()}`);
  }
}

/** Every seat that has a worktree for this project. The directory IS the registry — crew-runner
 *  creates it and nothing else writes there. */
export function seatWorktrees(project, root = busDir()) {
  const base = join(root, "worktrees", project);
  if (!existsSync(base)) return [];
  return readdirSync(base, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => ({ agent: d.name, dir: join(base, d.name) }))
    .filter(w => existsSync(join(w.dir, ".git")));
}

/** Uncommitted work in a seat's worktree, committed AS THAT SEAT: once integration is automatic,
 *  git blame is the only durable answer to "who wrote this"; a human tweak lands as its own commit. */
export function commitSeatWork(w, { message } = {}) {
  const dirty = git(w.dir, ["status", "--porcelain"]);
  if (!dirty) return { agent: w.agent, committed: false, reason: "nothing to commit" };
  git(w.dir, ["add", "-A"]);
  const subject = message || `${w.agent}: landed work from its worktree`;
  git(w.dir, [
    "-c", `user.name=${w.agent}`,
    "-c", `user.email=${w.agent}@trantor.local`,
    "commit", "-q",
    "--author", `${w.agent} <${w.agent}@trantor.local>`,
    "-m", subject,
  ]);
  return { agent: w.agent, committed: true, sha: git(w.dir, ["rev-parse", "--short", "HEAD"]) };
}

/** What this seat has that the integration branch does not. */
export function seatAhead(w, base = "main") {
  const branch = git(w.dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const count = git(w.dir, ["rev-list", "--count", `${base}..${branch}`], { allowFail: true });
  return { branch, ahead: Number(count || 0) };
}

/** Merge one seat's branch into the current checkout. A conflict is the collision the overseer exists
 *  to surface, so the merge is aborted and reported rather than left half-done. */
export function mergeSeat(repo, branch, { policy = cachedGitPolicy(repo), review = null, action = "land" } = {}) {
  const tip = git(repo, ["rev-parse", `${branch}^{commit}`]);
  const role = checkoutRole(repo);
  if (role !== "seat" && role !== "integration") {
    const land = landingVerdict(policy, { review, tip });
    const gate = land.allowed ? landingVerdict(policy, { action, review, tip }) : land;
    if (!gate.allowed) return { branch, merged: false, conflict: false, refused: true, detail: gate.reason };
  }
  const before = git(repo, ["rev-parse", "HEAD"]);
  try {
    git(repo, ["merge", "--no-edit", tip]);
    const after = git(repo, ["rev-parse", "HEAD"]);
    return { branch, merged: before !== after, conflict: false };
  } catch (e) {
    git(repo, ["merge", "--abort"], { allowFail: true });
    return { branch, merged: false, conflict: true, detail: String(e.message || e).slice(0, 400) };
  }
}

/** Proof, before anything leaves the machine.
 *
 *  Pushing unverified work is the one thing the Definition of Done forbids outright, so this is a
 *  gate and not a report: a red run means push does not happen, whatever the dial says. */
export async function verify(repo, cmd = "npm test") {
  try {
    execFileSync("/bin/bash", ["-lc", cmd], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 30 * 60 * 1000 });
    const deploy = await deploymentVerdict(repo, git(repo, ["rev-parse", "HEAD"]));
    if (deploy.state === "failed") return { ok: false, cmd, deploy, tail: deploy.line };
    return { ok: true, cmd, deploy };
  } catch (e) {
    const out = ((e.stdout || "") + (e.stderr || "")).toString();
    return { ok: false, cmd, tail: out.trim().split("\n").slice(-12).join("\n") };
  }
}
